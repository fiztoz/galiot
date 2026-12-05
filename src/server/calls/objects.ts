import { isValidListingToken } from '../../s3/listingToken.ts';
import type { CallContext } from '../apiContext.ts';
import { listTreeObjects } from '../copy.ts';
import { asString, BadRequestError, grantKey, json, JSON_LIMIT, requireString } from '../requestBody.ts';
import type { SessionView } from '../sessions.ts';

export async function handleObjectsCall(
  op: string | undefined,
  session: SessionView,
  body: Record<string, unknown>,
  ctx: CallContext,
): Promise<Response | undefined> {
  const { s3, verify } = ctx;
  switch (op) {
    case 'list': {
      if (body.continuationToken !== undefined && !isValidListingToken(body.continuationToken)) {
        throw new BadRequestError('Invalid listing continuation token.');
      }
      if (body.maxKeys !== undefined &&
          (typeof body.maxKeys !== 'number' || !Number.isInteger(body.maxKeys) || body.maxKeys < 1 || body.maxKeys > 1000)) {
        throw new BadRequestError('maxKeys must be an integer from 1 to 1000.');
      }
      const result = await s3.listObjects(asString(body.prefix, 1024), {
        delimiter: asString(body.delimiter, 8),
        maxKeys: body.maxKeys,
        continuationToken: body.continuationToken as string | undefined,
      });
      if (!s3.supportsCondition('put')) void verify();
      return json({ ok: true, result }, 200);
    }
    case 'delete': {
      const keys = body.keys;
      if (!Array.isArray(keys) || !keys.every((key): key is string =>
        typeof key === 'string' && key.length > 0 && new TextEncoder().encode(key).length <= 1024)) {
        throw new BadRequestError('Every delete entry must be a valid object key.');
      }
      const result = await s3.deleteObjects(keys);
      session.signal?.throwIfAborted();
      return json({ ok: true, result }, 200);
    }
    case 'putText': {
      // The app's editor saves through PUT /sessions/:id/object. This op
      // serves tooling (scripts/server-minio-test.ts) and is bounded by the
      // control-request JSON limit.
      const key = grantKey(body.key);
      const text = asString(body.body, JSON_LIMIT);
      if (text === undefined || new TextEncoder().encode(text).byteLength > JSON_LIMIT) {
        throw new BadRequestError('Text must fit in a 1 MB control request; larger saves use the streamed object PUT.');
      }
      return json({ ok: true, result: await s3.putObject(key, text, asString(body.contentType, 256)) }, 200);
    }
    case 'head':
      return json({ ok: true, result: await s3.headObject(grantKey(body.key)) }, 200);
    case 'listTree':
      return json({
        ok: true,
        result: { objects: await listTreeObjects(s3, asString(body.prefix, 1024) ?? '') },
      }, 200);
    case 'search': {
      const needle = requireString(body.query, 'query', 256);
      return json({
        ok: true,
        result: await s3.searchKeys(needle, { prefix: asString(body.prefix, 1024) }),
      }, 200);
    }
    case 'createFolder': {
      const key = grantKey(body.key);
      if (!key.endsWith('/')) throw new BadRequestError('A folder key must end with /.');
      await s3.putObject(key, '');
      return json({ ok: true, result: { created: true } }, 200);
    }
  }
  return undefined;
}
