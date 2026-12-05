import type { CallContext } from '../apiContext.ts';
import { copyTree } from '../copy.ts';
import { grantKey, json } from '../requestBody.ts';
import type { SessionView } from '../sessions.ts';

export async function handleCopyCall(
  op: string | undefined,
  session: SessionView,
  body: Record<string, unknown>,
  ctx: CallContext,
): Promise<Response | undefined> {
  const { s3, cleanup } = ctx;
  switch (op) {
    case 'copy': {
      const result = await copyTree(
        s3,
        cleanup,
        grantKey(body.sourceKey, 'sourceKey'),
        grantKey(body.destKey, 'destKey'),
      );
      return json({ ok: true, result: { copied: result.length } }, 200);
    }
    case 'rename': {
      const sourceKey = grantKey(body.sourceKey, 'sourceKey');
      const destKey = grantKey(body.destKey, 'destKey');
      const copied = await copyTree(s3, cleanup, sourceKey, destKey, true);
      session.signal?.throwIfAborted();
      return json({ ok: false, error: `Copied ${copied.length} objects. All sources were retained. ` +
        'Automatic deletion is unsafe because no immutable precondition identifies the exact source revision. ' +
        'Review each source before removing it explicitly.' }, 200);
    }
  }
  return undefined;
}
