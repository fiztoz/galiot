import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { s3ProxyPlugin } from "./src/server/vite.ts";

import { buildMarkerPlugin } from "./scripts/buildMarker.ts";

// `pglite-legacy` is PGlite 0.5.17 (PostgreSQL 18), kept only to read a
// database written before the PGlite 0.6 upgrade. It is reached through a
// dynamic import alone, so it stays in its own chunk and never loads with the
// main or worker entry.
function legacyChunk(id: string): string | undefined {
  return id.includes("/node_modules/pglite-legacy/") ? "pglite-legacy" : undefined;
}

function manualChunks(id: string): string | undefined {
  if (id.includes("@electric-sql/pglite")) return "pglite";
  return legacyChunk(id);
}

export default defineConfig({
  plugins: [react(), tailwindcss(), s3ProxyPlugin(), buildMarkerPlugin()],
  resolve: {
    alias: {
      "@": import.meta.dirname + "/src",
    },
  },
  base: "/",
  build: {
    target: "es2022",
    outDir: "dist",
    // Off by default: maps are ~5 MB of readable source and the self-hosted
    // server serves everything in dist/. Opt in locally with:
    // GALIOT_SOURCEMAPS=1 bun run build
    sourcemap: process.env.GALIOT_SOURCEMAPS === "1",
    rollupOptions: {
      output: {
        manualChunks,
      },
    },
  },
  worker: {
    format: "es",
    rollupOptions: {
      output: {
        // Only the legacy reader is split here; the current engine stays in
        // the worker entry as before.
        manualChunks: legacyChunk,
      },
    },
  },
  optimizeDeps: {
    exclude: ["@electric-sql/pglite", "pglite-legacy"],
  },
});
