import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // The dashboard build lands in apps/api/public and is served by the same Worker.
  // turbo.json makes @ftd/api#build (and dev) depend on @ftd/web#build, so the Worker
  // is never packaged without a fresh dashboard. `public/` holds nothing but this
  // build output, so it is emptied first - otherwise stale hashed bundles pile up.
  build: {
    outDir: "../api/public",
    emptyOutDir: true,
  },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:8787",
    },
  },
});
