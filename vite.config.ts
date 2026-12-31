import path from "node:path";

import { defineConfig, normalizePath } from "vite";
import react from "@vitejs/plugin-react";

import { MEMORY_DIR } from "./server/env.js";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    watch: { ignored: ["**/.data/browser/**"] },
    fs: {
      // Keep private notes out of dev static serving, including a custom memory directory.
      deny: [
        ".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.data/**",
        `${normalizePath(path.join(MEMORY_DIR, "daily"))}/**`,
      ],
    },
    proxy: {
      "/api/browser/stream": { target: "http://127.0.0.1:8787", ws: true, changeOrigin: false },
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
    },
  },
});
