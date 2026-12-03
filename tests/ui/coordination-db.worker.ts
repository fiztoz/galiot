/// <reference lib="webworker" />
import { PGlite } from '@electric-sql/pglite';
import { live } from '@electric-sql/pglite/live';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { worker } from '@electric-sql/pglite/worker';
import { runMigrations } from '../../src/db/migrations';

// Never use the application's database. Each run supplies a random fixture-only IDB name.
worker({ init: async (options) => {
  const dataDir = (options as { dataDir?: string }).dataDir;
  if (!dataDir?.startsWith('idb://galiot-ui-coordination-')) throw new Error('Invalid fixture database');
  const db = await PGlite.create(dataDir, { extensions: { live, pg_trgm } });
  await runMigrations(db);
  return db;
} });
