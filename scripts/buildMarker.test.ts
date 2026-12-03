import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { buildMarkerPlugin } from './buildMarker';

test('built marker agrees with HTML and tracks bundled and copied assets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'galiot-marker-'));
  try {
    const put = (name: string, data: string) => writeFileSync(join(root, name), data);
    mkdirSync(join(root, 'public'));
    put('index.html', '<html><head></head><body><script type="module" src="/app.js"></script></body></html>');
    put('app.js', 'console.log(1)');
    put('public/sw.js', '// A');
    async function stamp() {
      await build({ root, configFile: false, logLevel: 'silent', plugins: [buildMarkerPlugin()] });
      const id = JSON.parse(readFileSync(join(root, 'dist/app-version.json'), 'utf8')).build;
      expect(id).toMatch(/^[0-9a-f]{64}$/);
      expect(readFileSync(join(root, 'dist/index.html'), 'utf8')).toContain(`<meta name="galiot-build" content="${id}">`);
      return id;
    }
    const first = await stamp();
    expect(await stamp()).toBe(first);
    put('public/sw.js', '// B');
    const second = await stamp();
    expect(second).not.toBe(first);
    put('app.js', 'console.log(2)');
    expect(await stamp()).not.toBe(second);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
