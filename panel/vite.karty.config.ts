import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// The MCP Apps card list (`ui://przetargi/karty`, src/web.ts cardsApp): one self-contained HTML file, every script
// and style inlined, as the ext-apps examples build their views (a host's sandbox loads nothing else).
export default defineConfig({
  root: "karty",
  plugins: [viteSingleFile()],
  build: { outDir: "dist", emptyOutDir: true },
});
