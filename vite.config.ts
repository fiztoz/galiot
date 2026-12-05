import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { s3ProxyPlugin } from "./src/server/vite.ts";

import { buildMarkerPlugin } from "./scripts/buildMarker.ts";

// `pglite-legacy` is PGlite 0.5.17 (PostgreSQL 18), kept only to read a
// database written before the PGlite 0.6 upgrade. Only the PGlite worker
// loads it, and only through a dynamic import, so the worker build already
// gives it chunks of its own. They are named here so a build can be checked
// for the legacy engine leaking into an entry. A manualChunks group is not
// used: it pulled the shared Node-builtin shims into the legacy chunk, which
// made the current engine import it.
const LEGACY_MODULE = "/node_modules/pglite-legacy/";

function workerChunkFileNames(chunk: { moduleIds: string[] }): string {
  const legacy = chunk.moduleIds.length > 0 && chunk.moduleIds.every((id) => id.includes(LEGACY_MODULE));
  return legacy ? "assets/pglite-legacy-[name]-[hash].js" : "assets/[name]-[hash].js";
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
        manualChunks(id: string) {
          if (id.includes("@electric-sql/pglite")) {
            return "pglite";
          }
          return undefined;
        },
      },
    },
  },
  worker: {
    format: "es",
    rollupOptions: {
      output: {
        chunkFileNames: workerChunkFileNames,
      },
    },
  },
  optimizeDeps: {
    exclude: ["@electric-sql/pglite", "pglite-legacy"],
  },
});
