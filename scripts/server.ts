/**
 * Galiot app server — provider-neutral.
 *
 * Serves the built SPA and calls S3 from this process. Run it on a host that
 * can reach the bucket. It does not call Cloudflare, Vercel, or any other
 * platform API.
 *
 *   bun run build && bun run server
 *
 * Deployment branding (optional): GALIOT_BRAND_NAME, GALIOT_BRAND_TAGLINE,
 * GALIOT_BRAND_LOGO — see src/server/branding.ts and docs/OPERATIONS.md.
 *
 * Metrics (optional, off by default): GALIOT_METRICS_PORT — see
 * src/server/metrics.ts and docs/OPERATIONS.md.
 */

import { resolve } from 'node:path';
import { handleAppRequest } from '../src/server/api';
import {
  brandedManifest,
  brandingFromEnv,
  injectBranding,
  logoResponseHeaders,
} from '../src/server/branding';
import { linkStoreFromEnv } from '../src/server/links';
import { injectMetricsNotice, METRICS_PATH, metricsPortFromEnv, metricsResponse, ServerMetrics } from '../src/server/metrics';
import { BRANDING_LOGO_PATH, isAppApiPath, SERVER_MAX_REQUEST_BODY_BYTES } from '../src/server/protocol';
import { injectPresets, presetsFromEnv } from '../src/server/presets';
import { proxyListenConfig } from '../src/server/proxy';
import { SessionRateLimiter, sessionRateLimitFromEnv } from '../src/server/rateLimit';
import { headersForPath } from '../src/server/securityHeaders';
import { SessionStore } from '../src/server/sessions';
import { CompressedAssets, contentTypeFor, isCompressible, pickEncoding, resolveStaticPath } from '../src/server/static';
import { proxyTargetPolicyFromEnv } from '../src/server/target';
import { s3UpstreamFromEnv } from '../src/server/upstream';

const { hostname, port, gate, open, origins } = proxyListenConfig();
const metricsPort = metricsPortFromEnv(process.env, port);
// Undefined when metrics are off: then nothing is counted.
const metrics = metricsPort === null ? undefined : new ServerMetrics();
const sessions = new SessionStore();
const sessionRateLimit = sessionRateLimitFromEnv();
const sessionRateLimiter = sessionRateLimit > 0 ? new SessionRateLimiter(sessionRateLimit) : undefined;
const targetPolicy = proxyTargetPolicyFromEnv();
const forward = s3UpstreamFromEnv();
// A bad GALIOT_REDIS_URL fails fast. An unreachable Redis does not: the app
// keeps working and only share and upload links answer 503 until it is back.
const linkStore = linkStoreFromEnv();
const links = linkStore.links;
const root = resolve(import.meta.dir, '../dist');

// Branding is read once at startup; a bad logo path fails fast, like a missing
// gate. The shell and manifest are pre-rendered so requests stay cheap.
const branding = brandingFromEnv();
const presets = presetsFromEnv(process.env, targetPolicy);
const indexFile = Bun.file(resolve(root, 'index.html'));
const deployedShell = (await indexFile.exists())
  ? injectPresets(injectBranding(await indexFile.text(), branding), presets)
  : null;
const shellHtml = deployedShell !== null && metrics ? injectMetricsNotice(deployedShell) : deployedShell;
const manifestFile = Bun.file(resolve(root, 'manifest.webmanifest'));
const manifestJson = (await manifestFile.exists())
  ? brandedManifest(await manifestFile.text(), branding)
  : null;

const compressed = new CompressedAssets();

/** Static headers for a plain-text answer, with HSTS only on HTTPS requests. */
function plainHeaders(url: URL, request: Request): Headers {
  const headers = new Headers(headersForPath(url.pathname));
  headers.set('content-type', 'text/plain; charset=utf-8');
  if (url.protocol !== 'https:' && request.headers.get('x-forwarded-proto') !== 'https') {
    headers.delete('strict-transport-security');
  }
  return headers;
}

