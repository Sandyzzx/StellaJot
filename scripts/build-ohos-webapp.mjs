#!/usr/bin/env node
/**
 * 构建鸿蒙 ArkWeb 离线前端包：
 * 设置 STELLAJOT_BUILD_TARGET=ohos 后调用 Vite，将带相对路径（base: "./"）的
 * 生产产物直接输出到 `ohos-app/entry/src/main/resources/rawfile/webapp/`，
 * 供 ArkTS `WebSchemeHandler` 在 0 网络环境下离线加载。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const outDir = resolve(repoRoot, "ohos-app/entry/src/main/resources/rawfile/webapp");

const viteEntry = resolve(repoRoot, "node_modules", "vite", "bin", "vite.js");

const result = spawnSync(process.execPath, [viteEntry, "build"], {
  cwd: repoRoot,
  env: { ...process.env, STELLAJOT_BUILD_TARGET: "ohos" },
  stdio: "inherit",
});

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

const indexHtml = resolve(outDir, "index.html");
if (!existsSync(indexHtml)) {
  console.error(`[build-ohos-webapp] 缺少构建产物：${indexHtml}`);
  process.exit(1);
}

let totalBytes = 0;
let fileCount = 0;
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = resolve(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full);
    else {
      fileCount += 1;
      totalBytes += st.size;
    }
  }
}
walk(outDir);
console.log(
  `[build-ohos-webapp] OK: ${fileCount} files (${(totalBytes / 1024).toFixed(1)} KiB) -> ${outDir}`,
);
