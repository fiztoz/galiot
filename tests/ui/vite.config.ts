import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { relayObjectResponse } from '../../src/server/objectResponse';
import tailwindcss from '@tailwindcss/vite';

// Separate entry points and config: no S3 proxy, production routes, or dev credentials.
export default defineConfig({
  envDir: false,
  plugins: [react(), tailwindcss(), {
    name: 'fixture-root-dispatch',
    enforce: 'pre',
    resolveId(source, importer) {
      // Exercise main.tsx's real Markdown-vs-app choice, without initializing the real vault.
      if (source === './App' && importer?.endsWith('/src/main.tsx')) {
        return this.resolve('/tests/ui/folderApp.tsx', importer, { skipSelf: true });
      }
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?')[0];
        if (path === '/') req.url = '/tests/ui/folderApp.html';
        if (path === '/api/s3/media/' + 'a'.repeat(32)) {
          res.writeHead(200, { 'content-type': 'text/markdown' }).end('# Synthetic shared document');
          return;
        }
        if (path?.startsWith('/api/') || path === '/sw.js') { res.writeHead(404).end(); return; }
        next();
      });
    },
  }, {
    name: 'fixture-image-relay',
    configurePreviewServer(server) {
      // Exactly three static bodies, never an upstream network connection. Use
      // the real response policy with the Fetch Metadata header from the browser.
      const jpeg = readFileSync('tests/ui/files/sample.jpg');
      const bodies = new Map<string, BodyInit>([
        ['sample-photo.jpg', jpeg], ['sample-slow.jpg', jpeg], ['sample-broken.jpg', 'not an image'],
        ['sample-logo.svg', readFileSync('public/favicon.svg', 'utf8')],
      ]);
      server.middlewares.use('/fixture-images', async (req, res) => {
        const key = (req.url ?? '').slice(1);
        const bytes = bodies.get(key);
        if (!bytes || req.method !== 'GET') { res.writeHead(404).end(); return; }
        const response = relayObjectResponse(new Response(bytes, { headers: {
          'content-type': 'application/octet-stream', 'content-disposition': 'attachment',
        } }), 'GET', key, String(req.headers['sec-fetch-dest'] ?? ''));
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      });
    },
  }],
  worker: { format: 'es' },
  build: { target: 'es2022', rollupOptions: { input: [
    'tests/ui/index.html', 'tests/ui/checks.html', 'tests/ui/coordination.html', 'tests/ui/coordination-context.html',
    'tests/ui/folderApp.html', 'tests/ui/folderChecks.html', 'tests/ui/listingBench.html', 'tests/ui/listingBenchPeer.html',
  ] } },
  preview: { host: '127.0.0.1', port: 5187, strictPort: true },
});
