import { fileURLToPath } from "node:url";
import { build } from "vite";

await build({
  configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
  root: fileURLToPath(new URL("..", import.meta.url)),
  build: {
    outDir: "scripts/.build/browser", emptyOutDir: true,
    lib: { entry: fileURLToPath(new URL("./browser-entry.ts", import.meta.url)), formats: ["es"], fileName: "chain" },
  },
});
