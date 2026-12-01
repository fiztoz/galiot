import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';

const hook = resolve(import.meta.dir, '../../deploy/helm/galiot/files/test-connection.js');

async function runHook(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address() as AddressInfo;
    const proc = Bun.spawn([process.execPath, hook], {
      env: { GALIOT_TEST_URL: `http://127.0.0.1:${port}`, EXPECT_TOKEN_REQUIRED: '0' },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    return { code: await proc.exited, stderr: await new Response(proc.stderr).text() };
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

test('the Helm hook recovers when its first health connection is reset', async () => {
  let requests = 0;
  const result = await runHook((request, response) => {
    if (++requests === 1) {
      request.socket.destroy();
      return;
    }
    response.end(JSON.stringify({ ok: true, tokenRequired: false }));
  });
  expect(requests).toBe(2);
  expect(result.stderr).toContain('Retrying.');
  expect(result.code).toBe(0);
});

test('an unexpected gate configuration fails on the first health response', async () => {
  let requests = 0;
  const result = await runHook((_request, response) => {
    requests++;
    response.end(JSON.stringify({ ok: true, tokenRequired: true }));
  });
  expect(requests).toBe(1);
  expect(result.stderr).toContain('unexpected health report');
  expect(result.code).toBe(1);
});
