#!/usr/bin/env node
/**
 * StellaJot AtomGit 国内更新镜像同步脚本（纯 Node.js 22 内置模块，零第三方依赖）。
 *
 * 职责：
 * 1. 读取指定 GitHub Release（`vX.Y.Z`）的全部便携包资产与现有 `latest.json`；
 * 2. 通过 AtomGit OpenAPI v5 创建/复用同名 Release 并上传完整包、增量 core 包与 SHA256SUMS.txt；
 * 3. 提取 AtomGit 附件公开下载直链，用与 GitHub 相同的 `STELLAJOT_UPDATER_PRIVATE_KEY` 签出
 *    `latest-cn.json` + `latest-cn.json.sig`（并以内嵌公钥回验 `hex_verify=true`）；
 * 4. 将 `latest-cn.json` + `latest-cn.json.sig` 同步上传至 AtomGit Release 与 `updater-mirror` 分支；
 * 5. 执行无 Cookie 匿名 HTTP 可达性探活，确保国内用户无需登录即可直连校验与下载。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { BUILTIN_UPDATER_PUBLIC_KEY } from "./generate-updater-manifest.mjs";

const GITHUB_API = "https://api.github.com";
const ATOMGIT_API = "https://api.atomgit.com/api/v5";
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function envRequired(name) {
  const value = (process.env[name] ?? "").trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, { headers });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 400)}`);
  }
  return text ? JSON.parse(text) : {};
}

async function downloadFile(url, destPath, headers = {}) {
  const res = await fetch(url, { headers, redirect: "follow" });
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}) ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buf);
  return buf;
}

function signManifestBytes(manifestBytes, privateKeyPem, publicKeyHex = BUILTIN_UPDATER_PUBLIC_KEY) {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const sig = crypto.sign(null, manifestBytes, privateKey);
  if (sig.length !== 64) {
    throw new Error(`Unexpected Ed25519 signature length: ${sig.length}`);
  }
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(publicKeyHex, "hex")]),
    format: "der",
    type: "spki",
  });
  if (!crypto.verify(null, manifestBytes, publicKey, sig)) {
    throw new Error("Ed25519 private key does not match BUILTIN_UPDATER_PUBLIC_KEY");
  }
  return sig.toString("hex");
}

async function ensureAtomGitRelease(atomgitRepo, tag, name, body, headers) {
  const existingRes = await fetch(
    `${ATOMGIT_API}/repos/${atomgitRepo}/releases/tags/${encodeURIComponent(tag)}`,
    { headers },
  );
  if (existingRes.ok) {
    const data = await existingRes.json();
    console.log(`[atomgit] reusing existing release tag=${data.tag_name ?? tag} id=${data.id ?? "n/a"}`);
    return data;
  }
  const createRes = await fetch(`${ATOMGIT_API}/repos/${atomgitRepo}/releases`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      tag_name: tag,
      name: name || `StellaJot ${tag}`,
      body: body || "",
      target_commitish: tag,
      prerelease: false,
    }),
  });
  const text = await createRes.text();
  if (!createRes.ok) {
    throw new Error(`Create AtomGit release failed (${createRes.status}): ${text.slice(0, 400)}`);
  }
  const created = JSON.parse(text);
  console.log(`[atomgit] created release tag=${created.tag_name ?? tag} id=${created.id ?? "n/a"}`);
  return created;
}

function putFileViaCurl(presignedUrl, putHeaders, filePath) {
  const args = [
    "--silent",
    "--show-error",
    "--location",
    "--connect-timeout",
    "30",
    "--max-time",
    "1800",
    "--retry",
    "2",
    "--retry-delay",
    "5",
    "-X",
    "PUT",
    "-T",
    filePath,
    "-w",
    "\n__HTTP_STATUS__:%{http_code}",
  ];
  for (const [k, v] of Object.entries(putHeaders)) {
    args.push("-H", `${k}: ${v}`);
  }
  args.push(presignedUrl);
  const out = execFileSync("curl", args, {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  const marker = "\n__HTTP_STATUS__:";
  const idx = out.lastIndexOf(marker);
  const body = idx >= 0 ? out.slice(0, idx) : out;
  const status = idx >= 0 ? Number(out.slice(idx + marker.length).trim()) : 0;
  return { status, body };
}

async function uploadAtomGitAsset(atomgitRepo, tag, releaseId, filePath, fileName, headers) {
  const stat = fs.statSync(filePath);
  const encodedTag = encodeURIComponent(tag);
  const encodedName = encodeURIComponent(fileName);

  // 1) AtomGit / GitCode OpenAPI v5 标准两步直传：GET .../releases/:tag/upload_url -> PUT OBS 预签名地址
  const uploadUrlEndpoint = `${ATOMGIT_API}/repos/${atomgitRepo}/releases/${encodedTag}/upload_url?file_name=${encodedName}&file_size=${stat.size}`;
  const urlRes = await fetch(uploadUrlEndpoint, {
    method: "GET",
    headers: { ...headers, Accept: "application/json" },
  });
  const urlText = await urlRes.text();
  if (urlRes.ok) {
    const parsed = urlText ? JSON.parse(urlText) : {};
    const presignedUrl = parsed.url || parsed.upload_url || parsed.data?.url;
    if (!presignedUrl) {
      throw new Error(`AtomGit upload_url missing url for ${fileName}: ${urlText.slice(0, 300)}`);
    }
    const host = (() => {
      try {
        return new URL(presignedUrl).host;
      } catch {
        return "unknown";
      }
    })();
    console.log(`[atomgit] upload_url ok for ${fileName} (${stat.size} bytes) -> ${host}`);
    const extraHeaders =
      parsed.headers && typeof parsed.headers === "object" ? parsed.headers : {};
    const putHeaders = { ...extraHeaders };
    const hasContentType = Object.keys(putHeaders).some(
      (k) => k.toLowerCase() === "content-type",
    );
    if (!hasContentType) {
      putHeaders["Content-Type"] = "application/octet-stream";
    }
    const startedAt = Date.now();
    const { status, body } = putFileViaCurl(presignedUrl, putHeaders, filePath);
    if (status < 200 || status >= 300) {
      throw new Error(
        `AtomGit OBS PUT failed for ${fileName} (HTTP ${status}): ${body.slice(0, 300)}`,
      );
    }
    const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(`[atomgit] uploaded via presigned PUT: ${fileName} (${stat.size} bytes, ${sec}s)`);
    return body && body.trim().startsWith("{") ? JSON.parse(body) : {};
  }

  // 2) 回退旧式 multipart 直传：优先使用 tag，其次才使用 releaseId
  const fileBuffer = fs.readFileSync(filePath);
  const refKey = releaseId != null && releaseId !== "" ? encodeURIComponent(String(releaseId)) : encodedTag;
  const form = new FormData();
  const blob = new Blob([fileBuffer]);
  form.append("file", blob, fileName);
  const res = await fetch(
    `${ATOMGIT_API}/repos/${atomgitRepo}/releases/${refKey}/attach_files`,
    {
      method: "POST",
      headers,
      body: form,
    },
  );
  const text = await res.text();
  if (!res.ok) {
    throw new Error(
      `Upload ${fileName} failed (upload_url=${urlRes.status}: ${urlText.slice(0, 200)} | attach_files=${res.status}: ${text.slice(0, 200)})`,
    );
  }
  return text ? JSON.parse(text) : {};
}

async function probeAnonymousUrl(url, label, useRange = true) {
  const headers = {
    "User-Agent": "StellaJot-Updater/0.5.0",
    ...(useRange ? { Range: "bytes=0-0" } : {}),
  };
  const res = await fetch(url, {
    method: "GET",
    headers,
    redirect: "follow",
  });
  if (!res.ok && res.status !== 206) {
    throw new Error(`Anonymous probe failed for ${label} (${res.status}): ${url}`);
  }
  console.log(`[probe] OK (${res.status}) ${label} -> ${url}`);
}

function pushUpdaterMirrorBranch(atomgitRepo, atomgitToken, workDir, manifestPath, sigPath, tag) {
  const repoDir = path.join(workDir, "mirror-branch");
  fs.mkdirSync(repoDir, { recursive: true });
  const remoteUrl = `https://oauth2:${encodeURIComponent(atomgitToken)}@atomgit.com/${atomgitRepo}.git`;
  const runGit = (args) =>
    execFileSync("git", args, {
      cwd: repoDir,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  runGit(["init"]);
  runGit(["config", "user.name", "StellaJot Release Bot"]);
  runGit(["config", "user.email", "release-bot@stellajot.local"]);
  runGit(["checkout", "--orphan", "updater-mirror"]);
  fs.copyFileSync(manifestPath, path.join(repoDir, "latest-cn.json"));
  fs.copyFileSync(sigPath, path.join(repoDir, "latest-cn.json.sig"));
  // raw.atomgit.com 仅预览常见文本后缀（.json/.txt），.sig 会返回「暂不支持预览」，同步写入 .txt 副本供直连验签
  fs.copyFileSync(sigPath, path.join(repoDir, "latest-cn.sig.txt"));
  runGit(["add", "latest-cn.json", "latest-cn.json.sig", "latest-cn.sig.txt"]);
  runGit(["commit", "-m", `chore(mirror): update latest-cn.json for ${tag}`]);
  runGit(["push", "--force", remoteUrl, "HEAD:refs/heads/updater-mirror"]);
  console.log(`[atomgit] pushed updater-mirror branch for ${tag}`);
}

async function main() {
  const tag = (process.argv[2] ?? process.env.SOURCE_TAG ?? "").trim();
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error(`Tag must strictly match vX.Y.Z, got: '${tag}'`);
  }
  const ghRepo = envRequired("GITHUB_REPOSITORY");
  const atomgitRepo = (process.env.ATOMGIT_REPOSITORY ?? ghRepo).trim();
  const ghToken = (process.env.GH_TOKEN ?? "").trim();
  const atomgitToken = envRequired("ATOMGIT_TOKEN");
  const privateKeyPem = envRequired("STELLAJOT_UPDATER_PRIVATE_KEY");

  const ghHeaders = {
    Accept: "application/vnd.github+json",
    ...(ghToken ? { Authorization: `Bearer ${ghToken}` } : {}),
  };
  const atomHeaders = {
    Authorization: `Bearer ${atomgitToken}`,
  };

  console.log(`[sync] fetching GitHub release ${ghRepo}@${tag}`);
  const ghRelease = await fetchJson(
    `${GITHUB_API}/repos/${ghRepo}/releases/tags/${encodeURIComponent(tag)}`,
    ghHeaders,
  );
  const assets = Array.isArray(ghRelease.assets) ? ghRelease.assets : [];
  const version = tag.slice(1);
  const fullName = `StellaJot-v${version}-Windows-x64.zip`;
  const coreName = `stellajot-core-v${version}-Windows-x64.zip`;
  const requiredNames = [fullName, coreName, "SHA256SUMS.txt", "latest.json"];
  const optionalPackNames = [
    "stellajot-pack-ocr-win-x64.zip",
    "stellajot-pack-memory-bge-small-zh-v1.5.zip",
    "stellajot-pack-voice-sensevoice-win-x64.zip",
  ];

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stellajot-atomgit-"));
  try {
    const localFiles = new Map();
    const presentOptionalPacks = [];
    for (const name of requiredNames) {
      const asset = assets.find((item) => item.name === name);
      if (!asset) {
        throw new Error(`Missing GitHub Release asset: ${name}`);
      }
      const dest = path.join(workDir, name);
      await downloadFile(asset.browser_download_url, dest, ghHeaders);
      localFiles.set(name, dest);
      console.log(`[sync] downloaded ${name} (${fs.statSync(dest).size} bytes)`);
    }
    for (const name of optionalPackNames) {
      const asset = assets.find((item) => item.name === name);
      if (asset) {
        const dest = path.join(workDir, name);
        await downloadFile(asset.browser_download_url, dest, ghHeaders);
        localFiles.set(name, dest);
        presentOptionalPacks.push(name);
        console.log(`[sync] downloaded module pack ${name} (${fs.statSync(dest).size} bytes)`);
      }
    }

    const atomRelease = await ensureAtomGitRelease(
      atomgitRepo,
      tag,
      ghRelease.name || `StellaJot ${tag}`,
      ghRelease.body || "",
      atomHeaders,
    );
    const releaseId = atomRelease.id;
    const existingAssets = Array.isArray(atomRelease.assets) ? atomRelease.assets : [];
    const uploadedUrls = new Map();
    for (const asset of existingAssets) {
      if (asset?.name && asset?.browser_download_url && asset?.type !== "source") {
        uploadedUrls.set(asset.name, asset.browser_download_url);
      }
    }

    // 按文件从小到大上传，优先快速验证小文件链路并规避大文件超时阻塞
    const uploadQueue = ["SHA256SUMS.txt", coreName, ...presentOptionalPacks, fullName].sort(
      (a, b) => fs.statSync(localFiles.get(a)).size - fs.statSync(localFiles.get(b)).size,
    );
    for (const name of uploadQueue) {
      if (uploadedUrls.has(name)) {
        console.log(`[atomgit] asset already exists, skipping upload: ${name} -> ${uploadedUrls.get(name)}`);
        continue;
      }
      const uploaded = await uploadAtomGitAsset(
        atomgitRepo,
        tag,
        releaseId,
        localFiles.get(name),
        name,
        atomHeaders,
      );
      const url =
        uploaded?.browser_download_url ||
        uploaded?.download_url ||
        `https://atomgit.com/${atomgitRepo}/releases/download/${tag}/${encodeURIComponent(name)}`;
      uploadedUrls.set(name, url);
      console.log(`[atomgit] uploaded ${name} -> ${url}`);
    }

    // 重新查询 Release 资产，优先采用 API 返回的真实直链
    const refreshed = await fetchJson(
      `${ATOMGIT_API}/repos/${atomgitRepo}/releases/tags/${encodeURIComponent(tag)}`,
      atomHeaders,
    );
    if (Array.isArray(refreshed.assets)) {
      for (const asset of refreshed.assets) {
        if (asset?.name && asset?.browser_download_url) {
          uploadedUrls.set(asset.name, asset.browser_download_url);
        }
      }
    }

    const baseManifest = JSON.parse(fs.readFileSync(localFiles.get("latest.json"), "utf8"));
    const cnManifest = {
      ...baseManifest,
      full: {
        ...baseManifest.full,
        url: uploadedUrls.get(fullName),
      },
      core: baseManifest.core
        ? {
            ...baseManifest.core,
            url: uploadedUrls.get(coreName),
          }
        : undefined,
    };
    const cnManifestBytes = Buffer.from(`${JSON.stringify(cnManifest, null, 2)}\n`, "utf8");
    const cnSigHex = signManifestBytes(cnManifestBytes, privateKeyPem);

    const cnManifestPath = path.join(workDir, "latest-cn.json");
    const cnSigPath = path.join(workDir, "latest-cn.json.sig");
    fs.writeFileSync(cnManifestPath, cnManifestBytes);
    fs.writeFileSync(cnSigPath, cnSigHex, "ascii");

    if (!uploadedUrls.has("latest-cn.json")) {
      await uploadAtomGitAsset(atomgitRepo, tag, releaseId, cnManifestPath, "latest-cn.json", atomHeaders);
    }
    if (!uploadedUrls.has("latest-cn.json.sig")) {
      await uploadAtomGitAsset(atomgitRepo, tag, releaseId, cnSigPath, "latest-cn.json.sig", atomHeaders);
    }

    pushUpdaterMirrorBranch(atomgitRepo, atomgitToken, workDir, cnManifestPath, cnSigPath, tag);

    const releaseManifestUrl = `https://atomgit.com/${atomgitRepo}/releases/download/${tag}/latest-cn.json`;
    const releaseSigUrl = `https://atomgit.com/${atomgitRepo}/releases/download/${tag}/latest-cn.json.sig`;
    await probeAnonymousUrl(releaseManifestUrl, "release latest-cn.json", false);
    await probeAnonymousUrl(releaseSigUrl, "release latest-cn.json.sig", false);
    await probeAnonymousUrl(cnManifest.full.url, fullName, true);
    if (cnManifest.core?.url) {
      await probeAnonymousUrl(cnManifest.core.url, coreName, true);
    }
    // raw.atomgit.com 在海外 CI 出口偶发 WAF 403（国内直连正常 200），探活仅记录不阻断已验证的 Release 同步
    for (const [label, rawUrl] of [
      ["raw latest-cn.json", `https://raw.atomgit.com/${atomgitRepo}/raw/updater-mirror/latest-cn.json`],
      ["raw latest-cn.sig.txt", `https://raw.atomgit.com/${atomgitRepo}/raw/updater-mirror/latest-cn.sig.txt`],
    ]) {
      try {
        await probeAnonymousUrl(rawUrl, label, false);
      } catch (err) {
        console.warn(`[probe] WARN (non-fatal from CI egress) ${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    console.log(`[sync] AtomGit domestic mirror verified and published for ${tag}`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`[sync-atomgit] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
