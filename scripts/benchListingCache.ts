// bun scripts/benchListingCache.ts — engine only: no network, DOM, worker, or IDB.
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import type { AppDB } from '../src/db/client';
import { runMigrations } from '../src/db/migrations';
import { replaceListing } from '../src/db/objects';

const db = await PGlite.create({ extensions: { pg_trgm } });
const profile = crypto.randomUUID();
const bucket = 'fixture';
const ms = (n: number) => Number(n.toFixed(1));
try {
  await runMigrations(db);
  await db.query(`INSERT INTO profiles (id,name,protocol,endpoint,region,bucket,encrypted_credentials)
    VALUES ($1,'Listing benchmark','s3','https://s3.example.com','us-east-1',$2,'{}')`, [profile, bucket]);
  for (const size of [1000, 5000]) {
    const prefix = `${size}/`;
    const times: number[] = [];
    for (let generation = 0; generation <= 5; generation++) {
      const eTag = `gen-${generation}`;
      const objects = Array.from({ length: size }, (_, i) => ({
        key: `${prefix}${i}.txt`, lastModified: '2026-01-01T00:00:00Z', size: 128, storageClass: 'STANDARD', eTag,
      }));
      const start = performance.now();
      await replaceListing(db as unknown as AppDB, profile, bucket, prefix, { objects, prefixes: [] });
      const elapsed = performance.now() - start;
      const { rows } = await db.query<{ total: number; fresh: number }>(`SELECT count(*)::int AS total,
        (count(*) FILTER (WHERE etag = $4))::int AS fresh FROM objects_cache WHERE profile_id=$1 AND bucket=$2 AND prefix=$3`,
        [profile, bucket, prefix, eTag]);
      if (rows[0]?.total !== size || rows[0].fresh !== size) throw new Error('Did not replace entire generation');
      if (generation > 0) times.push(elapsed);
    }
    console.log(JSON.stringify({ size, samplesMs: times.map(ms), medianMs: ms([...times].sort((a,b) => a-b)[2]!) }));
  }
} finally {
  await db.close();
}
