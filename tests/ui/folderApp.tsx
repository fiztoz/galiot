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
(vaultService as unknown as { call(method: string, params?: { prefix: string }): Promise<unknown> }).call = async (method, params) => {
  if (method === 'vault.status') return { unlocked, generation: unlocked ? 'fixture' : null };
  if (method === 'vault.unlock') { unlocked = true; return {}; }
  if (method !== 's3.list' || !unlocked || !params) throw new Error(`Unexpected fixture call: ${method}`);
  const { prefix } = params;
  document.body.dataset.calls = String(++calls);
  document.body.dataset.prefix = prefix;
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
