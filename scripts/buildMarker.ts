import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';

const marker = 'app-version.json';

/** Runs after assets (including public/) have reached disk, never in Vite dev. */
export function buildMarkerPlugin(): Plugin {
  return {
    name: 'galiot-build-marker',
    apply: 'build',
    enforce: 'post',
    writeBundle({ dir }) {
      if (!dir) throw new Error('Expected a browser output directory');
      const root = dir;
      const hash = createHash('sha256');
      function visit(prefix: string) {
        for (const name of readdirSync(join(root, prefix)).sort()) {
          const path = prefix + name;
          if (path === marker) continue;
          const file = join(root, path);
          const stat = lstatSync(file);
          if (stat.isDirectory()) visit(path + '/');
          else if (stat.isFile()) {
            // NUL terminates the path; each content digest has fixed length.
            hash.update(path).update('\0').update(createHash('sha256').update(readFileSync(file)).digest());
          } else throw new Error(`Unexpected non-file in browser build: ${path}`);
        }
      }
      visit('');
      const build = hash.digest('hex');
      const index = join(dir, 'index.html');
      const html = readFileSync(index, 'utf8');
      if (!html.includes('</head>') || html.includes('name="galiot-build"')) {
        throw new Error('Expected an unstamped browser shell');
      }
      // Stamp only the unhashed shell, avoiding circular asset fingerprints.
      writeFileSync(index, html.replace('</head>', `<meta name="galiot-build" content="${build}">\n  </head>`));
      writeFileSync(join(dir, marker), JSON.stringify({ build }) + '\n');
    },
  };
}
