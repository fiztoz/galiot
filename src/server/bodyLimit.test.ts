import { afterAll, describe, expect, test } from 'bun:test';
import { UPLOAD_CAP_MAX } from './api';
import { SERVER_MAX_REQUEST_BODY_BYTES } from './protocol';

const MIB = 1024 * 1024;

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  maxRequestBodySize: SERVER_MAX_REQUEST_BODY_BYTES,
  async fetch(request) {
    let bytes = 0;
    const reader = request.body?.getReader();
    for (;;) {
      const chunk = await reader?.read();
      if (!chunk || chunk.done) break;
      bytes += chunk.value.byteLength;
    }
    return Response.json({ bytes });
  },
});

afterAll(() => {
  void server.stop(true);
});

describe('server request body limit', () => {
  test('an upload link cap never exceeds the server body limit', () => {
    expect(UPLOAD_CAP_MAX).toBeLessThanOrEqual(SERVER_MAX_REQUEST_BODY_BYTES);
  });

  test('a streamed 129 MiB PUT reaches the handler in full', async () => {
    const total = 129 * MIB;
    const chunk = new Uint8Array(MIB);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= total) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
        sent += chunk.byteLength;
      },
    });
    const response = await fetch(`http://127.0.0.1:${server.port}/`, {
      method: 'PUT',
      headers: { 'content-length': String(total) },
      body,
      duplex: 'half',
    } as RequestInit);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ bytes: total });
  }, 60_000);
});
