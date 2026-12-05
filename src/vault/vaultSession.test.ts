import { expect, test } from 'bun:test';
import { VAULT_CHANNEL, type VaultMethod, type VaultParams, type VaultResponse } from './protocol';
import type { SessionResponse } from '../transfer/protocol';

function nextMessage<T>(port: Worker | MessagePort, matches: (value: T) => boolean): Promise<T> {
  return new Promise(resolve => {
    function receive(event: MessageEvent<T>) {
      if (!matches(event.data)) return;
      port.removeEventListener('message', receive as EventListener);
      resolve(event.data);
    }
    port.addEventListener('message', receive as EventListener);
  });
}

function workerRpc(worker: Worker) {
  let id = 0;
  return function rpc<M extends VaultMethod>(method: M, params: VaultParams[M], transfer: Transferable[] = []) {
    const requestId = ++id;
    const result = nextMessage<VaultResponse<M>>(worker, msg => msg.id === requestId);
    worker.postMessage({ channel: VAULT_CHANNEL, method, params, id: requestId }, transfer);
    return result;
  };
}

test('both listing and Test Connection retain the session admission reason', async () => {
  const worker = new Worker(new URL('./vaultSession.fixture.ts', import.meta.url));
  const rpc = workerRpc(worker);
  const profile = { endpoint: 'https://s3.example.com', region: 'region', bucket: 'archive', pathStyle: true };
  try {
    expect((await rpc('vault.create', { generation: crypto.randomUUID(), passphrase: 'fixture passphrase' })).ok).toBe(true);
    const encrypted = await rpc('creds.encrypt', { credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } });
    if (!encrypted.ok) throw new Error(encrypted.error);
    const credentials = { sealed: encrypted.result.payload };
    const listOpening = nextMessage<{ fixture?: string }>(worker, msg => msg.fixture === 'opening');
    const listing = rpc('s3.list', { profile, credentials, prefix: '' });
    await listOpening;
    worker.postMessage({ fixture: 'capacity' });
    const failure = { ok: false, reason: 'capacity', error: 'Fixture server busy' };
    expect(await listing).toMatchObject(failure);

    const testOpening = nextMessage<{ fixture?: string }>(worker, msg => msg.fixture === 'opening');
    const connection = rpc('s3.test', { profile, credentials });
    await testOpening;
    worker.postMessage({ fixture: 'capacity' });
    expect(await connection).toMatchObject({ ok: true, result: failure });
  } finally {
    worker.terminate();
  }
});

test('a peer replacement locks the worker and revokes a late session without publishing it', async () => {
  const worker = new Worker(new URL('./vaultSession.fixture.ts', import.meta.url));
  const peer = new BroadcastChannel('galiot-vault-changes');
  const { port1, port2 } = new MessageChannel();
  const rpc = workerRpc(worker);
  try {
    const generation = crypto.randomUUID();
    expect((await rpc('vault.create', { generation, passphrase: 'fixture passphrase' })).ok).toBe(true);
    await rpc('vault.attachTransferPort', { port: port2 }, [port2]);
    const credentials = await rpc('creds.encrypt', { credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } });
    if (!credentials.ok) throw new Error(credentials.error);
    const opening = nextMessage<{ fixture?: string }>(worker, msg => msg.fixture === 'opening');
    port1.start();
    const transfer = nextMessage<SessionResponse>(port1, msg => msg.type === 'session' || msg.type === 'session-error');
    port1.postMessage({
      type: 'session', id: 4, profileId: 'test', region: 'region', bucket: 'archive',
      pathStyle: true, endpoint: 'https://s3.example.com', credentials: credentials.result.payload,
    });
    await opening;
    const closedCache = nextMessage<SessionResponse>(port1, msg => msg.type === 'sessions-closed');
    peer.postMessage({ generation, deleted: false });
    await closedCache;
    const status = await rpc('vault.status', undefined);
    expect(status.ok && status.result.unlocked).toBe(false);
    const revoked = nextMessage<{ fixture?: string }>(worker, msg => msg.fixture === 'closed');
    worker.postMessage({ fixture: 'resume' });
    await revoked;
    expect((await transfer).type).toBe('session-error');
  } finally {
    worker.terminate();
    port1.close();
    peer.close();
  }
});

type FixtureMessage = { fixture?: string; id?: string };

/** An unlocked vault worker on the auto-open transport, with every fixture message recorded in order. */
async function unlockedFixture() {
  const worker = new Worker(new URL('./vaultSession.fixture.ts', import.meta.url));
  const rpc = workerRpc(worker);
  const log: FixtureMessage[] = [];
  worker.addEventListener('message', (event: MessageEvent<FixtureMessage>) => {
    if (event.data?.fixture) log.push(event.data);
  });
  worker.postMessage({ fixture: 'auto-open' });
  expect((await rpc('vault.create', { generation: crypto.randomUUID(), passphrase: 'fixture passphrase' })).ok).toBe(true);
  const encrypted = await rpc('creds.encrypt', { credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } });
  if (!encrypted.ok) throw new Error(encrypted.error);
  const credentials = { sealed: encrypted.result.payload };
  const profile = (bucket: string) => ({ endpoint: 'https://s3.example.com', region: 'region', bucket, pathStyle: true });
  const ids = (kind: string) => log.filter(msg => msg.fixture === kind).map(msg => msg.id);
  return { worker, rpc, credentials, profile, ids };
}

