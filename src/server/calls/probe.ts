import { probe, type CallContext } from '../apiContext.ts';
import { json } from '../requestBody.ts';
import type { SessionView } from '../sessions.ts';

export async function handleProbeCall(
  op: string | undefined,
  session: SessionView,
  _body: Record<string, unknown>,
  ctx: CallContext,
): Promise<Response | undefined> {
  const { s3, verify, options, requestSignal } = ctx;
  switch (op) {
    case 'editorWriteSupport': {
      const check = s3.supportsCondition('put') ? { verified: true } : await verify();
      session.signal?.throwIfAborted();
      return json({ ok: true, result: { conditionalPut: check?.verified === true, issue: check?.issue } }, 200);
    }
    case 'probe':
      return json({ ok: true, result: await probe(session.endpoint, session.bucket, session.pathStyle, options, requestSignal) }, 200);
  }
  return undefined;
}
