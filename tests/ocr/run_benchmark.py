#!/usr/bin/env python3
"""Run the StellaJot WP-01 OCR benchmark against the published stellajot-ocr.exe.

What it does
------------
1. Generates the 27 synthetic samples + ground truth if they are missing.
2. Copies ocr-worker/publish/win-x64 to an independent temp directory (unless --no-isolate)
   and launches the copied stellajot-ocr.exe from a neutral working directory, which proves
   the publish output is self-contained and relocatable.
3. Measures cold start (spawn -> health), the first OCR request (engine load + detect),
   hot OCR latency (P50/P95), working-set memory (peak and after `unload`), and directory sizes.
4. Scores every sample against tests/ocr/ground_truth.json:
   - character error rate (strict CER: whitespace stripped, case-folded; content CER additionally
     folds full-width vs half-width punctuation) per category and overall, micro-averaged
   - line recall / missed-line rate (strict and content views)
   - key-field exact match rate for name / date / time / amount / percent / qualifier
5. Writes tests/ocr/benchmark_results.json and prints a summary.

Usage
-----
    python tests/ocr/run_benchmark.py
    python tests/ocr/run_benchmark.py --exe ocr-worker/publish/win-x64/stellajot-ocr.exe --no-isolate
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import platform
import queue
import shutil
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from collections import defaultdict
from ctypes import wintypes
from datetime import datetime, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
OCR_DIR = Path(__file__).resolve().parent
DEFAULT_PUBLISH_DIR = REPO_ROOT / "ocr-worker" / "publish" / "win-x64"
DEFAULT_EXE = DEFAULT_PUBLISH_DIR / "stellajot-ocr.exe"
GROUND_TRUTH = OCR_DIR / "ground_truth.json"
RESULTS_PATH = OCR_DIR / "benchmark_results.json"
STDERR_LOG_PATH = OCR_DIR / "benchmark_worker_stderr.log"

KEY_GROUPS = ["name", "date", "time", "amount", "percent", "qualifier"]
KEY_GROUP_LABELS = {
    "name": "人名",
    "date": "日期",
    "time": "时间",
    "amount": "金额",
    "percent": "百分号",
    "qualifier": "限定语",
}

OCR_OPTIONS = {"long_image_split": True, "max_pixels": 16_000_000, "timeout_ms": 30_000}


# --------------------------------------------------------------------------------------
# Windows memory measurement
# --------------------------------------------------------------------------------------


class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("PageFaultCount", wintypes.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


def read_process_memory(pid: int) -> dict | None:
    if os.name != "nt":
        return None
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    psapi = ctypes.WinDLL("psapi", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    psapi.GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESS_MEMORY_COUNTERS), wintypes.DWORD]
    psapi.GetProcessMemoryInfo.restype = wintypes.BOOL

    PROCESS_QUERY_INFORMATION = 0x0400
    PROCESS_VM_READ = 0x0010
    handle = kernel32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    if not handle:
        return None
    try:
        counters = PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
        if not psapi.GetProcessMemoryInfo(handle, ctypes.byref(counters), counters.cb):
            return None
        mib = 1024 * 1024
        return {
            "working_set_bytes": int(counters.WorkingSetSize),
            "peak_working_set_bytes": int(counters.PeakWorkingSetSize),
            "working_set_mb": round(counters.WorkingSetSize / mib, 2),
            "peak_working_set_mb": round(counters.PeakWorkingSetSize / mib, 2),
            "pagefile_mb": round(counters.PagefileUsage / mib, 2),
        }
    finally:
        kernel32.CloseHandle(handle)


# --------------------------------------------------------------------------------------
# Worker process wrapper
# --------------------------------------------------------------------------------------


class Worker:
    def __init__(self, exe: Path, attachments_root: Path, cwd: Path):
        self.exe = exe
        self._stderr_lines: list[str] = []
        self._stdout_queue: "queue.Queue[bytes | None]" = queue.Queue()
        self._stderr_queue: "queue.Queue[str | None]" = queue.Queue()
        self.proc = subprocess.Popen(
            [str(exe), "--attachments-root", str(attachments_root), "--models-dir", str(exe.parent / "models")],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=str(cwd),
        )
        self._out_thread = threading.Thread(target=self._pump_stdout, daemon=True)
        self._err_thread = threading.Thread(target=self._pump_stderr, daemon=True)
        self._out_thread.start()
        self._err_thread.start()

    def _pump_stdout(self) -> None:
        assert self.proc.stdout is not None
        for raw in self.proc.stdout:
            self._stdout_queue.put(raw)
        self._stdout_queue.put(None)

    def _pump_stderr(self) -> None:
        assert self.proc.stderr is not None
        for raw in self.proc.stderr:
            text = raw.decode("utf-8", "replace").rstrip("\r\n")
            self._stderr_lines.append(text)
            self._stderr_queue.put(text)
        self._stderr_queue.put(None)

    @property
    def stderr_lines(self) -> list[str]:
        return list(self._stderr_lines)

    def request(self, payload: dict, timeout: float = 90.0) -> tuple[dict, float]:
        """Send one JSON line; returns (parsed response, wall milliseconds)."""
        assert self.proc.stdin is not None
        line = json.dumps(payload, ensure_ascii=False) + "\n"
        t0 = time.perf_counter()
        self.proc.stdin.write(line.encode("utf-8"))
        self.proc.stdin.flush()
        try:
            raw = self._stdout_queue.get(timeout=timeout)
        except queue.Empty as exc:
            raise TimeoutError(f"worker did not answer {payload.get('id')} within {timeout}s; stderr={self.stderr_tail()}") from exc
        wall_ms = (time.perf_counter() - t0) * 1000.0
        if raw is None:
            raise RuntimeError(f"worker stdout closed unexpectedly (exit={self.proc.poll()}); stderr={self.stderr_tail()}")
        text = raw.decode("utf-8").strip()
        try:
            return json.loads(text), wall_ms
        except json.JSONDecodeError as exc:
            raise RuntimeError(f"non-JSON stdout line: {text!r}") from exc

    def memory(self) -> dict | None:
        try:
            return read_process_memory(self.proc.pid)
        except Exception:
            return None

    def stderr_tail(self, n: int = 8) -> str:
        return "\n".join(self._stderr_lines[-n:])

    def close_stdin(self) -> None:
        if self.proc.stdin and not self.proc.stdin.closed:
            self.proc.stdin.close()

    def wait(self, timeout: float = 15.0) -> int:
        return self.proc.wait(timeout=timeout)

    def kill(self) -> None:
        if self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(timeout=10)


# --------------------------------------------------------------------------------------
# Scoring helpers
# --------------------------------------------------------------------------------------


# Punctuation-width folding used only for the secondary "content" metric: the strict CER keeps
# full-width vs half-width punctuation distinct (which is how the engine actually emits text),
# while the folded view isolates true recognition errors (wrong/missing characters).
_WIDTH_FOLD = str.maketrans("：（）？，。；！", ":()?,.;!")


def normalize(text: str) -> str:
    """Evaluation normal form: remove all whitespace, fold case."""
    return "".join(text.split()).lower()


def content_norm(text: str) -> str:
    """Secondary normal form: normalize() plus full-width punctuation width folding."""
    return normalize(text).translate(_WIDTH_FOLD)


def levenshtein(a: str, b: str) -> int:
    if a == b:
        return 0
    if not a:
        return len(b)
    if not b:
        return len(a)
    if len(a) < len(b):
        a, b = b, a
    previous = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        current = [i]
        for j, cb in enumerate(b, 1):
            current.append(min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (0 if ca == cb else 1)))
        previous = current
    return previous[-1]


def percentile(sorted_values: list[float], p: float) -> float:
    """Linear-interpolation percentile (numpy default); returns 0 for empty input."""
    if not sorted_values:
        return 0.0
    if len(sorted_values) == 1:
        return sorted_values[0]
    rank = (len(sorted_values) - 1) * p
    low = int(rank)
    high = min(low + 1, len(sorted_values) - 1)
    frac = rank - low
    return sorted_values[low] * (1 - frac) + sorted_values[high] * frac


def directory_size(path: Path) -> int:
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file())


def dir_breakdown(root: Path) -> dict:
    models_dir = root / "models"
    total = directory_size(root)
    models = directory_size(models_dir) if models_dir.exists() else 0

    app_names = {"stellajot-ocr.exe", "stellajot-ocr.dll", "stellajot-ocr.deps.json", "stellajot-ocr.runtimeconfig.json", "stellajot-ocr.pdb"}
    app_files = 0
    largest: list[tuple[str, int]] = []
    for f in root.rglob("*"):
        if not f.is_file():
            continue
        rel = f.relative_to(root).as_posix()
        if rel in app_names:
            app_files += f.stat().st_size
        if not rel.startswith("models/"):
            largest.append((rel, f.stat().st_size))

    largest.sort(key=lambda item: item[1], reverse=True)
    runtime_and_libs = total - models - app_files
    return {
        "publish_total_bytes": total,
        "publish_total_mb": round(total / 1024 / 1024, 2),
        "models_bytes": models,
        "models_mb": round(models / 1024 / 1024, 2),
        "app_files_bytes": app_files,
        "app_files_mb": round(app_files / 1024 / 1024, 2),
        "runtime_and_libraries_bytes": runtime_and_libs,
        "runtime_and_libraries_mb": round(runtime_and_libs / 1024 / 1024, 2),
        "largest_non_model_files": [{"path": p, "bytes": b, "mb": round(b / 1024 / 1024, 2)} for p, b in largest[:8]],
        "file_count": sum(1 for f in root.rglob("*") if f.is_file()),
        "model_files": sorted(
            (
                {"path": f.relative_to(models_dir).as_posix(), "bytes": f.stat().st_size}
                for f in models_dir.rglob("*")
                if f.is_file()
            ),
            key=lambda item: item["path"],
        ) if models_dir.exists() else [],
    }


# --------------------------------------------------------------------------------------
# Benchmark
# --------------------------------------------------------------------------------------


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--exe", default=str(DEFAULT_EXE), help="path to stellajot-ocr.exe (default: ocr-worker/publish/win-x64/stellajot-ocr.exe)")
    parser.add_argument("--no-isolate", action="store_true", help="run the exe in place instead of copying its publish directory to a temp dir")
    parser.add_argument("--output", default=str(RESULTS_PATH), help="results JSON path (default: tests/ocr/benchmark_results.json)")
    parser.add_argument("--idle-after-ocr-sec", type=float, default=1.5, help="settle time before reading memory after unload")
    args = parser.parse_args()

    exe = Path(args.exe).resolve()
    if not exe.exists():
        print(f"error: exe not found: {exe}\nRun: dotnet publish ocr-worker/src/StellaJot.OcrWorker/StellaJot.OcrWorker.csproj -c Release -r win-x64 --self-contained true -o ocr-worker/publish/win-x64", file=sys.stderr)
        return 2

    if not GROUND_TRUTH.exists():
        print("ground_truth.json missing; running generate_samples.py first...")
        subprocess.run([sys.executable, str(OCR_DIR / "generate_samples.py")], check=True)

    ground_truth = json.loads(GROUND_TRUTH.read_text(encoding="utf-8"))
    samples = ground_truth["samples"]
    attachments_root = OCR_DIR

    publish_dir = exe.parent
    sizes = dir_breakdown(publish_dir)

    standalone_root: Path | None = None
    run_exe = exe
    run_dir = publish_dir
    if not args.no_isolate:
        standalone_root = Path(tempfile.mkdtemp(prefix="stellajot-wp01-standalone-"))
        run_dir = standalone_root / "stellajot-ocr"
        shutil.copytree(publish_dir, run_dir)
        run_exe = run_dir / exe.name
        copied_size = directory_size(run_dir)
        if copied_size != sizes["publish_total_bytes"]:
            raise RuntimeError(f"isolated copy size mismatch: {copied_size} != {sizes['publish_total_bytes']}")

    worker: Worker | None = None
    results: dict = {}
    try:
        # Neutral working directory: proves model resolution uses the executable directory, not cwd.
        neutral_cwd = standalone_root if standalone_root is not None else Path(tempfile.gettempdir())
        print(f"Launching {run_exe}")
        print(f"  attachments-root: {attachments_root}")
        print(f"  cwd:              {neutral_cwd}")

        t_spawn = time.perf_counter()
        worker = Worker(run_exe, attachments_root, cwd=neutral_cwd)
        health, health_ms = worker.request({"v": 1, "id": "health-1", "op": "health"})
        cold_start_ms = (time.perf_counter() - t_spawn) * 1000.0
        if not health.get("ok") or not health.get("models_ok"):
            raise RuntimeError(f"health check failed: {health}")

        mem_after_start = worker.memory()
        print(f"health ok (model={health.get('model_set')}, version={health.get('model_version')}), cold start {cold_start_ms:.0f} ms")

        per_sample: list[dict] = []
        sampled_working_set: list[float] = []

        for idx, sample in enumerate(samples):
            request = {
                "v": 1,
                "id": f"ocr-{idx + 1:02d}-{sample['id']}",
                "op": "ocr",
                "rel_path": sample["file"],
                "options": OCR_OPTIONS,
            }
            response, wall_ms = worker.request(request, timeout=120.0)
            mem = worker.memory()
            if mem:
                sampled_working_set.append(mem["working_set_mb"])

            expected_all = "".join(sample["lines"])
            expected_norm = normalize(expected_all)
            actual_text = response.get("text", "") if response.get("ok") else ""
            actual_norm = normalize(actual_text)

            edits = levenshtein(expected_norm, actual_norm)
            cer = edits / len(expected_norm) if expected_norm else 0.0

            content_expected = content_norm(expected_all)
            content_actual = content_norm(actual_text)
            content_edits = levenshtein(content_expected, content_actual)
            content_cer = content_edits / len(content_expected) if content_expected else 0.0

            missing_lines = [line for line in sample["lines"] if normalize(line) not in actual_norm]
            content_missing_lines = [line for line in sample["lines"] if content_norm(line) not in content_actual]
            key_total = 0
            key_hits = 0
            missing_keys: list[dict] = []
            per_group: dict[str, dict[str, int]] = {}
            for group in KEY_GROUPS:
                tokens = sample["key_fields"].get(group, [])
                hit = sum(1 for token in tokens if normalize(token) in actual_norm)
                per_group[group] = {"hit": hit, "total": len(tokens)}
                key_total += len(tokens)
                key_hits += hit
                for token in tokens:
                    if normalize(token) not in actual_norm:
                        missing_keys.append({"group": group, "token": token})

            per_sample.append(
                {
                    "id": sample["id"],
                    "category": sample["category"],
                    "file": sample["file"],
                    "width": sample["width"],
                    "height": sample["height"],
                    "scale": sample.get("scale"),
                    "ok": bool(response.get("ok")),
                    "status": response.get("status"),
                    "error_code": response.get("error_code"),
                    "message": response.get("message"),
                    "model_version": response.get("model_version"),
                    "wall_ms": round(wall_ms, 1),
                    "worker_elapsed_ms": response.get("elapsed_ms"),
                    "line_count": len(response.get("lines", [])) if response.get("ok") else 0,
                    "expected_line_count": len(sample["lines"]),
                    "expected_chars": len(expected_norm),
                    "edits": edits,
                    "cer": round(cer, 6),
                    "content_edits": content_edits,
                    "content_cer": round(content_cer, 6),
                    "format_only_edits": max(0, edits - content_edits),
                    "missing_line_count": len(missing_lines),
                    "missing_lines": missing_lines[:20],
                    "content_missing_line_count": len(content_missing_lines),
                    "content_missing_lines": content_missing_lines[:20],
                    "key_hit": key_hits,
                    "key_total": key_total,
                    "key_by_group": per_group,
                    "missing_keys": missing_keys,
                    "actual_text": actual_text,
                    "actual_lines": [line.get("text", "") for line in response.get("lines", [])] if response.get("ok") else [],
                    "score_min": min((line.get("score", 0.0) for line in response.get("lines", [])), default=None) if response.get("ok") else None,
                    "score_mean": round(statistics.fmean(line.get("score", 0.0) for line in response.get("lines", [])), 4) if response.get("ok") and response.get("lines") else None,
                }
            )
            print(
                f"  [{idx + 1:02d}/{len(samples)}] {sample['id']:<11} {wall_ms:7.1f} ms  "
                f"CER={cer * 100:5.2f}% (content {content_cer * 100:4.2f}%)  keys={key_hits}/{key_total}  "
                f"lines={len(response.get('lines', []))}/{len(sample['lines'])}"
            )

        # ---- memory + unload ----
        mem_before_unload = worker.memory()
        unload_response, unload_wall_ms = worker.request({"v": 1, "id": "unload-1", "op": "unload"})
        time.sleep(args.idle_after_ocr_sec)
        mem_after_unload = worker.memory()

        # ---- shutdown ----
        shutdown_response, shutdown_wall_ms = worker.request({"v": 1, "id": "shutdown-1", "op": "shutdown"})
        exit_code = worker.wait(timeout=15.0)
        stderr_lines = worker.stderr_lines
        STDERR_LOG_PATH.write_text("\n".join(stderr_lines) + "\n", encoding="utf-8")

        # ---- aggregate metrics ----
        def aggregate(rows: list[dict]) -> dict:
            edits = sum(r["edits"] for r in rows)
            content_edits = sum(r["content_edits"] for r in rows)
            chars = sum(r["expected_chars"] for r in rows)
            missing_lines = sum(r["missing_line_count"] for r in rows)
            content_missing_lines = sum(r["content_missing_line_count"] for r in rows)
            total_lines = sum(r["expected_line_count"] for r in rows)
            key_hits = sum(r["key_hit"] for r in rows)
            key_total = sum(r["key_total"] for r in rows)
            groups = {}
            for group in KEY_GROUPS:
                hit = sum(r["key_by_group"][group]["hit"] for r in rows)
                total = sum(r["key_by_group"][group]["total"] for r in rows)
                groups[group] = {
                    "label": KEY_GROUP_LABELS[group],
                    "hit": hit,
                    "total": total,
                    "rate": round(hit / total, 4) if total else None,
                }
            return {
                "samples": len(rows),
                "expected_chars": chars,
                "edits": edits,
                "cer": round(edits / chars, 6) if chars else 0.0,
                "content_edits": content_edits,
                "content_cer": round(content_edits / chars, 6) if chars else 0.0,
                "format_only_edits": edits - content_edits,
                "expected_lines": total_lines,
                "missing_lines": missing_lines,
                "line_recall": round(1 - missing_lines / total_lines, 4) if total_lines else None,
                "missed_line_rate": round(missing_lines / total_lines, 4) if total_lines else None,
                "content_missing_lines": content_missing_lines,
                "content_line_recall": round(1 - content_missing_lines / total_lines, 4) if total_lines else None,
                "content_missed_line_rate": round(content_missing_lines / total_lines, 4) if total_lines else None,
                "key_hit": key_hits,
                "key_total": key_total,
                "key_match_rate": round(key_hits / key_total, 4) if key_total else None,
                "key_groups": groups,
            }

        categories = list(ground_truth["categories"].keys())
        by_category = {cat: aggregate([r for r in per_sample if r["category"] == cat]) for cat in categories}
        overall = aggregate(per_sample)
        all_ok = all(r["ok"] for r in per_sample)

        # ---- timing ----
        first_wall = per_sample[0]["wall_ms"]
        hot = sorted(r["wall_ms"] for r in per_sample[1:])
        worker_elapsed_all = sorted(r["worker_elapsed_ms"] for r in per_sample if r["worker_elapsed_ms"] is not None)
        worker_hot = sorted(r["worker_elapsed_ms"] for r in per_sample[1:] if r["worker_elapsed_ms"] is not None)
        timings = {
            "cold_start_ms": round(cold_start_ms, 1),
            "health_roundtrip_ms": round(health_ms, 1),
            "first_image_wall_ms": round(first_wall, 1),
            "first_image_worker_elapsed_ms": per_sample[0]["worker_elapsed_ms"],
            "hot_wall_ms": {
                "count": len(hot),
                "min": round(hot[0], 1) if hot else None,
                "mean": round(statistics.fmean(hot), 1) if hot else None,
                "p50": round(percentile(hot, 0.50), 1),
                "p95": round(percentile(hot, 0.95), 1),
                "max": round(hot[-1], 1) if hot else None,
            },
            "hot_worker_elapsed_ms": {
                "count": len(worker_hot),
                "min": worker_hot[0] if worker_hot else None,
                "mean": round(statistics.fmean(worker_hot), 1) if worker_hot else None,
                "p50": round(percentile(worker_hot, 0.50), 1),
                "p95": round(percentile(worker_hot, 0.95), 1),
                "max": worker_hot[-1] if worker_hot else None,
            },
            "by_category_wall_ms": {
                cat: {
                    "p50": round(percentile(sorted(r["wall_ms"] for r in per_sample if r["category"] == cat), 0.50), 1),
                    "p95": round(percentile(sorted(r["wall_ms"] for r in per_sample if r["category"] == cat), 0.95), 1),
                    "mean": round(statistics.fmean(r["wall_ms"] for r in per_sample if r["category"] == cat), 1),
                }
                for cat in categories
            },
            "hot_wall_ms_excluding_long": {
                "count": len([r for r in per_sample[1:] if r["category"] != "long"]),
                "p50": round(percentile(sorted(r["wall_ms"] for r in per_sample[1:] if r["category"] != "long"), 0.50), 1),
                "p95": round(percentile(sorted(r["wall_ms"] for r in per_sample[1:] if r["category"] != "long"), 0.95), 1),
            },
        }

        memory = {
            "after_start_mb": mem_after_start["working_set_mb"] if mem_after_start else None,
            "max_sampled_working_set_mb": max(sampled_working_set) if sampled_working_set else None,
            "before_unload_mb": mem_before_unload["working_set_mb"] if mem_before_unload else None,
            "after_unload_mb": mem_after_unload["working_set_mb"] if mem_after_unload else None,
            "peak_working_set_os_mb": mem_before_unload["peak_working_set_mb"] if mem_before_unload else None,
            "after_unload_peak_os_mb": mem_after_unload["peak_working_set_mb"] if mem_after_unload else None,
            "after_unload_settle_sec": args.idle_after_ocr_sec,
            "unload_response": unload_response,
            "unload_wall_ms": round(unload_wall_ms, 1),
        }

        failures = [
            {
                "id": r["id"],
                "category": r["category"],
                "cer": r["cer"],
                "edits": r["edits"],
                "content_cer": r["content_cer"],
                "content_edits": r["content_edits"],
                "format_only_edits": r["format_only_edits"],
                "expected_chars": r["expected_chars"],
                "missing_lines": r["missing_lines"],
                "content_missing_lines": r["content_missing_lines"],
                "missing_keys": r["missing_keys"],
                "actual_lines": r["actual_lines"],
            }
            for r in per_sample
            if (not r["ok"]) or r["edits"] > 0 or r["missing_line_count"] > 0 or r["missing_keys"]
        ]

        results = {
            "schema_version": 1,
            "generated_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "environment": {
                "platform": platform.platform(),
                "machine": platform.machine(),
                "processor": platform.processor(),
                "cpu_count": os.cpu_count(),
                "python": platform.python_version(),
            },
            "exe": {
                "source_publish_dir": str(publish_dir),
                "run_exe": str(run_exe),
                "isolated_copy": standalone_root is not None,
                "isolated_root": str(standalone_root) if standalone_root is not None else None,
                "cwd": str(neutral_cwd),
                "attachments_root": str(attachments_root),
            },
            "health": health,
            "protocol": {
                "all_ok": all_ok,
                "samples": len(per_sample),
                "shutdown_response": shutdown_response,
                "shutdown_wall_ms": round(shutdown_wall_ms, 1),
                "exit_code": exit_code,
                "stderr_line_count": len(stderr_lines),
                "stderr_log": str(STDERR_LOG_PATH.relative_to(REPO_ROOT)),
            },
            "timings": timings,
            "memory": memory,
            "sizes": sizes,
            "ground_truth": {
                "path": str(GROUND_TRUTH.relative_to(REPO_ROOT)),
                "total_samples": ground_truth["total_samples"],
                "categories": ground_truth["categories"],
            },
            "metrics": {"overall": overall, "by_category": by_category},
            "samples": per_sample,
            "failures": failures,
        }

        out_path = Path(args.output)
        out_path.write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

        # ---- console summary ----
        print("\n=== Metrics by category ===")
        print("strict CER: whitespace stripped + lowercase; content CER additionally folds full-width/half-width punctuation")
        print(f"{'category':<8} {'n':>2} {'CER%':>7} {'cCER%':>7} {'missLine%':>9} {'cMissL%':>8} {'keyMatch%':>9} {'name':>7} {'date':>7} {'time':>7} {'amount':>7} {'pct':>7} {'qual':>7}")
        for cat in categories:
            m = by_category[cat]
            g = m["key_groups"]
            def fmt(gname: str) -> str:
                v = g[gname]["rate"]
                return "n/a" if v is None else f"{v * 100:.1f}"
            print(
                f"{cat:<8} {m['samples']:>2} {m['cer'] * 100:>7.2f} {m['content_cer'] * 100:>7.2f} {(m['missed_line_rate'] or 0) * 100:>9.2f} "
                f"{(m['content_missed_line_rate'] or 0) * 100:>8.2f} {(m['key_match_rate'] or 0) * 100:>9.2f} {fmt('name'):>7} {fmt('date'):>7} {fmt('time'):>7} "
                f"{fmt('amount'):>7} {fmt('percent'):>7} {fmt('qualifier'):>7}"
            )
        m = overall
        g = m["key_groups"]
        print(
            f"{'OVERALL':<8} {m['samples']:>2} {m['cer'] * 100:>7.2f} {m['content_cer'] * 100:>7.2f} {(m['missed_line_rate'] or 0) * 100:>9.2f} "
            f"{(m['content_missed_line_rate'] or 0) * 100:>8.2f} {(m['key_match_rate'] or 0) * 100:>9.2f} "
            + " ".join(
                f"{(g[k]['rate'] * 100 if g[k]['rate'] is not None else 0):>7.1f}" for k in KEY_GROUPS
            )
        )
        print(
            f"\nEdits overall: strict={m['edits']} (format-only={m['format_only_edits']}, content={m['content_edits']}) "
            f"over {m['expected_chars']} expected chars"
        )
        print("\n=== Timing / memory / size ===")
        print(f"cold start (spawn->health): {timings['cold_start_ms']} ms")
        print(f"first image (cold OCR):     {timings['first_image_wall_ms']} ms (worker elapsed {timings['first_image_worker_elapsed_ms']} ms)")
        print(f"hot OCR wall P50/P95:       {timings['hot_wall_ms']['p50']} / {timings['hot_wall_ms']['p95']} ms")
        print(f"hot OCR P50/P95 (non-long): {timings['hot_wall_ms_excluding_long']['p50']} / {timings['hot_wall_ms_excluding_long']['p95']} ms")
        print(f"peak working set (OS):      {memory['peak_working_set_os_mb']} MB; before unload {memory['before_unload_mb']} MB; after unload {memory['after_unload_mb']} MB")
        print(f"publish dir total:          {sizes['publish_total_mb']} MB (models {sizes['models_mb']} MB, runtime+libs {sizes['runtime_and_libraries_mb']} MB, app files {sizes['app_files_mb']} MB)")
        print(f"shutdown exit code:         {exit_code}")
        print(f"\nResults written to {out_path}")
        print(f"Failures / imperfect samples: {len(failures)}")
    finally:
        if worker is not None:
            worker.kill()
        if standalone_root is not None:
            shutil.rmtree(standalone_root, ignore_errors=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
