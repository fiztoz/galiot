import { RefreshCw } from 'lucide-react';
import { BRAND } from '../branding';

/**
 * Shown when another Galiot tab, usually of a different build, owns the shared
 * local database. Nothing here can be fixed from this tab: the other tabs have
 * to be closed or reloaded, then this one.
 *
 * `onReload` replaces the plain page reload. App passes the upgrade retry when
 * the cause is the old database held by another tab, because reloading a tab
 * that is not the database leader does not retry anything.
 */
export function BuildMismatchScreen({ onReload = () => window.location.reload() }: { onReload?: () => void } = {}) {
  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 flex flex-col items-center justify-center p-6">
      <div
        role="alert"
        aria-labelledby="build-mismatch-title"
        className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-8 max-w-md w-full shadow-sm"
      >
        <div className="w-12 h-12 rounded-full bg-amber-50 dark:bg-amber-950/50 flex items-center justify-center mb-4">
          <RefreshCw size={24} className="text-amber-600" aria-hidden="true" />
        </div>
        <h2 id="build-mismatch-title" className="text-lg font-semibold text-zinc-900 dark:text-zinc-50 mb-2">
          Update in progress
        </h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-300 leading-relaxed">
          {BRAND.name} was updated in another tab. Close or reload your other {BRAND.name} tabs, then reload this one.
        </p>
        <button
          type="button"
          onClick={onReload}
          className="mt-5 inline-flex items-center rounded-lg bg-teal-600 px-3 py-2 text-sm font-medium text-white hover:bg-teal-700"
        >
          Reload
        </button>
      </div>
    </div>
  );
}
