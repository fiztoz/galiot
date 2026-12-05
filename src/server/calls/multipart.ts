import { readBoundedText } from '../../lib/boundedBody.ts';
import type { PartInfo } from '../../s3/client.ts';
import { xmlBlocks, xmlFirst } from '../../s3/xml.ts';
import type { CallContext } from '../apiContext.ts';
import { asRecord, BadRequestError, grantKey, json, requireString, asString } from '../requestBody.ts';
import type { SessionView } from '../sessions.ts';

export async function handleMultipartCall(
  op: string | undefined,
  _session: SessionView,
  body: Record<string, unknown>,
  ctx: CallContext,
): Promise<Response | undefined> {
  const { s3 } = ctx;
  switch (op) {
    case 'createMultipart':
      return json({
        ok: true,
        result: { uploadId: await s3.createMultipartUpload(grantKey(body.key), asString(body.contentType, 256)) },
      }, 200);
    case 'completeMultipart': {
      // A dropped entry would complete a silently truncated object, so any
      // malformed part rejects the whole request.
      if (!Array.isArray(body.parts) || body.parts.length === 0 || body.parts.length > 10_000) {
        throw new BadRequestError('Multipart completion needs 1–10000 parts.');
      }
      const parts = body.parts.map((part): PartInfo => {
        const row = asRecord(part);
        const partNumber = row.PartNumber ?? row.partNumber;
        const eTag = row.ETag ?? row.eTag;
        if (!Number.isInteger(partNumber) || (partNumber as number) < 1 || (partNumber as number) > 10_000 ||
            typeof eTag !== 'string' || !eTag || eTag.length > 1024) {
          throw new BadRequestError('Every multipart part needs a part number and an ETag.');
        }
        return { PartNumber: partNumber as number, ETag: eTag };
      });
      await s3.completeMultipartUpload(grantKey(body.key), requireString(body.uploadId, 'uploadId'), parts);
      return json({ ok: true, result: { completed: true } }, 200);
    }
    case 'abortMultipart':
      await s3.abortMultipartUpload(grantKey(body.key), requireString(body.uploadId, 'uploadId'));
      return json({ ok: true, result: { aborted: true } }, 200);
    case 'listParts': {
      const key = grantKey(body.key);
      const uploadId = requireString(body.uploadId, 'uploadId');
      // ListParts returns at most 1000 parts per page; an upload may have 10000.
      const parts: { partNumber: number; eTag: string; size: number }[] = [];
      let marker: string | undefined;
      for (let page = 0; page < 10; page++) {
        const res = await s3.send(s3.objectUrl(key, marker ? { uploadId, 'part-number-marker': marker } : { uploadId }));
        if (!res.ok) {
          const text = await readBoundedText(res, 64 * 1024);
          return json({ ok: false, error: text || res.statusText, status: res.status, code: xmlFirst(text, 'Code') ?? `HTTP ${res.status}` }, 200);
        }
        const text = await readBoundedText(res, 8 * 1024 * 1024);
        for (const block of xmlBlocks(text, 'Part')) {
          parts.push({
            partNumber: parseInt(xmlFirst(block, 'PartNumber') ?? '0', 10),
            eTag: xmlFirst(block, 'ETag') ?? '',
            size: parseInt(xmlFirst(block, 'Size') ?? '0', 10),
          });
        }
        const next = xmlFirst(text, 'NextPartNumberMarker') ?? undefined;
        if (xmlFirst(text, 'IsTruncated') !== 'true' || !next || next === marker) break;
        marker = next;
      }
      return json({ ok: true, result: { parts } }, 200);
    }
  }
  return undefined;
}
