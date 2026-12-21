"""Windows desktop smoke test. Run with Python 3.10+ and a built StellaJot exe.

Uses a disposable local database and WebView2 profile. Leave the pointer away
from the bottom right of the work area during the 15-second countdown.
"""

import ctypes as ct
from ctypes import wintypes as wt
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing, contextmanager


def visible_windows(pid):
    user = ct.windll.user32
    windows = {}

    @ct.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def visit(hwnd, _):
        owner = wt.DWORD()
        user.GetWindowThreadProcessId(hwnd, ct.byref(owner))
        if owner.value == pid and user.IsWindowVisible(hwnd):
            title = ct.create_unicode_buffer(128)
            user.GetWindowTextW(hwnd, title, len(title))
            windows[hwnd] = title.value
        return True

    user.EnumWindows(visit, 0)
    return windows


def wait_for(proc, condition, timeout, message):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if proc.poll() is not None:
            raise RuntimeError(f"Application exited with code {proc.returncode}")
        result = condition()
        if result:
            return result
        time.sleep(0.05)
    raise AssertionError(message)


def run(exe, root):
    user = ct.windll.user32
    user.GetForegroundWindow.restype = wt.HWND
    user.GetWindowLongW.argtypes = [wt.HWND, ct.c_int]
    data = root / "data"
    data.mkdir()
    db = data / "stellajot.db"
    env = dict(os.environ, STELLAJOT_DATA_DIR=str(data),
               WEBVIEW2_USER_DATA_FOLDER=str(root / "WebView2"))

    def ready(proc):
        # SQLite creates the file before migrations commit. A startup window
        # alone is also insufficient to identify the initialized dock.
        if not db.is_file() or "星便签 StellaJot" not in visible_windows(proc.pid).values():
            return False
        try:
            with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=0.2)) as conn:
                return conn.execute("PRAGMA user_version").fetchone()[0] >= 4
        except sqlite3.OperationalError:
            return False

    @contextmanager
    def launch():
        with subprocess.Popen([str(exe), "--autostart"], cwd=root, env=env) as proc:
            try:
                wait_for(proc, lambda: ready(proc), 20, "Dock or reminder schema not ready")
                yield proc
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=10)

    def popups(proc):
        return [h for h, title in visible_windows(proc.pid).items() if title == "星便签 · 提醒"]

    def receipts():
        with sqlite3.connect(db) as conn:
            return conn.execute(
                "SELECT state, receipt, display_count, displayed_at-remind_at "
                "FROM reminder_events WHERE item_id LIKE 'smoke-%'"
            ).fetchall()

    with launch():
        pass  # Let the app create its own current schema before seeding.
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("INSERT OR REPLACE INTO settings(key,value_json) VALUES "
                     "('reminders.sound_enabled','false')")

    with launch() as proc:
        # Start the countdown after cold startup, allowing a scheduler poll.
        now = time.time_ns() // 1_000_000
        due = now + 9000
        with closing(sqlite3.connect(db)) as conn, conn:
            conn.executemany(
                "INSERT INTO items(id,kind,title,plan_day,due_at,remind_at,tz,created_at,updated_at) "
                "VALUES (?,'todo',?,date('now','localtime'),?,?,'Asia/Shanghai',?,?)",
                [(f"smoke-{i}", f"样例事项 {i}", due + 600000, due, now, now) for i in range(3)],
            )
        time.sleep(max(0, due / 1000 - time.time() - 1))
        foreground = user.GetForegroundWindow()
        windows = wait_for(proc, lambda: popups(proc), 4, "No reminder popup")
        assert len(windows) == 1 and user.GetWindowLongW(windows[0], -20) & 8, windows
        wait_for(proc, lambda: len(receipts()) == 3 and all(r[1] == "window" for r in receipts()),
                 2, "Popup appeared without a WebView display receipt")
        rows = receipts()
        assert all(r[:3] == ("displayed", "window", 1) and 0 <= r[3] <= 2000 for r in rows), rows
        assert foreground == user.GetForegroundWindow(), "Foreground window changed"
        print("Three display receipts, latency in ms:", [r[3] for r in rows], flush=True)
        wait_for(proc, lambda: not popups(proc), 19, "Popup stayed visible. Check hover/focus.")
        elapsed = time.time() - due / 1000
        assert 14 <= elapsed <= 19, elapsed
        print(f"Hidden after {elapsed:.2f}s", flush=True)

    with launch() as proc:
        time.sleep(3)
        assert not popups(proc) and receipts() == rows, "Duplicate reminder after restart"
    print("PASS")


if __name__ == "__main__":
    if os.name != "nt" or len(sys.argv) != 2:
        raise SystemExit("Usage on Windows: python reminder_smoke.py path/to/stellajot.exe")
    with tempfile.TemporaryDirectory(prefix="stellajot-reminders-", ignore_cleanup_errors=True) as tmp:
        run(Path(sys.argv[1]).resolve(strict=True), Path(tmp))
