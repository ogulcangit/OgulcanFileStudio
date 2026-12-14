import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = process.env.OFS_API ?? "http://127.0.0.1:9540";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 9541,
    strictPort: true,
    proxy: {
      "/api": { target: api, changeOrigin: false, ws: false },
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 9541,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 900,
  },
});
