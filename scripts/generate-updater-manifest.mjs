#!/usr/bin/env node
/**
 * StellaJot v0.2.2 更新清单生成器（仅 Node.js 内置模块，零外部依赖）。
 *
 * 读取发布产物（完整包 ZIP、增量主程序 ZIP、随包 OCR manifest 与记忆增强 pack_meta.json），
 * 生成 `portable/latest.json`；若提供 `STELLAJOT_UPDATER_PRIVATE_KEY`（PKCS8 PEM），
 * 则使用 Ed25519 签出 128 位小写 hex 的 `portable/latest.json.sig`，并以内置公钥回验，
 * 防止 CI Secret 与客户端内置公钥错配。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GITHUB_DOWNLOAD_BASE = "https://github.com/Sandyzzx/StellaJot/releases/download";
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export const BUILTIN_UPDATER_PUBLIC_KEY =
  "4e31b228fce788d8058c4dfa75182925cf275183ed01aedecc6834a8291e1be1";

function resolveFromCwd(value) {
  return path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);
}

function requireOption(options, key) {
  const value = options[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Missing required option --${key}`);
  }
  return value.trim();
}

export function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (!raw.startsWith("--")) {
      throw new Error(`Unexpected argument: ${raw}`);
    }
    const equals = raw.indexOf("=");
    const key = equals >= 0 ? raw.slice(2, equals) : raw.slice(2);
    let value;
    if (equals >= 0) {
      value = raw.slice(equals + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined) {
        throw new Error(`Missing value for --${key}`);
      }
      index += 1;
    }
    options[key] = value;
  }
  return options;
}

export function extractChangelogSection(markdown, version) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let start = -1;
  let end = lines.length;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const versionHeading = /^##\s+\[([^\]]+)\]/.exec(line);
    if (versionHeading) {
      if (start >= 0) {
        end = index;
        break;
      }
      if (versionHeading[1].trim() === version) {
        start = index + 1;
      }
      continue;
    }
    if (start >= 0 && /^##\s+/.test(line)) {
      end = index;
      break;
    }
  }
  if (start < 0) return "";
  return lines.slice(start, end).join("\n").trim();
}

async function fileDigest(filePath) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Expected a file: ${filePath}`);
  }
  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return { bytes: stat.size, sha256: hash.digest("hex") };
}

function requireFile(filePath, label) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    throw new Error(`Missing ${label}: ${filePath}`);
  }
}

function buildPublicKey(publicKeyHex) {
  if (!/^[0-9a-f]{64}$/.test(publicKeyHex)) {
    throw new Error("Updater public key must be 64 lowercase hex characters (32 bytes raw)");
  }
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(publicKeyHex, "hex")]),
    format: "der",
    type: "spki",
  });
}

export async function generateUpdaterManifest(options, env = process.env) {
  const version = requireOption(options, "version");
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`--version must be strict X.Y.Z, got: ${version}`);
  }
  const tag = (options.tag ?? `v${version}`).trim();
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new Error(`--tag must be strict vX.Y.Z, got: ${tag}`);
  }
  if (tag !== `v${version}`) {
    throw new Error(`--tag ${tag} does not match --version ${version}`);
  }
  const outDir = resolveFromCwd(options["out-dir"] ?? path.join(REPO_ROOT, "portable"));
  const packagedDir = resolveFromCwd(
    options["packaged-dir"] ??
      path.join(REPO_ROOT, "portable", `StellaJot-v${version}-Windows-x64`),
  );
  const fullZip = resolveFromCwd(
    options["full-zip"] ??
      path.join(REPO_ROOT, "portable", `StellaJot-v${version}-Windows-x64.zip`),
  );
  const coreZip = resolveFromCwd(
    options["core-zip"] ??
      path.join(REPO_ROOT, "portable", `stellajot-core-v${version}-Windows-x64.zip`),
  );
  const ocrManifest = resolveFromCwd(
    options["ocr-manifest"] ?? path.join(packagedDir, "ocr", "models", "manifest.json"),
  );
  const memoryMeta = resolveFromCwd(
    options["memory-meta"] ??
      path.join(packagedDir, "memory-pack", "bge-small-zh-v1.5", "pack_meta.json"),
  );
  const publishedAt = (options["published-at"] ?? new Date().toISOString()).trim();
  const publicKeyHex = (options["public-key"] ?? BUILTIN_UPDATER_PUBLIC_KEY)
    .trim()
    .toLowerCase();

  requireFile(fullZip, "full portable ZIP");
  requireFile(coreZip, "core portable ZIP");
  requireFile(ocrManifest, "OCR models manifest");
  requireFile(memoryMeta, "memory pack manifest");

  let notes;
  if (typeof options.notes === "string") {
    notes = options.notes.trim();
  } else {
    const changelogPath = resolveFromCwd(
      options.changelog ?? path.join(REPO_ROOT, "CHANGELOG.md"),
    );
    if (fs.existsSync(changelogPath)) {
      notes = extractChangelogSection(fs.readFileSync(changelogPath, "utf8"), version);
    } else {
      notes = "";
    }
  }

  const [fullDigest, coreDigest, ocrDigest, memoryDigest] = await Promise.all([
    fileDigest(fullZip),
    fileDigest(coreZip),
    fileDigest(ocrManifest),
    fileDigest(memoryMeta),
  ]);

  const fullBaseName = path.basename(fullZip);
  const coreBaseName = path.basename(coreZip);
  const downloadBase = (options["base-url"] ?? GITHUB_DOWNLOAD_BASE).trim().replace(/\/+$/, "");
  const fullUrl =
    (options["full-url"] ?? "").trim() ||
    `${downloadBase}/${tag}/${encodeURIComponent(fullBaseName)}`;
  const coreUrl =
    (options["core-url"] ?? "").trim() ||
    `${downloadBase}/${tag}/${encodeURIComponent(coreBaseName)}`;

  const manifest = {
    version,
    publishedAt,
    notes,
    ocrManifestSha256: ocrDigest.sha256,
    memoryManifestSha256: memoryDigest.sha256,
    full: {
      url: fullUrl,
      sha256: fullDigest.sha256,
      bytes: fullDigest.bytes,
    },
    core: {
      url: coreUrl,
      sha256: coreDigest.sha256,
      bytes: coreDigest.bytes,
    },
  };

  fs.mkdirSync(outDir, { recursive: true });
  const manifestName = (options["manifest-name"] ?? "latest.json").trim() || "latest.json";
  const sigName = (options["sig-name"] ?? `${manifestName}.sig`).trim() || `${manifestName}.sig`;
  const manifestPath = path.join(outDir, manifestName);
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  fs.writeFileSync(manifestPath, manifestBytes);

  const signaturePath = path.join(outDir, sigName);
  const privateKeyPem = (env.STELLAJOT_UPDATER_PRIVATE_KEY ?? "").trim();
  if (privateKeyPem) {
    const privateKey = crypto.createPrivateKey(privateKeyPem);
    const signature = crypto.sign(null, manifestBytes, privateKey);
    if (signature.length !== 64) {
      throw new Error(`Unexpected Ed25519 signature length: ${signature.length}`);
    }
    const signatureHex = signature.toString("hex");
    if (!/^[0-9a-f]{128}$/.test(signatureHex)) {
      throw new Error("Ed25519 signature did not encode to 128 lowercase hex characters");
    }
    const publicKey = buildPublicKey(publicKeyHex);
    const verified = crypto.verify(null, manifestBytes, publicKey, signature);
    if (!verified) {
      fs.rmSync(signaturePath, { force: true });
      throw new Error(
        "STELLAJOT_UPDATER_PRIVATE_KEY does not match the built-in updater public key; refusing to publish latest.json.sig",
      );
    }
    fs.writeFileSync(signaturePath, signatureHex, "ascii");
    console.log(
      `[updater-manifest] signed ${manifestPath} -> ${signaturePath} (${signatureHex.length} hex chars verified against ${publicKeyHex === BUILTIN_UPDATER_PUBLIC_KEY ? "built-in" : "provided"} public key)`,
    );
  } else {
    // 不保留上一次运行遗留的签名文件，避免与未签名清单错配。
    fs.rmSync(signaturePath, { force: true });
    console.warn(
      "[updater-manifest] STELLAJOT_UPDATER_PRIVATE_KEY is not set; wrote latest.json without latest.json.sig",
    );
  }
  console.log(
    `[updater-manifest] version=${version} full=${fullDigest.bytes}B core=${coreDigest.bytes}B`,
  );
  return { manifest, manifestPath, signaturePath };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  await generateUpdaterManifest(options, process.env);
}

const executedDirectly =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (executedDirectly) {
  main().catch((error) => {
    console.error(`[updater-manifest] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
