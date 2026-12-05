import { useEffect, useState } from 'react';
import { Sailboat, Lock, AlertTriangle } from 'lucide-react';
import { PGliteProvider } from '@electric-sql/pglite-react';
import {
  BuildMismatchError, initDb, isStorageConflictError, onBuildMismatch, onDatabaseUpgrade, requestStartFresh, requestUpgradeRetry,
  type AppDB,
} from './db/client';
import { LegacyMigrationError } from './db/legacyMigration';
import { BuildMismatchScreen } from './components/BuildMismatchScreen';
import { DatabaseUpgradeFailedScreen, DatabaseUpgradeScreen } from './components/DatabaseUpgradeScreen';
import { VaultGate } from './components/VaultGate';
import { ConnectionsView } from './components/ConnectionsView';
import { TransferDrawer } from './components/TransferDrawer';
import { transferManager } from './transfer/manager';
import { purgeExpiredLinks } from './s3/links';
import { lockVault } from './vault/repository';
import { vaultService } from './vault/vaultService';
import { BRAND } from './branding';

function Splash({ label }: { label: string }) {
  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 flex flex-col items-center justify-center p-6">
      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-teal-600"></div>
      <p className="mt-4 text-sm text-zinc-600 dark:text-zinc-300 font-medium">{label}</p>
    </div>
  );
}

function FatalError({ message }: { message: string }) {
  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 flex flex-col items-center justify-center p-6">
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-8 max-w-md w-full shadow-sm">
        <div className="w-12 h-12 rounded-full bg-red-50 dark:bg-red-950/50 flex items-center justify-center mb-4">
          <AlertTriangle size={24} className="text-red-500" />
        </div>
        <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50 mb-2">
          {BRAND.name} failed to start
        </h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-300 leading-relaxed">
          This browser could not open local storage, so your connections cannot be kept here. Try a regular window, not private browsing.
        </p>
        <details className="mt-4 text-xs text-zinc-500 dark:text-zinc-400">
          <summary className="cursor-pointer text-zinc-600 dark:text-zinc-300">Technical detail</summary>
          <p className="mt-2 break-words">{message}</p>
        </details>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-5 inline-flex items-center rounded-lg bg-teal-600 px-3 py-2 text-sm font-medium text-white hover:bg-teal-700"
        >
          Reload
        </button>
      </div>
    </div>
  );
}

const ACTIVITY_PING_MS = 60_000;

function Shell({ db }: { db: AppDB }) {
  const [isUnlocked, setIsUnlocked] = useState(false);

  // Spawns the transfer worker and the worker↔worker signing channel. Transfer
  // progress is persisted, so the panel survives navigation and reloads.
  useEffect(() => {
    void transferManager.init(db);

    // History URLs are sealed, but expired capabilities and their metadata have
    // no remaining purpose. Drop them on every boot as well as on demand.
    // Best-effort: a failure here must not block the UI.
    purgeExpiredLinks(db).catch(() => {});
  }, [db]);

  // The vault's idle lock counts S3 calls; typing in the editor or reading a
  // listing makes none. Report real input, at most once a minute.
  useEffect(() => {
    if (!isUnlocked) return;
    let last = 0;
    const onActivity = () => {
      const now = Date.now();
      if (now - last < ACTIVITY_PING_MS) return;
      last = now;
      vaultService.call('vault.touch').catch(() => {});
    };
    const events = ['pointerdown', 'keydown', 'wheel'] as const;
    for (const name of events) window.addEventListener(name, onActivity, { capture: true, passive: true });
    return () => {
      for (const name of events) window.removeEventListener(name, onActivity, { capture: true });
    };
  }, [isUnlocked]);

  return (
    <div className="h-screen bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 flex flex-col font-sans">
      <header className="flex-none border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-6 py-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          {BRAND.customLogo ? (
            <img src={BRAND.logoUrl} alt="" className="h-9 w-9 rounded-lg object-contain" />
          ) : (
            <div className="bg-teal-600 p-2 rounded-lg text-white">
              <Sailboat size={20} className="stroke-[2.5]" />
            </div>
          )}
          <div>
            <h1 className="text-xl font-bold tracking-tight text-zinc-900 dark:text-zinc-50 leading-tight">
              {BRAND.name}
            </h1>
            {BRAND.tagline && (
              <p className="text-[11px] text-zinc-500 dark:text-zinc-400 leading-tight hidden sm:block">
                {BRAND.tagline}
              </p>
            )}
          </div>
        </div>
        {isUnlocked ? (
          <button
            type="button"
            onClick={() => void lockVault()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 px-2.5 py-1.5 text-sm font-medium text-zinc-600 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
          >
            <Lock size={15} />
            Lock
          </button>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-sm text-zinc-500 dark:text-zinc-400">
            <Lock size={15} />
            Locked
          </span>
        )}
      </header>

      <main className="flex-1 min-h-0 overflow-hidden flex flex-col">
        <VaultGate db={db} onUnlockChange={setIsUnlocked}>
          <ConnectionsView db={db} />
        </VaultGate>
      </main>

      {isUnlocked && <TransferDrawer db={db} />}
    </div>
  );
}