const server = Bun.serve({
  hostname,
  port,
  development: false,
  maxRequestBodySize: SERVER_MAX_REQUEST_BODY_BYTES,
  error(error) {
    console.error('Unhandled server error:', error);
    return new Response('Internal Server Error', {
      status: 500,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' },
    });
  },
  async fetch(request) {
    const url = new URL(request.url);
    if (isAppApiPath(url.pathname)) {
      return handleAppRequest(request, {
        expectedToken: gate, open, listenerPort: port, listenerHost: hostname, publicOrigins: origins, targetPolicy, forward, links, sessions, sessionRateLimiter, metrics,
      });
    }

    // Deployment logo: same-origin bytes read at startup, sandboxed so an
    // operator SVG opened as a document cannot run scripts.
    if (url.pathname === BRANDING_LOGO_PATH && branding.logo) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method not allowed', { status: 405, headers: plainHeaders(url, request) });
      }
      return new Response(request.method === 'HEAD' ? null : branding.logo.bytes, {
        headers: logoResponseHeaders(branding.logo.contentType),
      });
    }

    if (url.pathname === '/manifest.webmanifest' && manifestJson !== null) {
      const headers = new Headers(headersForPath(url.pathname));
      headers.set('content-type', 'application/manifest+json');
      return new Response(request.method === 'HEAD' ? null : manifestJson, { headers });
    }

    const filePath = resolveStaticPath(root, url.pathname);
    if (!filePath) return new Response('Not found', { status: 404, headers: plainHeaders(url, request) });

    // The shell carries the injected brand (title, favicon, JSON meta tag).
    if (shellHtml !== null && filePath === resolve(root, 'index.html')) {
      const headers = new Headers(headersForPath(url.pathname));
      headers.set('content-type', 'text/html; charset=utf-8');
      if (url.protocol !== 'https:' && request.headers.get('x-forwarded-proto') !== 'https') {
        headers.delete('strict-transport-security');
      }
      return new Response(request.method === 'HEAD' ? null : shellHtml, { headers });
    }

    const file = Bun.file(filePath);
    if (!(await file.exists())) return new Response('Not found', { status: 404, headers: plainHeaders(url, request) });

    const headers = new Headers(headersForPath(url.pathname));
    if (!headers.has('content-type')) headers.set('content-type', contentTypeFor(filePath));
    // HSTS on plain HTTP pins the browser to HTTPS for this host, including loopback.
    if (url.protocol !== 'https:' && request.headers.get('x-forwarded-proto') !== 'https') {
      headers.delete('strict-transport-security');
    }
    // Hashed assets (PGlite's WASM and data are ~16 MB) go out compressed.
    // A Range request gets the plain file, whose byte offsets it names.
    const encoding = pickEncoding(request.headers.get('accept-encoding'));
    if (url.pathname.startsWith('/assets/') && isCompressible(filePath) && !request.headers.has('range')) {
      headers.set('vary', 'accept-encoding');
      if (encoding) {
        const body = await compressed.get(filePath, encoding, () => file.arrayBuffer());
        headers.set('content-encoding', encoding);
        headers.set('content-length', String(body.byteLength));
        return new Response(request.method === 'HEAD' ? null : body, { headers });
      }
    }
    return new Response(file, { headers });
  },
});

// The totals have their own port, so an ingress or a user of the app cannot
// reach them. It has no gate: keep it private.
const metricsServer = metrics && metricsPort !== null
  ? Bun.serve({
      hostname,
      port: metricsPort,
      development: false,
      fetch: request => metricsResponse(request, metrics, sessions),
    })
  : undefined;

const gateLabel = gate ? 'required' : open ? 'open bind' : 'not required on loopback';
const brandLabel = branding.name === 'Galiot' && !branding.logo
  ? 'default (Galiot)'
  : `custom — ${branding.name}${branding.logo ? ' + logo' : ''}`;

console.log(`
Galiot server listening on http://${server.hostname}:${server.port}

  Static files: ${root}
  S3 API:       /api/s3
  Access gate:  ${gateLabel}
  Branding:     ${brandLabel}
  Preset endpoint: ${presets.endpoint || 'none'}
  Share links:  ${linkStore.label}
  Metrics:      ${metricsServer ? `http://${metricsServer.hostname}:${metricsServer.port}${METRICS_PATH} (no password; keep this port private)` : 'off'}

This process signs S3 requests and opens the connection. The machine running
it must be able to reach the bucket. Credentials stay in memory for the session.
`);

linkStore.check?.().then(
  () => console.log('Share links: Redis is reachable.'),
  () => console.warn('Share links: Redis is not reachable. Share and upload links answer 503 until it is.'),
);

// As PID 1 in the container, default-action signals are ignored by the kernel:
// without handlers every pod termination waits out the grace period and then
// SIGKILLs in-flight transfers. Drain explicitly instead.
let stopping = false;
function gracefulStop(): void {
  if (stopping) return;
  stopping = true;
  void metricsServer?.stop(true);
  server.stop(false); // finish in-flight requests, refuse new ones
  setTimeout(() => process.exit(0), 5_000).unref();
}
process.on('SIGTERM', gracefulStop);
process.on('SIGINT', gracefulStop);
