import { useEffect, useState } from 'react';
import { PGlite } from '@electric-sql/pglite';
import { live } from '@electric-sql/pglite/live';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { PGliteProvider } from '@electric-sql/pglite-react';
import type { AppDB } from '../../src/db/client';
import { runMigrations } from '../../src/db/migrations';
import { VaultGate } from '../../src/components/VaultGate';
import { ConnectionsView } from '../../src/components/ConnectionsView';
import { vaultService } from '../../src/vault/vaultService';

// Fresh in-memory DB and mock worker state for each document (including reloads).
const id = '00000000-0000-4000-8000-000000000001';
let unlocked = false;
let calls = 0;
const paging = new URLSearchParams(location.search).has('paging');
let pending: { resolve: (value: unknown) => void; reject: (reason: Error) => void } | undefined;
const page = (prefix: string, names: string[], next?: string) => ({
  objects: names.map(name => ({ key: `${prefix}${name}`, size: 128, lastModified: '2026-01-01T00:00:00Z', storageClass: 'STANDARD', eTag: 'fixture' })),
  prefixes: [], isTruncated: !!next, nextContinuationToken: next,
});
// Controlled responses deliberately ignore cancellation so tests can release a late result.
Object.assign(window, { pagingFixture: {
  resolve: (names: string[], next?: string) => { const p = pending; pending = undefined; p?.resolve(page('paged/', names, next)); },
  reject: () => { const p = pending; pending = undefined; p?.reject(new Error('synthetic failure')); },
  cached: async (key: string) => (await (await seeded).query('SELECT key FROM objects_cache WHERE key = $1', [key])).rows.length,
} });
(vaultService as unknown as { call(method: string, params?: { prefix: string; continuationToken?: string }): Promise<unknown> }).call = async (method, params) => {
  if (method === 'vault.status') return { unlocked, generation: unlocked ? 'fixture' : null };
  if (method === 'vault.unlock') { unlocked = true; return {}; }
  if (method !== 's3.list' || !unlocked || !params) throw new Error(`Unexpected fixture call: ${method}`);
  const { prefix } = params;
  document.body.dataset.calls = String(++calls);
  document.body.dataset.prefix = prefix;
  if (paging) {
    if (prefix === 'paged/' && params.continuationToken) {
      document.body.dataset.nextCalls = String(Number(document.body.dataset.nextCalls ?? 0) + 1);
      document.body.dataset.nextAt = String(performance.now());
      return new Promise((resolve, reject) => { pending = { resolve, reject }; });
    }
    if (prefix === 'paged/') {
      document.body.dataset.firstAt = String(performance.now());
      return page(prefix, ['alpha.txt', 'beta.txt'], 'cursor-1');
    }
    return page(prefix, ['elsewhere.txt']);
  }
  return {
    objects: Array.from({ length: prefix === 'missing/' ? 0 : 40 }, (_, n) => ({ key: `${prefix}${String(n).padStart(2, '0')}-listing-${calls}.txt`, size: 128, lastModified: '2026-01-01T00:00:00Z', storageClass: 'STANDARD', eTag: 'fixture' })),
    prefixes: prefix === 'missing/' ? [] : [`${prefix}child/`], isTruncated: false,
  };
};
const seeded = (async () => {
  const db = await PGlite.create({ extensions: { live, pg_trgm } });
  await runMigrations(db);
  await db.exec("INSERT INTO _meta (key,value) VALUES ('vault_generation','fixture'), ('salt','placeholder'), ('wrapped_dek','placeholder')");
  await db.query("INSERT INTO profiles (id,name,protocol,endpoint,region,bucket,encrypted_credentials) VALUES ($1,'Synthetic account','s3','https://s3.example.com','us-east-1','synthetic-bucket','{}')", [id]);
  return db as unknown as AppDB;
})();
export function App() {
  const [db, setDb] = useState<AppDB>();
  const [error, setError] = useState('');
  useEffect(() => { void seeded.then(setDb, reason => setError(String(reason))); }, []);
  if (!db) return <p>{error || 'Seeding synthetic account…'}</p>;
  return <PGliteProvider db={db}><main className="h-screen flex flex-col overflow-hidden"><VaultGate db={db}><ConnectionsView db={db} /></VaultGate></main></PGliteProvider>;
}
