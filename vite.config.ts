import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri 开发时固定端口，避免 CLI 与 Vite 端口漂移。
const host = process.env.TAURI_DEV_HOST;
const buildTarget = process.env.STELLAJOT_BUILD_TARGET;
const isOhosWebApp = buildTarget === "ohos";

export default defineConfig({
  base: isOhosWebApp ? "./" : "/",
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**", "**/ocr-worker/**", "**/ohos-app/**", "**/crates/**"],
    },
  },
  envPrefix: ["VITE_", "TAURI_ENV_*", "STELLAJOT_*"],
  build: {
    target: "es2022",
    minify: !process.env.TAURI_ENV_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    outDir: isOhosWebApp ? "ohos-app/entry/src/main/resources/rawfile/webapp" : "dist",
    emptyOutDir: true,
  },
});
