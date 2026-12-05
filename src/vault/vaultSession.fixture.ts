// Deterministic transport for vault worker lifecycle tests. All responses stay in this worker.
import '../workers/vault.worker';

let resumeOpen: ((response: Response) => void) | undefined;
/** `{ fixture: 'auto-open' }` opts in: every session POST resolves at once with a unique id. */
let autoOpen = false;
let opened = 0;
/** Session ids the fixture server has "forgotten", so calls against them answer session expired. */
const expired = new Set<string>();
globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
  if (init?.method === 'DELETE') {
    postMessage({ fixture: 'closed', id: String(_input).split('/').at(-1) });
    return Response.json({ ok: true });
  }
  if (_input === '/api/s3/sessions') {
    if (autoOpen) {
      const id = `fixture-session-${++opened}`;
      postMessage({ fixture: 'opened', id });
      return Response.json({ ok: true, result: { sessionId: id } });
    }
    postMessage({ fixture: 'opening' });
    return new Promise<Response>(resolve => { resumeOpen = resolve; });
  }
  const call = autoOpen ? /^\/api\/s3\/sessions\/([^/]+)\/call$/.exec(String(_input)) : null;
  if (call) {
    if (expired.has(call[1]!)) return Response.json({ ok: false, error: 'S3 session expired or unknown.' }, { status: 404 });
    return Response.json({ ok: true, result: { objects: [], prefixes: [] } });
  }
  throw new Error('Unexpected request after lock');
}) as typeof fetch;

addEventListener('message', (event: MessageEvent) => {
  if (event.data?.fixture === 'resume') {
    resumeOpen?.(Response.json({ ok: true, result: { sessionId: 'fixture-session' } }));
  } else if (event.data?.fixture === 'capacity') {
    resumeOpen?.(Response.json({ ok: false, reason: 'capacity', error: 'Fixture server busy' }, { status: 503 }));
  } else if (event.data?.fixture === 'auto-open') {
    autoOpen = true;
  } else if (event.data?.fixture === 'expire' && typeof event.data.id === 'string') {
    expired.add(event.data.id);
  }
});
