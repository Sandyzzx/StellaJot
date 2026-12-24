import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "generate-updater-manifest.mjs");
const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stellajot-updater-manifest-"));
  tempDirs.push(root);
  const version = "9.9.9";
  const portable = path.join(root, "portable");
  const packaged = path.join(portable, `StellaJot-v${version}-Windows-x64`);
  const outDir = path.join(portable, "out");
  const fullZip = path.join(portable, `StellaJot-v${version}-Windows-x64.zip`);
  const coreZip = path.join(portable, `stellajot-core-v${version}-Windows-x64.zip`);
  const ocrManifest = path.join(packaged, "ocr", "models", "manifest.json");
  const memoryMeta = path.join(
    packaged,
    "memory-pack",
    "bge-small-zh-v1.5",
    "pack_meta.json",
  );
  fs.mkdirSync(path.dirname(ocrManifest), { recursive: true });
  fs.mkdirSync(path.dirname(memoryMeta), { recursive: true });
  fs.mkdirSync(portable, { recursive: true });
  fs.writeFileSync(fullZip, Buffer.from("synthetic full portable zip payload"));
  fs.writeFileSync(coreZip, Buffer.from("synthetic core zip"));
  fs.writeFileSync(ocrManifest, Buffer.from('{"files":["synthetic-ocr"]}'));
  fs.writeFileSync(memoryMeta, Buffer.from('{"modelId":"bge-small-zh-v1.5-int8"}'));
  return {
    root,
    version,
    portable,
    packaged,
    outDir,
    fullZip,
    coreZip,
    ocrManifest,
    memoryMeta,
  };
}

function runScript(args, env = {}) {
  return execFileSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, STELLAJOT_UPDATER_PRIVATE_KEY: "", ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("generate-updater-manifest.mjs", () => {
  it("生成 latest.json 字段并用临时 Ed25519 密钥签出可回验的 128 位小写签名", () => {
    const fixture = makeFixture();
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const privatePem = privateKey.export({ format: "pem", type: "pkcs8" });
    const publicHex = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString(
      "hex",
    );
    runScript(
      [
        "--version",
        fixture.version,
        "--tag",
        `v${fixture.version}`,
        "--notes",
        "合成更新说明：新增离线更新",
        "--published-at",
        "2026-12-24T08:00:00.000Z",
        "--packaged-dir",
        fixture.packaged,
        "--full-zip",
        fixture.fullZip,
        "--core-zip",
        fixture.coreZip,
        "--out-dir",
        fixture.outDir,
        "--public-key",
        publicHex,
      ],
      { STELLAJOT_UPDATER_PRIVATE_KEY: privatePem },
    );

    const manifestPath = path.join(fixture.outDir, "latest.json");
    const sigPath = path.join(fixture.outDir, "latest.json.sig");
    const manifestBytes = fs.readFileSync(manifestPath);
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    const fullBytes = fs.readFileSync(fixture.fullZip);
    const coreBytes = fs.readFileSync(fixture.coreZip);

    expect(manifest).toEqual({
      version: "9.9.9",
      publishedAt: "2026-12-24T08:00:00.000Z",
      notes: "合成更新说明：新增离线更新",
      ocrManifestSha256: sha256(fs.readFileSync(fixture.ocrManifest)),
      memoryManifestSha256: sha256(fs.readFileSync(fixture.memoryMeta)),
      full: {
        url: "https://github.com/Sandyzzx/StellaJot/releases/download/v9.9.9/StellaJot-v9.9.9-Windows-x64.zip",
        sha256: sha256(fullBytes),
        bytes: fullBytes.length,
      },
      core: {
        url: "https://github.com/Sandyzzx/StellaJot/releases/download/v9.9.9/stellajot-core-v9.9.9-Windows-x64.zip",
        sha256: sha256(coreBytes),
        bytes: coreBytes.length,
      },
    });

    const sigText = fs.readFileSync(sigPath, "ascii");
    expect(sigText).toMatch(/^[0-9a-f]{128}$/);
    const signature = Buffer.from(sigText, "hex");
    expect(signature).toHaveLength(64);
    expect(crypto.verify(null, manifestBytes, publicKey, signature)).toBe(true);
    expect(crypto.verify(null, Buffer.concat([manifestBytes, Buffer.from(" ")]), publicKey, signature)).toBe(
      false,
    );
  });

  it("密钥与公钥不匹配时拒绝写出签名文件", () => {
    const fixture = makeFixture();
    const { privateKey } = crypto.generateKeyPairSync("ed25519");
    const privatePem = privateKey.export({ format: "pem", type: "pkcs8" });
    expect(() =>
      runScript(
        [
          "--version",
          fixture.version,
          "--notes",
          "密钥错配测试",
          "--packaged-dir",
          fixture.packaged,
          "--full-zip",
          fixture.fullZip,
          "--core-zip",
          fixture.coreZip,
          "--out-dir",
          fixture.outDir,
        ],
        { STELLAJOT_UPDATER_PRIVATE_KEY: privatePem },
      ),
    ).toThrow();
    expect(fs.existsSync(path.join(fixture.outDir, "latest.json"))).toBe(true);
    expect(fs.existsSync(path.join(fixture.outDir, "latest.json.sig"))).toBe(false);
  });

  it("未提供私钥时仅生成清单并清理旧签名；可从 CHANGELOG 提取对应版本说明", () => {
    const fixture = makeFixture();
    const changelog = path.join(fixture.root, "CHANGELOG.md");
    fs.writeFileSync(
      changelog,
      [
        "# Changelog",
        "",
        "## [9.9.9] - 2026-12-24",
        "",
        "### 更新",
        "- 合成变更说明第一条",
        "- 合成变更说明第二条",
        "",
        "## [9.9.8] - 2026-12-23",
        "- 旧版本说明",
      ].join("\n"),
    );
    fs.mkdirSync(fixture.outDir, { recursive: true });
    fs.writeFileSync(path.join(fixture.outDir, "latest.json.sig"), "stale", "ascii");
    runScript([
      "--version",
      fixture.version,
      "--changelog",
      changelog,
      "--packaged-dir",
      fixture.packaged,
      "--full-zip",
      fixture.fullZip,
      "--core-zip",
      fixture.coreZip,
      "--out-dir",
      fixture.outDir,
    ]);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(fixture.outDir, "latest.json"), "utf8"),
    );
    expect(manifest.notes).toContain("合成变更说明第一条");
    expect(manifest.notes).toContain("合成变更说明第二条");
    expect(manifest.notes).not.toContain("旧版本说明");
    expect(fs.existsSync(path.join(fixture.outDir, "latest.json.sig"))).toBe(false);
  });
});
