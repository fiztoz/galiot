import { presignGetUrl, presignPutUrl } from '../../s3/presign.ts';
import { linksOf, signer, targetOf, type CallContext } from '../apiContext.ts';
import { linkTarget, linkUrl } from '../linkRoutes.ts';
import { asString, grantKey, json, numberOr, requireString, UPLOAD_CAP_DEFAULT, UPLOAD_CAP_MAX } from '../requestBody.ts';
import type { SessionView } from '../sessions.ts';

const SHARE_MIN_SECONDS = 60;
const SHARE_MAX_SECONDS = 7 * 24 * 3600;

/** Answer when one session has used its allowance of share and upload links. */
function linkQuota(): Response {
  return json({ ok: false, error: 'This session has created its limit of share and upload links. Open a new session to create more.', reason: 'capacity' }, 503);
}

/** Link lifetime: 1 minute to 7 days, in whole seconds (it is also the presigned expiry). */
function shareSeconds(value: unknown): number {
  return Math.trunc(Math.min(SHARE_MAX_SECONDS, Math.max(SHARE_MIN_SECONDS, numberOr(value, 3600))));
}

/** SigV4 presigned URLs accept 1 second to 7 days, in whole seconds. */
function presignExpiry(value: unknown): number {
  return Math.min(SHARE_MAX_SECONDS, Math.max(1, Math.trunc(numberOr(value, 3600))));
}

export async function handleLinksCall(
  op: string | undefined,
  session: SessionView,
  body: Record<string, unknown>,
  ctx: CallContext,
): Promise<Response | undefined> {
  const { options, sessions, sessionId } = ctx;
  switch (op) {
    case 'share': {
      // The link outlives the session and the vault lock by design, so it
      // holds presigned URLs for this one object, not the session's keys.
      const key = grantKey(body.key);
      const expiresIn = shareSeconds(body.expiresIn);
      if (!sessions.noteLinkCreated(sessionId)) return linkQuota();
      const token = await linksOf(options).create({
        kind: 'read',
        ...linkTarget(session, key),
        get: await linkUrl(session, key, 'GET', expiresIn),
        head: await linkUrl(session, key, 'HEAD', expiresIn),
      }, expiresIn * 1000);
      return json({ ok: true, result: { url: `/api/s3/media/${token}`, expiresIn } }, 200);
    }
    case 'shareWrite': {
      const key = grantKey(body.key);
      const expiresIn = shareSeconds(body.expiresIn);
      const maxBytes = Math.min(UPLOAD_CAP_MAX, Math.max(1, numberOr(body.maxBytes, UPLOAD_CAP_DEFAULT)));
      if (!sessions.noteLinkCreated(sessionId)) return linkQuota();
      const token = await linksOf(options).create({
        kind: 'write',
        ...linkTarget(session, key),
        put: await linkUrl(session, key, 'PUT', expiresIn),
        maxBytes,
      }, expiresIn * 1000);
      return json({ ok: true, result: { url: `/api/s3/upload/${token}`, expiresIn, maxBytes } }, 200);
    }
    case 'presignGet': {
      session.signal?.throwIfAborted();
      const url = await presignGetUrl(
        signer(session),
        targetOf(session),
        grantKey(body.key),
        presignExpiry(body.expiresIn),
      );
      session.signal?.throwIfAborted();
      return json({
        ok: true,
        result: { url },
      }, 200);
    }
    case 'presignPut': {
      session.signal?.throwIfAborted();
      const url = await presignPutUrl(
        signer(session),
        targetOf(session),
        grantKey(body.key),
        body.contentType === undefined ? undefined : requireString(body.contentType, 'contentType', 256),
        presignExpiry(body.expiresIn),
      );
      session.signal?.throwIfAborted();
      return json({
        ok: true,
        result: { url },
      }, 200);
    }
    case 'media': {
      const key = grantKey(body.key);
      // Preview grants are session-bound: they die with the session and can
      // be handed back early by the preview itself (op mediaRevoke).
      const token = sessions.mintMedia(sessionId, key, { versionId: asString(body.versionId, 1024) });
      if (!token) return json({ ok: false, error: 'S3 session expired or unknown.' }, 404);
      return json({ ok: true, result: { url: `/api/s3/media/${token}` } }, 200);
    }
    case 'mediaRevoke': {
      const token = requireString(body.token, 'token', 128);
      return json({ ok: true, result: { revoked: sessions.revokeMediaForSession(sessionId, token) } }, 200);
    }
  }
  return undefined;
}
