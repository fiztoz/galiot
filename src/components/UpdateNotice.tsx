import { useEffect, useRef, useState } from 'react';
import { canReloadApp } from '../lib/appReload';
import { assertNoPendingHandoffs, PendingHandoffError } from '../transfer/stagingLifetime';

const BUILD = /^[a-f0-9]{64}$/;
const INTERVAL = 5 * 60_000;
const THROTTLE = 30_000;
const PROBE_TIMEOUT = 10_000;

/** Check without starting the transfer worker or opening the database. */
export async function transfersAreActive(locks: LockManager | undefined): Promise<boolean> {
  if (!locks?.query) throw new Error('Transfer status is unavailable');
  const snapshot = await locks.query();
  return (snapshot.held ?? []).some(({ name }) =>
    name?.startsWith('galiot-task-owner-') || /^galiot-task-[a-f0-9-]+$/i.test(name ?? ''),
  );
}

export function UpdateNotice() {
  const [updateBuild, setUpdateBuild] = useState<string | null>(null);
  const [dismissedBuild, setDismissedBuild] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [warning, setWarning] = useState('');
  const refreshAttempt = useRef<symbol | null>(null);

  useEffect(() => {
    const build = document.querySelector<HTMLMetaElement>('meta[name="galiot-build"]')?.content;
    if (!build || !BUILD.test(build)) return;
    let pending: { controller: AbortController; timeout: number } | undefined;
    let lastCheck = -Infinity;
    const check = async () => {
      if (document.visibilityState === 'hidden' || pending || Date.now() - lastCheck < THROTTLE) return;
      lastCheck = Date.now();
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), PROBE_TIMEOUT);
      pending = { controller, timeout };
      try {
        const response = await fetch('/app-version.json', {
          cache: 'no-store', referrerPolicy: 'no-referrer', credentials: 'same-origin', redirect: 'error', signal: controller.signal,
        });
        const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
        if (controller.signal.aborted || !response.ok || mime !== 'application/json') return;
        const data: unknown = await response.json();
        if (controller.signal.aborted || !data || typeof data !== 'object' || !('build' in data) ||
            typeof data.build !== 'string' || !BUILD.test(data.build)) return;
        if (data.build === build) {
          setUpdateBuild(null);
          setDismissedBuild(null);
          setWarning('');
          refreshAttempt.current = null;
          setChecking(false);
        } else {
          setUpdateBuild(data.build);
        }
      } catch {
        // Offline, aborted, and malformed responses leave the current notice unchanged.
      } finally {
        window.clearTimeout(timeout);
        pending = undefined;
      }
    };
    const onVisible = () => { void check(); };
    void check();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    const timer = window.setInterval(onVisible, INTERVAL);
    return () => {
      if (pending) {
        window.clearTimeout(pending.timeout);
        pending.controller.abort();
      }
      refreshAttempt.current = null;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  const refresh = async () => {
    if (refreshAttempt.current) return;
    const attempt = Symbol();
    refreshAttempt.current = attempt;
    setChecking(true);
    setWarning('');
    try {
      const active = await transfersAreActive(navigator.locks);
      if (refreshAttempt.current !== attempt) return;
      if (active) {
        setWarning('Pause or finish active transfers before refreshing. Save any editor changes.');
        return;
      }
      if (!canReloadApp()) {
        setWarning('Save or discard unsaved editor changes and wait for any save to finish, then try again.');
        return;
      }
      try {
        assertNoPendingHandoffs();
      } catch (error) {
        // If storage cannot be read, no handoff deadline can have been armed either.
        if (error instanceof PendingHandoffError) {
          setWarning('A download is still being handed to the browser. Try again in a few seconds.');
          return;
        }
      }
      // Native beforeunload handlers still get their normal opportunity to warn.
      window.location.reload();
    } catch {
      if (refreshAttempt.current === attempt) {
        setWarning('Cannot verify transfer status. Pause or finish transfers and save editor changes before manually refreshing.');
      }
    } finally {
      if (refreshAttempt.current === attempt) {
        refreshAttempt.current = null;
        setChecking(false);
      }
    }
  };

  if (!updateBuild || updateBuild === dismissedBuild) return null;
  return (
    <aside aria-label="Application update" className="fixed bottom-3 right-3 left-3 sm:left-auto z-50 max-w-sm rounded-lg border border-teal-600 bg-white p-3 text-zinc-900 shadow-lg dark:bg-zinc-900 dark:text-zinc-50">
      <p role="status" className="text-sm font-semibold">Update available</p>
      <p className="mt-1 text-xs">Save editor changes and pause or finish transfers before refreshing.</p>
      {warning && <p role="alert" className="mt-1 text-xs">{warning}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" disabled={checking} onClick={() => void refresh()} className="rounded bg-teal-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-teal-800 disabled:opacity-50">
          Refresh to update
        </button>
        <button type="button" onClick={() => {
          refreshAttempt.current = null;
          setChecking(false);
          setWarning('');
          setDismissedBuild(updateBuild);
        }} className="rounded px-3 py-1.5 text-xs font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800">
          Dismiss
        </button>
      </div>
    </aside>
  );
}
