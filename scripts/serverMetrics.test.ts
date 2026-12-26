/** Starts the real server process: the metrics port is wired in scripts/server.ts. */
import { afterEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';

const running: ReturnType<typeof start>[] = [];

function start(env: Record<string, string>) {
  return Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', GALIOT_HOST: '127.0.0.1', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

/** A port that was free a moment ago. */
function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const port = probe.port!;
  void probe.stop(true);
  return port;
}

/** Starts the server and returns its startup text once it listens. */
async function listen(env: Record<string, string>) {
  const child = start(env);
  running.push(child);
  const reader = child.stdout.getReader();
  let log = '';
  while (!log.includes('Credentials stay in memory')) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`The server stopped: ${log}${await new Response(child.stderr).text()}`);
    log += new TextDecoder().decode(value);
  }
  return { child, log };
}

afterEach(async () => {
  for (const child of running.splice(0)) {
    child.kill('SIGKILL');
    await child.exited;
  }
});

const TOKEN = 'gate-fixture-0123456789abcdef';

describe('metrics port', () => {
  test('is off by default', async () => {
    const { log } = await listen({ GALIOT_PORT: String(freePort()) });
    expect(log).toMatch(/Metrics: +off\n/);
  });

  for (const [mode, env] of [
    ['without a gate', {}],
    ['with a gate', { GALIOT_GATE: TOKEN }],
    ['in open mode', { GALIOT_GATE_OPEN: '1' }],
  ] as [string, Record<string, string>][]) {
    test(`serves the totals on its own port only, ${mode}`, async () => {
      const [port, metricsPort] = [freePort(), freePort()];
      const { child, log } = await listen({ GALIOT_PORT: String(port), GALIOT_METRICS_PORT: String(metricsPort), ...env });
      expect(log).toContain(`http://127.0.0.1:${metricsPort}/metrics`);

      const metrics = await fetch(`http://127.0.0.1:${metricsPort}/metrics`);
      expect(metrics.status).toBe(200);
      expect(await metrics.text()).toContain('galiot_active_sessions 0');
      expect((await fetch(`http://127.0.0.1:${metricsPort}/api/health`)).status).toBe(404);

      for (const headers of [{}, { 'x-galiot-access-token': TOKEN }] as Record<string, string>[]) {
        const app = await fetch(`http://127.0.0.1:${port}/metrics`, { headers });
        expect(app.status).toBe(404);
        expect(await app.text()).not.toContain('galiot_');
      }

      child.kill('SIGTERM');
      expect(await child.exited).toBe(0);
    }, 15_000);
  }

  test('a bad value, or the app\'s own port, stops startup', async () => {
    const port = String(freePort());
    for (const value of ['nine', '70000', port]) {
      const child = start({ GALIOT_PORT: port, GALIOT_METRICS_PORT: value });
      running.push(child);
      expect(await child.exited).not.toBe(0);
      expect(await new Response(child.stderr).text()).toContain('GALIOT_METRICS_PORT must');
    }
  }, 15_000);

  test('a metrics port that is taken stops startup', async () => {
    const taken = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
    try {
      const child = start({ GALIOT_PORT: String(freePort()), GALIOT_METRICS_PORT: String(taken.port) });
      running.push(child);
      expect(await child.exited).not.toBe(0);
    } finally {
      await taken.stop(true);
    }
  }, 15_000);
});
