import { useState } from 'react';
import { AlertTriangle, Database } from 'lucide-react';
import { BRAND } from '../branding';

const CARD = 'bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-8 max-w-md w-full shadow-sm';
const PAGE = 'min-h-screen bg-zinc-50 dark:bg-zinc-950 flex flex-col items-center justify-center p-6';
const PRIMARY = 'inline-flex items-center rounded-lg bg-teal-600 px-3 py-2 text-sm font-medium text-white hover:bg-teal-700 disabled:opacity-60';
const SECONDARY = 'inline-flex items-center rounded-lg border border-zinc-200 px-3 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-60 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800';

/**
 * Shown in every tab while the database worker copies the PostgreSQL 18
 * database into the PostgreSQL 19 one. It happens once, after the update.
 */
export function DatabaseUpgradeScreen() {
  return (
    <div className={PAGE}>
      <div
        role="dialog"
        aria-modal="true"
        aria-busy="true"
        aria-labelledby="database-upgrade-title"
        aria-describedby="database-upgrade-text"
        className={CARD}
      >
        <div className="w-12 h-12 rounded-full bg-teal-50 dark:bg-teal-950/50 flex items-center justify-center mb-4">
          <Database size={24} className="text-teal-600" aria-hidden="true" />
        </div>
        <h2 id="database-upgrade-title" className="text-lg font-semibold text-zinc-900 dark:text-zinc-50 mb-2">
          Upgrading local database…
        </h2>
        <p id="database-upgrade-text" className="text-sm text-zinc-600 dark:text-zinc-300 leading-relaxed">
          {BRAND.name} is moving your connections, vault and history to a new database version. This happens once, after an update, and takes a few seconds. Keep this tab open.
        </p>
        <div
          role="progressbar"
          aria-label="Upgrading local database"
          className="mt-5 h-1.5 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800"
        >
          <div className="h-full w-1/3 animate-pulse rounded-full bg-teal-600" />
        </div>
      </div>
    </div>
  );
}

export interface DatabaseUpgradeFailedScreenProps {
  /** Why the upgrade failed, from `LegacyMigrationError.reason`. */
  reason: string;
  /** The underlying error, shown under "Technical detail". */
  detail?: string;
  /** Asks the database worker to try again; the default reloads this tab. */
  onRetry?: () => void;
  /** A retry was sent and no answer has arrived yet. */
  retrying?: boolean;
  /** Records "Start fresh"; the worker then reloads every tab. */
  onStartFresh: () => void;
}

/**
 * Shown when the upgrade failed. Nothing was written to the new database and
 * the old one is untouched, so the choices are to try again or to start with
 * an empty database while the old data stays on this device.
 */
export function DatabaseUpgradeFailedScreen({
  reason,
  detail,
  onRetry = () => window.location.reload(),
  retrying = false,
  onStartFresh,
}: DatabaseUpgradeFailedScreenProps) {
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);

  return (
    <div className={PAGE}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="database-upgrade-failed-title"
        aria-describedby="database-upgrade-failed-text"
        className={CARD}
      >
        <div className="w-12 h-12 rounded-full bg-red-50 dark:bg-red-950/50 flex items-center justify-center mb-4">
          <AlertTriangle size={24} className="text-red-500" aria-hidden="true" />
        </div>
        <h2 id="database-upgrade-failed-title" className="text-lg font-semibold text-zinc-900 dark:text-zinc-50 mb-2">
          The local database could not be upgraded
        </h2>
        <div id="database-upgrade-failed-text" className="space-y-2 text-sm text-zinc-600 dark:text-zinc-300 leading-relaxed">
          <p>{reason}</p>
          <p>
            Your old data stays on this device and is not deleted. Try again, or start fresh with an empty database.
          </p>
        </div>
        {detail && (
          <details className="mt-4 text-xs text-zinc-500 dark:text-zinc-400">
            <summary className="cursor-pointer text-zinc-600 dark:text-zinc-300">Technical detail</summary>
            <p className="mt-2 break-words">{detail}</p>
          </details>
        )}
        {confirming ? (
          <div className="mt-5 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
            <p id="database-upgrade-fresh-confirm">
              {BRAND.name} will start with no connections and no vault. Your old data stays on this device and is not deleted, but {BRAND.name} will not try to upgrade it again.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                aria-describedby="database-upgrade-fresh-confirm"
                disabled={starting}
                onClick={() => {
                  setStarting(true);
                  onStartFresh();
                }}
                className={PRIMARY}
              >
                {starting ? 'Starting fresh…' : 'Start fresh'}
              </button>
              {/* Focus lands on the safe choice, not on the one that cannot be undone. */}
              <button type="button" autoFocus disabled={starting} onClick={() => setConfirming(false)} className={SECONDARY}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-5 flex flex-wrap gap-2">
            <button type="button" autoFocus disabled={retrying} onClick={onRetry} className={PRIMARY}>
              {retrying ? 'Retrying…' : 'Retry'}
            </button>
            <button type="button" disabled={retrying} onClick={() => setConfirming(true)} className={SECONDARY}>
              Start fresh…
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
