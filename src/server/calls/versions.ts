import { isStrongETag } from '../../s3/clientHeaders.ts';
import type { CallContext } from '../apiContext.ts';
import { COPY_SINGLE_LIMIT, multipartCopy } from '../copy.ts';
import { BadRequestError, grantKey, json, numberOr, requireString } from '../requestBody.ts';
import type { SessionView } from '../sessions.ts';

export async function handleVersionsCall(
  op: string | undefined,
  _session: SessionView,
  body: Record<string, unknown>,
  ctx: CallContext,
): Promise<Response | undefined> {
  const { s3, cleanup } = ctx;
  switch (op) {
    case 'listVersions':
      return json({ ok: true, result: await s3.listVersions(grantKey(body.key)) }, 200);
    case 'deleteVersion':
      await s3.deleteVersion(grantKey(body.key), requireString(body.versionId, 'versionId', 1024));
      return json({ ok: true, result: { deleted: true } }, 200);
    case 'restoreVersion': {
      // Restoring is a server-side copy of the old version onto the same key:
      // it becomes the new latest version, and nothing is overwritten lossily.
      const key = grantKey(body.key);
      const versionId = requireString(body.versionId, 'versionId', 1024);
      const meta = await s3.headObject(key, versionId);
      if (!Number.isSafeInteger(meta.contentLength) || meta.contentLength < 0 || meta.contentLength > 10000 * COPY_SINGLE_LIMIT) {
        throw new BadRequestError('Invalid object size for S3 copy.');
      }
      if (meta.contentLength > COPY_SINGLE_LIMIT) {
        // CopyObject stops at 5 GiB. Restore overwrites the current version
        // by design, so the multipart copy carries no If-None-Match.
        // Same pinning rule as copyOne: an immutable version, or a strong
        // ETag with verified copy-source preconditions.
        const eTag = isStrongETag(meta.eTag) ? meta.eTag : undefined;
        const immutableVersion = versionId !== 'null';
        if (!eTag && !immutableVersion) {
          throw new BadRequestError(`Cannot safely restore ${key}: the provider did not return a strong ETag.`);
        }
        if (!immutableVersion && !s3.supportsCondition('copy')) {
          throw new BadRequestError('A multipart copy requires a pinned version or verified copy-source preconditions.');
        }
        await multipartCopy(s3, cleanup, { key, versionId, eTag }, key, meta);
      } else {
        await s3.copyObject(key, key, versionId);
      }
      return json({ ok: true, result: { restored: true } }, 200);
    }
    case 'restore':
      await s3.restoreObject(grantKey(body.key), Math.max(1, Math.trunc(numberOr(body.days, 1))));
      return json({ ok: true, result: { requested: true } }, 200);
  }
  return undefined;
}
