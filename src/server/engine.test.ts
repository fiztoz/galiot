import { expect, test } from 'bun:test';
import { clientForSession, pinnedDispatch } from './engine.ts';
import { proxyTargetPolicyFromEnv, S3_PRIVATE_ORIGINS_ENV } from './target.ts';

const endpoint = 'https://s3.example.com';
const policy = proxyTargetPolicyFromEnv({ [S3_PRIVATE_ORIGINS_ENV]: endpoint });
const session = {
  endpoint, region: 'us-east-1', bucket: 'archive', pathStyle: true,
  headers: {}, accessKeyId: 'test', secretAccessKey: 'test',
};

test('session cancellation during DNS prevents forwarding an approved private target', async () => {
  const controller = new AbortController();
  let forwarded = false;
  const client = clientForSession({ ...session, signal: controller.signal }, async () => {
    controller.abort();
    return [{ address: '10.0.0.5', family: 4 }];
  }, async () => {
    forwarded = true;
    return new Response();
  }, false, policy);
  await expect(client.listObjects()).rejects.toThrow();
  expect(forwarded).toBe(false);
});

test('an already cancelled dispatch does not resolve or forward', async () => {
  const controller = new AbortController();
  controller.abort();
  let resolved = false;
  let forwarded = false;
  const dispatch = pinnedDispatch(async () => {
    resolved = true;
    return [{ address: '10.0.0.5', family: 4 }];
  }, async () => {
    forwarded = true;
    return new Response();
  }, policy);
  await expect(dispatch(new Request(endpoint), controller.signal)).rejects.toThrow();
  expect(resolved).toBe(false);
  expect(forwarded).toBe(false);
});
