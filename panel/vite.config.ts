import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The panel is served by the app server under /panel (src/server.ts); the API is /panel/api/*.
export default defineConfig({
  base: "/panel/",
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "./src") } },
  server: { proxy: { "/panel/api": "http://localhost:8000" } },
});
