import { expect, test } from 'bun:test';
import { SessionStore, SessionStoreCapacityError, type SessionMaterial } from './sessions';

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

  for (let i = 2; i < 200; i++) store.create(MATERIAL);
  for (let i = 2; i < 500; i++) store.mintMedia(retained, 'fixture');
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
