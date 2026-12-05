/// <reference lib="webworker" />
import { PGlite } from '@electric-sql/pglite';
import { live } from '@electric-sql/pglite/live';
import { worker } from '@electric-sql/pglite/worker';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runMigrations } from '../db/migrations';
import { browserStorageEnv, chooseDataDir } from '../db/storage';
import {
  DATABASE_NAME, DELETE_LEGACY_STORAGE, deleteLegacyStorage, findLegacyDatabase, openLegacyDatabase, upgradeFromLegacy,
} from '../db/legacyMigration';

function openDatabase(dataDir: string): Promise<PGlite> {
  return PGlite.create(dataDir, {
    // pg_trgm must be registered before schema.sql runs CREATE EXTENSION.
    extensions: { live, pg_trgm },
  });
}

worker({
  init: async (options) => {
    const workerOptions = options as { dataDir?: string };
    if (workerOptions.dataDir) {
      // An explicit location (development and tests) skips storage choice and migration.
      const db = await openDatabase(workerOptions.dataDir);
      await runMigrations(db);
      return db;
    }

    const env = browserStorageEnv(openDatabase);
    const { db } = await chooseDataDir(DATABASE_NAME, env);

    // Schema must be guaranteed before any query RPC is served.
    await runMigrations(db);

    // Copy the PostgreSQL 18 database once. No tab is connected until init
    // returns, so nothing can read or write the new database meanwhile.
    const legacyDataDir = await findLegacyDatabase(env);
    const migrated = await upgradeFromLegacy({ legacyDataDir, openLegacy: openLegacyDatabase, newDb: db });
    if (!migrated && DELETE_LEGACY_STORAGE && legacyDataDir) {
      await deleteLegacyStorage(db, legacyDataDir, {
        getOpfsRoot: env.getOpfsRoot,
        deleteIdbDatabase: (name) => new Promise<void>((resolve, reject) => {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = () => resolve();
          request.onerror = () => reject(request.error ?? new Error(`Could not delete ${name}.`));
        }),
      });
    }

    return db;
  },
});
