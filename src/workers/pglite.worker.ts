/// <reference lib="webworker" />
import { PGlite } from '@electric-sql/pglite';
import { live } from '@electric-sql/pglite/live';
import { worker } from '@electric-sql/pglite/worker';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runMigrations } from '../db/migrations';
import { browserStorageEnv, chooseDataDir } from '../db/storage';

/** The local database. Its storage backend is chosen in `src/db/storage.ts`. */
const DATABASE_NAME = 'galiot';

function openDatabase(dataDir: string): Promise<PGlite> {
  return PGlite.create(dataDir, {
    // pg_trgm must be registered before schema.sql runs CREATE EXTENSION.
    extensions: { live, pg_trgm },
  });
}

worker({
  init: async (options) => {
    const workerOptions = options as { dataDir?: string };
    const db = workerOptions.dataDir
      ? await openDatabase(workerOptions.dataDir)
      : (await chooseDataDir(DATABASE_NAME, browserStorageEnv(openDatabase))).db;

    // Schema must be guaranteed before any query RPC is served.
    await runMigrations(db);

    return db;
  },
});