test('locking closes every open server session and tells the transfer worker over its port', async () => {
  const { worker, rpc, credentials, ids } = await unlockedFixture();
  const { port1, port2 } = new MessageChannel();
  try {
    await rpc('vault.attachTransferPort', { port: port2 }, [port2]);
    port1.start();
    for (const id of [1, 2]) {
      const response = nextMessage<SessionResponse>(port1, msg => 'id' in msg && msg.id === id);
      port1.postMessage({
        type: 'session', id, profileId: 'test', region: 'region', bucket: `archive-${id}`,
        pathStyle: true, endpoint: 'https://s3.example.com', credentials: credentials.sealed,
      });
      expect(await response).toMatchObject({ type: 'session' });
    }
    expect(ids('opened')).toEqual(['fixture-session-1', 'fixture-session-2']);
    expect(ids('closed')).toEqual([]);

    const notice = nextMessage<SessionResponse>(port1, msg => msg.type === 'sessions-closed');
    expect((await rpc('vault.lock', undefined)).ok).toBe(true);
    await notice;
    expect(ids('closed').sort()).toEqual(['fixture-session-1', 'fixture-session-2']);
  } finally {
    worker.terminate();
    port1.close();
  }
});

test('the 17th distinct cached session evicts and closes only the oldest', async () => {
  const { worker, rpc, credentials, profile, ids } = await unlockedFixture();
  try {
    for (let i = 1; i <= 16; i++) {
      expect((await rpc('s3.list', { profile: profile(`bucket-${i}`), credentials, prefix: '' })).ok).toBe(true);
    }
    expect(ids('opened')).toHaveLength(16);
    expect(ids('closed')).toEqual([]);
    // A repeated target reuses its session instead of opening another.
    expect((await rpc('s3.list', { profile: profile('bucket-16'), credentials, prefix: '' })).ok).toBe(true);
    expect(ids('opened')).toHaveLength(16);

    expect((await rpc('s3.list', { profile: profile('bucket-17'), credentials, prefix: '' })).ok).toBe(true);
    await rpc('vault.status', undefined);
    expect(ids('opened')).toHaveLength(17);
    expect(ids('closed')).toEqual(['fixture-session-1']);
  } finally {
    worker.terminate();
  }
});

test('a rejected cached session id opens exactly one replacement and forgets the stale one', async () => {
  const { worker, rpc, credentials, profile, ids } = await unlockedFixture();
  try {
    const list = () => rpc('s3.list', { profile: profile('archive'), credentials, prefix: '' });
    expect((await list()).ok).toBe(true);
    expect(ids('opened')).toEqual(['fixture-session-1']);

    worker.postMessage({ fixture: 'expire', id: 'fixture-session-1' });
    expect((await list()).ok).toBe(true);
    expect(ids('opened')).toEqual(['fixture-session-1', 'fixture-session-2']);
    // The replacement is cached now.
    expect((await list()).ok).toBe(true);
    expect(ids('opened')).toHaveLength(2);

    // The server already forgot the stale id, so a lock revokes only the replacement.
    expect((await rpc('vault.lock', undefined)).ok).toBe(true);
    expect(ids('closed')).toEqual(['fixture-session-2']);
  } finally {
    worker.terminate();
  }
});

test('a session that finishes opening after a lock is revoked and never returned', async () => {
  const worker = new Worker(new URL('./vaultSession.fixture.ts', import.meta.url));
  const rpc = workerRpc(worker);
  try {
    expect((await rpc('vault.create', { generation: crypto.randomUUID(), passphrase: 'fixture passphrase' })).ok).toBe(true);
    const encrypted = await rpc('creds.encrypt', { credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } });
    if (!encrypted.ok) throw new Error(encrypted.error);
    const opening = nextMessage<FixtureMessage>(worker, msg => msg.fixture === 'opening');
    const listing = rpc('s3.list', {
      profile: { endpoint: 'https://s3.example.com', region: 'region', bucket: 'archive', pathStyle: true },
      credentials: { sealed: encrypted.result.payload }, prefix: '',
    });
    await opening;
    expect((await rpc('vault.lock', undefined)).ok).toBe(true);
    const revoked = nextMessage<FixtureMessage>(worker, msg => msg.fixture === 'closed');
    worker.postMessage({ fixture: 'resume' });
    expect(await revoked).toMatchObject({ id: 'fixture-session' });
    expect(await listing).toMatchObject({ ok: false, error: 'Vault locked while the server session was opening' });
  } finally {
    worker.terminate();
  }
});
