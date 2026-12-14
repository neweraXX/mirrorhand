import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
export default defineConfig({
  plugins: [react()],
  base: "./",
  resolve: { alias: { "@engine": resolve(__dirname, "../engine") } },
  server: { fs: { allow: [resolve(__dirname, "..")] } },
});
