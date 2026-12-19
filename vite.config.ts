import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

// Tauri 2 移动端前端配置：产物进 out/renderer，由 src-tauri 嵌入安装包。
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    // M4 审计②：版本号/构建日期构建注入，禁手写常量漂移
    __BUILD_DATE__: JSON.stringify(new Date().toISOString().slice(0, 10)),
  },
  server: {
    port: 5173,
    strictPort: true,
    host: "127.0.0.1",
  },
  build: {
    outDir: "out/renderer",
    emptyOutDir: true,
    target: "es2020",
    sourcemap: false,
    minify: "esbuild",
  },
});