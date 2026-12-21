import { configDefaults, defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    exclude: [...configDefaults.exclude, "tmp/**"],
    environment: "jsdom",
    setupFiles: ["./src/__tests__/setup.ts"],
    css: false,
    clearMocks: true,
    restoreMocks: true,
    testTimeout: 15000,
  },
});
