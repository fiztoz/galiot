/**
 * Whether the operator turned on usage metrics for this server.
 *
 * The self-hosted server adds a meta tag to the shell when it counts traffic
 * and sessions (src/server/metrics.ts); this module reads it at boot, so the
 * app can tell its users. Users cannot read the server's settings, so they
 * would not know otherwise. No tag — metrics off, dev server, workers, tests —
 * means no notice.
 */

import { METRICS_META_NAME } from './server/protocol';

export function readServerMetricsOn(): boolean {
  if (typeof document === 'undefined') return false;
  return document.querySelector(`meta[name="${METRICS_META_NAME}"]`)?.getAttribute('content') === 'on';
}

export const SERVER_METRICS_ON: boolean = readServerMetricsOn();