export function App() {
  const [db, setDb] = useState<AppDB | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Another tab holds the database, or a new leader runs another build.
  const [anotherTab, setAnotherTab] = useState(false);
  // The database worker, in this tab or another, is copying the old database.
  const [upgrading, setUpgrading] = useState(false);
  const [upgradeFailure, setUpgradeFailure] = useState<LegacyMigrationError | null>(null);
  // Retry was sent to the database worker and nothing has answered yet.
  const [retrying, setRetrying] = useState(false);

  // The worker lives in one tab, not necessarily this one, so a reload here
  // alone would not retry anything. The worker answers with `reload`, which
  // reloads every tab, its own included, so a fresh worker tries again. With no
  // answer this reloads the tab, which elects a new worker.
  const retryUpgrade = () => {
    setRetrying(true);
    requestUpgradeRetry();
  };

  useEffect(() => {
    let cancelled = false;

    // A later leader election can hand this tab a database of another build.
    const stopWatching = onBuildMismatch(() => {
      if (!cancelled) setAnotherTab(true);
    });
    // Every tab follows the upgrade, so all of them show the same screen.
    const stopUpgradeWatch = onDatabaseUpgrade((event) => {
      if (cancelled) return;
      if (event.phase === 'migrating') {
        // A new migration is running (for example after a reload in another tab).
        setUpgradeFailure(null);
        setRetrying(false);
        setUpgrading(true);
      } else if (event.phase === 'done') setUpgrading(false);
      else if (event.phase === 'failed') {
        setUpgrading(false);
        setRetrying(false);
        setUpgradeFailure(new LegacyMigrationError(event.reason, event.detail));
      } else if (event.phase === 'reload') window.location.reload();
    });
    initDb()
      .then((instance) => {
        if (!cancelled) setDb(instance);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof LegacyMigrationError) {
          setUpgrading(false);
          setUpgradeFailure(err);
        } else if (err instanceof BuildMismatchError || isStorageConflictError(err)) setAnotherTab(true);
        else setError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
      stopWatching();
      stopUpgradeWatch();
    };
  }, []);

  if (anotherTab) return <BuildMismatchScreen />;
  if (upgradeFailure) {
    // Another tab still holds the old database's OPFS handles: closing it is the fix,
    // and Reload then retries the upgrade in the database worker.
    if (isStorageConflictError(upgradeFailure.detail)) return <BuildMismatchScreen onReload={retryUpgrade} />;
    return (
      <DatabaseUpgradeFailedScreen
        reason={upgradeFailure.reason}
        detail={upgradeFailure.detail}
        onRetry={retryUpgrade}
        retrying={retrying}
        onStartFresh={requestStartFresh}
      />
    );
  }
  if (error) return <FatalError message={error} />;
  if (upgrading) return <DatabaseUpgradeScreen />;
  if (!db) return <Splash label={`Starting ${BRAND.name}…`} />;

  return (
    <PGliteProvider db={db}>
      <Shell db={db} />
    </PGliteProvider>
  );
}
