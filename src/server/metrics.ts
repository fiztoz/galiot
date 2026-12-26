/**
 * Opt-in usage totals for the operator's own Prometheus.
 *
 * Off unless GALIOT_METRICS_PORT is set. Then this process counts file bytes
 * and sessions in memory and answers GET /metrics on that separate port. The
 * app's own port never serves them. Nothing is sent anywhere, and no label can
 * name a person, connection, bucket, key or address: every label value is one
 * of the fixed words below.
 */

import { METRICS_META_NAME } from './protocol.ts';
import type { SessionStore } from './sessions.ts';

export const METRICS_PORT_ENV = 'GALIOT_METRICS_PORT';
export const METRICS_PATH = '/metrics';

const DIRECTIONS = ['download', 'upload'] as const;
/** `app` is someone using Galiot; `link` is a share or upload link, whose visitors open no session. */
const VIAS = ['app', 'link'] as const;

export type TransferDirection = (typeof DIRECTIONS)[number];
export type TransferVia = (typeof VIAS)[number];

/**
 * The metrics port, or null when metrics are off. Anything but a usable port,
 * or the app's own port, refuses to start.
 */
export function metricsPortFromEnv(env: NodeJS.ProcessEnv, appPort: number): number | null {
  const raw = env[METRICS_PORT_ENV]?.trim();
  if (raw === undefined || raw === '') return null;
  const port = Number(raw);
  if (!/^[0-9]+$/.test(raw) || port < 1 || port > 65_535) {
    throw new Error(`${METRICS_PORT_ENV} must be a port number from 1 to 65535. Leave it unset to keep metrics off.`);
  }
  if (port === appPort) {
    throw new Error(`${METRICS_PORT_ENV} must differ from the app's own port (${appPort}), so users of the app cannot read the metrics.`);
  }
  return port;
}

/** Totals since this process started. Prometheus keeps the history. */
export class ServerMetrics {
  private sessionsOpened = 0;
  private readonly bytes: Record<TransferDirection, Record<TransferVia, number>> = {
    download: { app: 0, link: 0 },
    upload: { app: 0, link: 0 },
  };

  sessionOpened(): void {
    this.sessionsOpened++;
  }

  addBytes(direction: TransferDirection, via: TransferVia, count: number): void {
    this.bytes[direction][via] += count;
  }

  /** Prometheus text exposition format, version 0.0.4. */
  render(sessions: SessionStore): string {
    const lines = [
      '# HELP galiot_active_sessions S3 sessions open now, meaning used in the last 15 minutes.',
      '# TYPE galiot_active_sessions gauge',
      `galiot_active_sessions ${sessions.activeCount()}`,
      '# HELP galiot_active_sessions_limit Sessions this server process holds before it refuses new ones.',
      '# TYPE galiot_active_sessions_limit gauge',
      `galiot_active_sessions_limit ${sessions.limit}`,
      '# HELP galiot_sessions_opened_total S3 sessions opened since this process started.',
      '# TYPE galiot_sessions_opened_total counter',
      `galiot_sessions_opened_total ${this.sessionsOpened}`,
      '# HELP galiot_object_bytes_total File bytes that passed through this server.',
      '# TYPE galiot_object_bytes_total counter',
    ];
    // Every series exists from the start: Prometheus cannot see an increase
    // from a series that first appears with a value.
    for (const direction of DIRECTIONS) {
      for (const via of VIAS) {
        lines.push(`galiot_object_bytes_total{direction="${direction}",via="${via}"} ${this.bytes[direction][via]}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }
}

/** Answers GET and HEAD /metrics and nothing else. For the metrics port only. */
export function metricsResponse(request: Request, metrics: ServerMetrics, sessions: SessionStore): Response {
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
  const plain = { ...headers, 'content-type': 'text/plain; charset=utf-8' };
  if (new URL(request.url).pathname !== METRICS_PATH) return new Response('Not found\n', { status: 404, headers: plain });
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method not allowed\n', { status: 405, headers: { ...plain, allow: 'GET, HEAD' } });
  }
  return new Response(request.method === 'HEAD' ? null : metrics.render(sessions), {
    headers: { ...headers, 'content-type': 'text/plain; version=0.0.4; charset=utf-8' },
  });
}

/** Passes a body through unchanged and reports each chunk as the reader takes it. */
export function countedDownload(
  body: ReadableStream<Uint8Array>,
  onBytes: (count: number) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      onBytes(value.byteLength);
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
    // Nothing is read ahead, so a cancelled download counts only what was taken.
  }, { highWaterMark: 0 });
}

/**
 * Tells the app that metrics are on, so it can show its users a notice. The
 * shell is untouched when they are off.
 */
export function injectMetricsNotice(html: string): string {
  if (!html.includes('</head>')) throw new Error('index.html has no </head> for the metrics notice.');
  return html.replace('</head>', () => `  <meta name="${METRICS_META_NAME}" content="on" />\n  </head>`);
}
