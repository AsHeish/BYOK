import { resolve } from "node:path";
import { defineConfig } from "vite";

// Browsers load content scripts as plain scripts, which cannot import shared chunks,
// so this one is built on its own into a single file.
export default defineConfig({
  publicDir: false,
  build: {
    outDir: "dist",
    emptyOutDir: false,
    sourcemap: true,
    rollupOptions: {
      input: resolve(__dirname, "src/content/index.ts"),
      output: {
        format: "iife",
        entryFileNames: "content.js"
      }
    }
  }
});
