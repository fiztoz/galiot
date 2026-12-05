import { expect, test } from 'bun:test';
import { AwsClient } from '../lib/aws4fetch';
import {
  MAX_LINKS_PER_SESSION,
  MAX_MEDIA_PER_SESSION,
  SessionStore,
  SessionStoreCapacityError,
  type SessionMaterial,
} from './sessions';

const MATERIAL: SessionMaterial = {
  endpoint: 'https://s3.example.com',
  region: 'us-east-1',
  bucket: 'archive',
  pathStyle: true,
  headers: {},
  accessKeyId: 'AKIAEXAMPLE',
  secretAccessKey: 'secret-example',
};

test('preview grants and their credential copies die with the session', () => {
  const store = new SessionStore(() => 1_000_000);
  const session = store.create(MATERIAL);
  const preview = store.mintMedia(session, 'object');
  expect(preview).not.toBeNull();
  const previewView = store.useMedia(preview!)!.session;

  store.destroy(session);
  expect(previewView.signal?.aborted).toBe(true);
  expect(store.useMedia(preview!)).toBeNull();
});

test('a session can revoke only its own preview grants', () => {
  const store = new SessionStore(() => 1_000_000);
  const owner = store.create(MATERIAL);
  const other = store.create(MATERIAL);
  const preview = store.mintMedia(owner, 'object')!;

  expect(store.revokeMediaForSession(other, preview)).toBe(false);
  expect(store.useMedia(preview)).not.toBeNull();
  expect(store.revokeMediaForSession(owner, preview)).toBe(true);
  expect(store.useMedia(preview)).toBeNull();
  expect(store.revokeMediaForSession(owner, preview)).toBe(false);
});

test('expiry frees session and preview capacity', () => {
  let now = 1_000_000;
  const store = new SessionStore(() => now);
  const expiring = store.create(MATERIAL);
  const retained = store.create(MATERIAL);
  const preview = store.mintMedia(expiring, 'preview')!;
  const shortPreview = store.mintMedia(retained, 'short preview', { ttlMs: 60_000 })!;
  const previewSignal = store.useMedia(preview)!.session.signal;
  store.touch(expiring, 60_000); // Minting itself refreshes the session TTL.

  const others: string[] = [];
  for (let i = 2; i < 200; i++) others.push(store.create(MATERIAL));
  // Spread the fixtures over live sessions: one session is capped well below the process-wide table.
  const owners = [retained, ...others.slice(0, 20)];
  for (let i = 2; i < 500; i++) store.mintMedia(owners[i % owners.length]!, 'fixture');
  expect(() => store.create(MATERIAL)).toThrow(SessionStoreCapacityError);
  expect(() => store.mintMedia(retained, 'fixture')).toThrow(SessionStoreCapacityError);

  now += 60_000;
  const replacement = store.create(MATERIAL);
  expect(() => store.create(MATERIAL)).toThrow(SessionStoreCapacityError);
  expect(store.use(expiring)).toBeNull();
  expect(store.mintMedia(replacement, 'first replacement')).not.toBeNull();
  expect(store.mintMedia(replacement, 'second replacement')).not.toBeNull();
  expect(() => store.mintMedia(replacement, 'fixture')).toThrow(SessionStoreCapacityError);

  expect(previewSignal?.aborted).toBe(true);
  expect(store.useMedia(preview)).toBeNull();
  expect(store.useMedia(shortPreview)).toBeNull();
});

test('destroy aborts views that were already issued', () => {
  const store = new SessionStore(() => 1_000_000);
  const session = store.create(MATERIAL);
  const view = store.use(session)!;

  expect(view.signal?.aborted).toBe(false);
  store.destroy(session);
  expect(view.signal?.aborted).toBe(true);
  expect(() => view.signal?.throwIfAborted()).toThrow();
});

test('one session cannot hold more than its share of preview grants', () => {
  const store = new SessionStore(() => 1_000_000);
  const busy = store.create(MATERIAL);
  const other = store.create(MATERIAL);
  const tokens = Array.from({ length: MAX_MEDIA_PER_SESSION }, (_, index) => store.mintMedia(busy, `object-${index}`)!);
  expect(() => store.mintMedia(busy, 'one-too-many')).toThrow(SessionStoreCapacityError);
  expect(store.mintMedia(other, 'object')).not.toBeNull();

  expect(store.revokeMediaForSession(busy, tokens[0]!)).toBe(true);
  expect(store.mintMedia(busy, 'after-revoke')).not.toBeNull();
  expect(() => store.mintMedia(busy, 'full-again')).toThrow(SessionStoreCapacityError);
});

test('link creations are counted per session for its lifetime', () => {
  const store = new SessionStore(() => 1_000_000);
  const busy = store.create(MATERIAL);
  const other = store.create(MATERIAL);
  for (let index = 0; index < MAX_LINKS_PER_SESSION; index++) expect(store.noteLinkCreated(busy)).toBe(true);
  expect(store.noteLinkCreated(busy)).toBe(false);
  expect(store.noteLinkCreated(other)).toBe(true);
  store.destroy(busy);
  expect(store.noteLinkCreated(busy)).toBe(false);
});

async function derive(cache: Map<string, CryptoKey> | undefined): Promise<void> {
  await new AwsClient({ accessKeyId: 'a', secretAccessKey: 's', region: 'us-east-1', service: 's3', signingKeyCache: cache })
    .sign('https://s3.example.com/archive/object', { method: 'GET' });
}

test('signing keys die with their session and are never shared between sessions', async () => {
  const store = new SessionStore(() => 1_000_000);
  const first = store.create(MATERIAL);
  const second = store.create(MATERIAL);
  const view = store.use(first)!;
  const other = store.use(second)!;
  expect(view.signingKeys).not.toBe(other.signingKeys);
  expect(store.use(first)!.signingKeys).toBe(view.signingKeys);
  await derive(view.signingKeys);
  await derive(other.signingKeys);
  expect(view.signingKeys!.size).toBe(1);

  store.destroy(first);
  expect(view.signingKeys!.size).toBe(0);
  expect(other.signingKeys!.size).toBe(1);
});

test('a preview grant owns its signing keys, cleared on revoke and on session end', async () => {
  const store = new SessionStore(() => 1_000_000);
  const session = store.create(MATERIAL);
  const sessionKeys = store.use(session)!.signingKeys!;
  const revoked = store.mintMedia(session, 'one')!;
  const kept = store.mintMedia(session, 'two')!;
  const revokedKeys = store.useMedia(revoked)!.session.signingKeys!;
  const keptKeys = store.useMedia(kept)!.session.signingKeys!;
  expect(revokedKeys).not.toBe(sessionKeys);
  expect(revokedKeys).not.toBe(keptKeys);
  await derive(revokedKeys);
  await derive(keptKeys);

  expect(store.revokeMediaForSession(session, revoked)).toBe(true);
  expect(revokedKeys.size).toBe(0);
  expect(keptKeys.size).toBe(1);
  store.destroy(session);
  expect(keptKeys.size).toBe(0);
});
