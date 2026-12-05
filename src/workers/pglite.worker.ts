/// <reference lib="webworker" />
import { PGlite } from '@electric-sql/pglite';
import { live } from '@electric-sql/pglite/live';
import { worker } from '@electric-sql/pglite/worker';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { runMigrations } from '../db/migrations';
import { browserStorageEnv, chooseDataDir } from '../db/storage';
import {
  DATABASE_NAME, DB_UPGRADE_CHANNEL, DELETE_LEGACY_STORAGE, deleteLegacyStorage, findLegacyDatabase, isUpgradeRequest,
  openLegacyDatabase, runLegacyUpgrade, type UpgradeChannel,
} from '../db/legacyMigration';

/** The worker's end of the upgrade channel every tab listens on. */
function upgradeChannel(): UpgradeChannel & { close(): void } {
  const channel = new BroadcastChannel(DB_UPGRADE_CHANNEL);
  return {
    post: (event) => channel.postMessage(event),
    onRequest: (listener) => {
      const handler = (event: MessageEvent) => {
        if (isUpgradeRequest(event.data)) listener(event.data);
      };
      channel.addEventListener('message', handler);
      return () => channel.removeEventListener('message', handler);
    },
    close: () => channel.close(),
  };
}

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
    // returns, so nothing can read or write the new database meanwhile. A
    // failed copy keeps init pending until a tab chooses "Start fresh".
    const legacyDataDir = await findLegacyDatabase(env);
    const channel = upgradeChannel();
    let outcome: Awaited<ReturnType<typeof runLegacyUpgrade>>;
    try {
      outcome = await runLegacyUpgrade({ legacyDataDir, openLegacy: openLegacyDatabase, newDb: db, channel,
        // After a retry every tab reloads; ending this worker frees its OPFS handles first.
        closeWorker: () => self.close(),
      });
    } finally {
      channel.close();
    }
    if (outcome === 'not-needed' && DELETE_LEGACY_STORAGE && legacyDataDir) {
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
