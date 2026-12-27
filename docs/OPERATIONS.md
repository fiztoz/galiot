# Running Galiot

> Operator guide. Galiot is self-hosted: the server signs every S3 request and
> opens the connection. The browser only talks to that server.

---

For the browser’s **Refresh to update** prompt, first-rollout limitations, and cache policy, see [Application updates](./APP_UPDATES.md).

## Before upgrading: deletion of the old local database

After a successful migration, Galiot deletes the old local database (the
PostgreSQL 18 database used by Galiot before 0.7) on the next load. It deletes
only the copy that was migrated, and only once. If the user chose "Start fresh",
the unmigrated database stays. The same cleanup removes unfinished OPFS
directories left by Safari 0.6.x builds, which hold no data.

Galiot keeps the old database when it was used again after the migration, for
example because you rolled the server back to 0.6 for a while, or when it cannot
tell. The migration runs only once, so changes made there do not appear in newer
versions. To see them again, go back to the 0.6 build. An old database that is
kept stays in that browser until the user clears the site's data.

Close every other Galiot tab before updating. Changes made in an old tab after
the migration are not copied. Those made within a minute of it can be deleted
with the old database.

**Warning:** this deletion is permanent. Users who downgrade to a build before
0.7 after this cleanup will lose their old local data. See
[stack decision §52](./STACK_DECISION.md).

## Before upgrading: private S3 origins

Private S3 endpoints now require explicit operator approval. Before upgrading,
set `GALIOT_S3_PRIVATE_ORIGINS` to the comma-separated **exact origins**
(scheme, hostname, and port) of the private endpoints in use, for example
`https://s3.example.com:9021`. Unlisted private endpoints are denied. Do not
include paths, credentials, or wildcards. An entry covers that exact origin,
plus the virtual-hosted bucket host `<bucket>.<host>` (same scheme and port)
for buckets without dots in their name. A bucket name with dots, or a host
with more than one extra label, is not covered. This approval does not permit
metadata or link-local addresses. Review the endpoint policy below before
restarting the server.

A private `GALIOT_PRESET_ENDPOINT` must also be approved. Presets are checked
at startup; an invalid endpoint or an unapproved private IP literal prevents
startup. Hostname DNS is checked when connecting, so an unapproved hostname
that resolves privately fails then. Presets only pre-fill new forms; they do not
change saved connections or drafts.

For Helm, configure the same environment variable using `extraEnv` and, if
needed, `preset.endpoint`, `preset.region`, and `preset.pathStyle`:

```yaml
extraEnv:
  - name: GALIOT_S3_PRIVATE_ORIGINS
    value: https://s3.example.com:9021
preset:
  endpoint: https://s3.example.com:9021
  region: us-east-1
  pathStyle: true
```

---

## 1. What you are running

One Bun process serves the web app and the S3 API on the same origin. There is
no platform function, no Cloudflare Worker, no Vercel deploy step. A static file
host cannot run Galiot, because nothing would call S3.

```bash
bun install
bun run dev                      # development, http://127.0.0.1:5173
bun run build && bun run server  # production, serves dist/ and /api/s3
```

Container: build the `Dockerfile`, run it with `GALIOT_HOST=0.0.0.0` (already set
in the image) and a gate (below). The image carries a HEALTHCHECK against
`/api/health`. Its build context allowlists application inputs, including each
published asset in `public/`. The runtime stage copies the built SPA, bundled
server and license. [Docker build contexts](https://docs.docker.com/build/concepts/context/#dockerignore-files)
· [Multi-stage builds](https://docs.docker.com/build/building/multi-stage/)

Prebuilt images are published to GHCR on version tags
(`ghcr.io/fiztoz/galiot`). Select a release version, inspect its manifest, and
compare the displayed digest with the digest for that package version in GHCR:

```bash
export GALIOT_VERSION='0.5.0' # replace with the release you selected
docker buildx imagetools inspect "ghcr.io/fiztoz/galiot:${GALIOT_VERSION}"
```

Record the reviewed `sha256:...` manifest digest in deployment configuration;
do not resolve `latest` during startup. The example Compose file requires the
digest and has no mutable fallback:

```bash
export GALIOT_IMAGE_DIGEST='sha256:replace-with-the-reviewed-64-hex-digest'
export GALIOT_GATE="$(openssl rand -hex 24)"
docker compose -f deploy/compose.example.yml config --images
docker compose -f deploy/compose.example.yml up -d
```

Keep the reviewed digest with the deployment configuration and review each
digest change with its release update. Docker documents both
[manifest inspection](https://docs.docker.com/reference/cli/docker/buildx/imagetools/inspect/)
and [digest-pinned image references](https://docs.docker.com/dhi/core-concepts/digests/);
Compose's [required-value interpolation](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/#required-value)
stops before pulling when `GALIOT_IMAGE_DIGEST` is absent. To build reviewed
source locally instead, replace the Compose `image` entry with `build: ..`.

There is no server-side state and no volume: credentials live in each user's
browser vault; server sessions are memory-only.

| Variable | Meaning |
|---|---|
| `GALIOT_HOST` | Listen address. Default `127.0.0.1`. |
| `GALIOT_PORT` | Listen port. Default `8788`. |
| `GALIOT_PROXY_TOKEN` / `GALIOT_GATE` | Access gate for a non-loopback bind. Not an S3 key. |
| `GALIOT_PROXY_OPEN` / `GALIOT_GATE_OPEN` | Set to `1` to accept an unauthenticated public bind. Only if you understand what that exposes. |
| `GALIOT_PUBLIC_ORIGINS` | Comma-separated browser origins for gate-free controls behind a reverse proxy, e.g. `https://galiot.example.com`. Preserve the public Host header. Requires `GALIOT_GATE`, or `GALIOT_GATE_OPEN=1` when the reverse proxy itself authenticates every request; without either the server refuses to start. Direct connections to loopback, or to an IP address on an explicitly open listener, work without this setting. |
| `GALIOT_S3_PRIVATE_ORIGINS` | Comma-separated exact HTTP(S) S3 origins allowed to resolve to loopback, RFC1918, carrier-grade NAT, or IPv6 ULA addresses, e.g. `https://s3.example.com:9021`. An entry also covers the virtual-hosted bucket host `<bucket>.<host>` for buckets without dots. Unset denies those address classes. Paths, wildcards, and credentials are invalid. |
| `GALIOT_INSECURE_S3_ORIGINS` | Optional comma-separated list of exact HTTPS S3 origins for which the server skips certificate verification, e.g. `https://s3.example.com:9021`. Unset by default; prefer `NODE_EXTRA_CA_CERTS`. |
| `GALIOT_HSTS_INCLUDE_SUBDOMAINS` | Set to `1` to add `includeSubDomains` to the HSTS header on HTTPS responses. Off by default; it pins every subdomain of the host to HTTPS. |
| `GALIOT_HSTS_PRELOAD` | Set to `1` to add `preload` to the HSTS header. Needs `GALIOT_HSTS_INCLUDE_SUBDOMAINS=1`; ignored otherwise. Off by default. |
| `GALIOT_BRAND_NAME` | White-label display name, max 64 characters. Default `Galiot`. |
| `GALIOT_BRAND_TAGLINE` | Tagline beneath the brand name in the header and after the name in the browser title, max 96 characters. Unset keeps `The Agile Cloud Explorer`; an empty string removes it. |
| `GALIOT_BRAND_LOGO` | Path to a logo image file (svg, png, jpg, jpeg, webp, gif, ico; ≤1 MiB), served same-origin at `/branding/logo`. |
| `GALIOT_PRESET_ENDPOINT` | Pre-fills the endpoint field for new connections, e.g. `https://s3.example.com`. Screened at startup like a live target. |
| `GALIOT_PRESET_REGION` | Pre-fills the region field. Empty keeps `us-east-1`. |
| `GALIOT_PRESET_PATH_STYLE` | New connections use path-style addressing. `0` starts them virtual-hosted instead. |
| `GALIOT_S3_CONDITIONS` | JSON map of private gateway bucket URLs to verified conditional operations. See below. |
| `GALIOT_REDIS_URL` | Optional `redis://`, `rediss://`, `valkey://` or `valkeys://` URL (Redis or Valkey 6.2+, one instance). Stores through-server share and upload links so every replica serves them and they survive restarts. Redis holds sealed records only, never S3 credentials. Unset keeps links in this process's memory. Needs `GALIOT_LINK_KEY`. A malformed value refuses startup; an unreachable Redis does not, and only links answer 503. |
| `GALIOT_LINK_KEY` | Required with `GALIOT_REDIS_URL`: a secret of at least 32 characters (`openssl rand -base64 32`), the same on every replica, never stored in Redis. It is mixed into every link record, so the Redis contents alone neither open a link nor create one that Galiot serves. Changing it ends every live link. Without Redis, each process makes its own. |
| `GALIOT_SESSION_RATE_LIMIT` | New S3 sessions this server process opens per minute, as a token bucket (a burst of this many, then a steady refill). Default `50`. `0` turns the limit off. Over the limit, opening a session answers 429 with `Retry-After`. Any other value refuses startup. The count is per process, so with N replicas the cluster-wide ceiling is N times this. The chart sets it from `rateLimit.sessionsPerMinute`. |
| `GALIOT_METRICS_PORT` | Off by default. A port, e.g. `9464`, on which this server answers `/metrics` with usage totals for your own Prometheus. It has no password, so keep it private. An invalid port, or the app's own port, refuses startup. See [Metrics (opt-in)](#metrics-opt-in). The chart sets it from `metrics.enabled` and `metrics.port`. |

A non-loopback bind refuses to start without a gate. On loopback no gate is
needed for direct local connections. A request that carries `Forwarded`,
`X-Forwarded-For`, `X-Forwarded-Host` or `X-Real-IP` came through a proxy, so it
is refused on a gate-free loopback listener: a reverse proxy on the same machine
can reach the listener for every client it serves. Set `GALIOT_GATE` when a
reverse proxy sits in front. `GALIOT_PUBLIC_ORIGINS` without a gate is refused at
startup unless `GALIOT_GATE_OPEN=1` states that the proxy authenticates every
request. A session may hold at most 50 preview grants and create at most 50
share or upload links; the process-wide limits still apply.

### Conditional saves and moves

Standard AWS S3 general-purpose buckets on HTTPS service endpoints support saving with the ETag read by the editor and conditionally copying the source for **Rename or move**. [AWS S3 endpoints](https://docs.aws.amazon.com/general/latest/gr/s3.html) · [Conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) · [CopyObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_CopyObject.html)

For a private gateway, turn on **Verify editor saves automatically** when adding or editing a connection. Galiot stores this preference in the local vault database. On a successful bucket listing, the server starts a background check on one random object under `.galiot-editor-check/`. It verifies that PutObject rejects a mismatched ETag, accepts a matching ETag, and returns the expected data, then removes the test object and any versions the gateway reports. It needs permission to create, read, and delete the test object (including its versions if applicable). Retention, versioning, or a dropped connection can leave test data behind. Failed checks leave the editor read-only. Results are cached for ten minutes in the server session; vault lock, session expiration, and server restart discard them. The preference is local and is not transferred when sharing or importing a connection.

The automatic test covers editor saves only. **Copy to** and **Rename or move** require an unused destination key. Galiot sends `If-None-Match: *` on the CopyObject request, or on CompleteMultipartUpload for objects over 5 GiB. For a folder, Galiot checks every mapped destination before copying and applies the condition again as it writes each object. A collision during the copy can leave completed copies at the destination. After every copy succeeds, **Rename or move** reports the copy outcome and retains every source. [CopyObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_CopyObject.html) · [CompleteMultipartUpload](https://docs.aws.amazon.com/AmazonS3/latest/API/API_CompleteMultipartUpload.html) · [Galiot copy implementation](../src/server/api.ts)

On a private gateway, run the server-path integration suite in section 7 on disposable test keys. It reports which operations the gateway enforced. Enable only the operations verified for that exact bucket. For example, a gateway that passes all checks can use the following configuration.

```bash
export GALIOT_S3_CONDITIONS='{"https://s3.example.com/archive/":["put","move","copy-create","multipart-create"]}'
```

Use the exact bucket-root URL including addressing style, gateway path, port and trailing slash. A virtual-hosted bucket at the domain root uses `https://archive.s3.example.com/`. Enable `put` for verified PutObject If-Match. Enable `move` after verifying CopyObject and UploadPartCopy source If-Match and DeleteObject If-Match. Apply the setting to the server process and repeat verification after gateway or proxy changes.

Enable `copy-create` for destination If-None-Match on CopyObject, and `multipart-create` for destination If-None-Match on CompleteMultipartUpload. The existing `put`, `copy`, and `move` settings do not certify either destination check. Connections with custom request headers cannot use URL-based certifications because a header may select another tenant. [Capability checks](../src/s3/client.ts)

Galiot never automatically deletes sources after **Rename or move**. An ETag identifies object content, not an immutable source revision, so a same-byte replacement or metadata-only update can keep the copied ETag. Versioned objects can likewise acquire a later version with the same ETag. Review the current source state or version history before deleting explicitly. [DeleteObject conditions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteObject.html)

Copying an object larger than 5 GiB uses multiple requests. For mutable source versions, `copy` enables multipart copies after the gateway has demonstrated copy-source precondition enforcement. The `move` setting includes this capability. An immutable version ID also allows Galiot to read every part from the same revision.

### Custom name and logo (white-label)

A deployment can carry its own name and logo without rebuilding the image.
The server injects the brand into the page title, favicon, PWA manifest and
UI at startup. Restart the process (or roll the pods) to apply changes.

```bash
GALIOT_BRAND_NAME="Acme Explorer" \
GALIOT_BRAND_TAGLINE="Company object storage" \
GALIOT_BRAND_LOGO=/etc/galiot/logo.svg \
bun run server
```

With Helm, set `branding.name`, `branding.tagline`, and either an inline
`branding.logo.svg` or `branding.logo.existingConfigMap`:

```bash
kubectl create configmap acme-logo --from-file=logo.png=./logo.png
helm install galiot deploy/helm/galiot \
  --set gate.value="$(openssl rand -hex 24)" \
  --set branding.name="Acme Explorer" \
  --set branding.logo.existingConfigMap=acme-logo \
  --set branding.logo.key=logo.png
```

- Nothing set means the default Galiot look, unchanged.
- An unreadable, empty, oversized, or wrong-type logo file refuses startup —
  a typo surfaces immediately instead of serving a broken brand.
- An operator-supplied SVG is served with a sandbox CSP, so opening it
  directly as a page cannot run scripts.
- The dev server (`bun run dev`) always shows the default brand; branding is
  applied by the self-hosted server.

### Preset connection defaults

A company deployment can pre-fill the **Add connection** form with its own S3
endpoint, so users start from the corporate gateway instead of an empty field:

```bash
GALIOT_PRESET_ENDPOINT="https://s3.example.com" \
GALIOT_PRESET_REGION="eu-central-1" \
GALIOT_PRESET_PATH_STYLE=1 \
bun run server
```

With Helm: `--set preset.endpoint=https://s3.example.com`
`--set preset.region=eu-central-1` `--set preset.pathStyle=true`.

- Path-style is already the default for new connections, so `GALIOT_PRESET_PATH_STYLE=1`
  and `preset.pathStyle=true` are optional. Set `0` or `false` for a provider that
  accepts the bucket only in the hostname.
- Presets are a convenience, not a policy: every field stays editable, and
  presets never contain credentials. Users still bring their own keys.
- The endpoint is screened at startup with the same rules as a live
  connection target (absolute http/https URL, no embedded credentials, and the
  outbound address policy). A private preset must also be listed in
  `GALIOT_S3_PRIVATE_ORIGINS`. Invalid presets and unapproved private IP
  literals refuse startup; hostname addresses are checked on connection.
- Existing connections and user drafts are never overwritten; presets apply
  to new connection forms only.

### Metrics (opt-in)

Galiot can count its own usage for a Prometheus and Grafana that you run. It is
off by default, reports to nobody else, and never opens a connection for it:
your Prometheus reads the totals from a separate port.

```bash
GALIOT_METRICS_PORT=9464 bun run server
curl http://127.0.0.1:9464/metrics
```

The startup log shows the address, or `Metrics: off`. While it is off, nothing
is counted and no extra port opens. The dev server (`bun run dev`) has no metrics.

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `galiot_active_sessions` | gauge | none | S3 sessions open now, meaning used in the last 15 minutes |
| `galiot_active_sessions_limit` | gauge | none | Sessions one server process holds before it refuses new ones (200) |
| `galiot_sessions_opened_total` | counter | none | Sessions opened since the process started |
| `galiot_object_bytes_total` | counter | `direction`, `via` | File bytes that passed through the server |

- `direction` is `download` or `upload`. Downloads include previews and files
  opened in the editor. A cancelled one counts what the server had sent by then,
  which can be a few MB more than arrived. Uploads count once S3 accepts them.
- `via` is `app` for people using Galiot, or `link` for share and upload links,
  whose visitors open no session.
- **An active session is not a person.** It is one connection from one browser
  tab. One tab opens a session for each connection it uses, and transfers open
  another. Locking the vault ends a tab's sessions; closing the tab does not, so
  they expire after 15 minutes. Someone who makes no request for 15 minutes is
  not counted. Read it as load.
- **Not counted:** "Direct S3" links, which never touch the server; copies,
  renames and version restores, which happen inside S3; folder listings,
  searches and Galiot's own app files. The totals do not match an S3 bill or a
  network bill.

**Keep the port private.** It answers `/metrics` and nothing else, without a
password, on the same address as the app (`GALIOT_HOST`). The app's own port
never serves the metrics. On a machine whose `GALIOT_HOST` is open to the
network, limit the port with a firewall. With Docker Compose, do not publish it.

**Prometheus.** Read every server process itself, not a load balancer in front
of them: each one holds its own totals.

```yaml
scrape_configs:
  - job_name: galiot
    static_configs:
      - targets: ["galiot:9464"]
```

On Kubernetes the chart does this with `metrics.enabled` and
`metrics.podMonitor.enabled`: see the
[chart README](../deploy/helm/galiot/README.md#metrics-for-your-own-prometheus).

**Grafana.** Import [`deploy/grafana/galiot.json`](../deploy/grafana/galiot.json)
and pick your Prometheus as its data source. The daily charts are rolling: each
point is the total of the 24 hours before it, so they fill in from the first
reading. The dashboard adds up everything Prometheus reads from Galiot, so add a `job` filter to the queries if you run more than one
deployment. Counters return to zero when a server restarts, so use `increase()`
or `rate()`, as the dashboard does, not the raw counter. The increases are
estimates between readings: close, not exact.

A server that reaches its session limit refuses new sessions. An alert for it:

```yaml
groups:
  - name: galiot
    rules:
      - alert: GaliotSessionsNearLimit
        expr: max(galiot_active_sessions / galiot_active_sessions_limit) > 0.8
        for: 5m
```

**Tell the people who use it.** The totals name nobody, but with two or three
users a chart can show when one of them was working. While metrics are on, the
vault settings show a line that says so. Visitors of share and upload links do
not see it.

### Kubernetes (Helm)

A chart lives at `deploy/helm/galiot`: one Deployment + Service, optional
Ingress, NetworkPolicy, PodDisruptionBudget and PodMonitor. Install with a gate — the
server refuses a non-loopback bind without one, and the chart fails the render
the same way:

```bash
helm install galiot deploy/helm/galiot \
  --set gate.value="$(openssl rand -hex 24)"

# or bring your own Secret (preferred in production):
kubectl create secret generic galiot-gate \
  --from-literal=gate="$(openssl rand -hex 24)"
helm install galiot deploy/helm/galiot --set gate.existingSecret=galiot-gate

kubectl port-forward svc/galiot 8788:8788   # then open http://127.0.0.1:8788
```

Released charts are published to GHCR as OCI artifacts (`chart-v*` tags), so
you can also install without cloning the repo. Set `CHART_VERSION` to the
published chart version you intend to install.

```bash
helm install galiot oci://ghcr.io/fiztoz/charts/galiot --version "$CHART_VERSION" \
  --set gate.value="$(openssl rand -hex 24)"
```

Enter the gate in the app's **Server access** panel. The chart requires a
boolean for `gate.open`. Leave it at `false` when using a token.

- **Schedule downtime for pod replacements.** A revocation has to reach the pod
  that issued the link. With one replica (the default), a `Recreate` rollout
  stops the old pod before starting the new one. The service is unavailable
  until the replacement is ready. Active transfers can be interrupted, and
  stopping the pod ends its sessions and through-server links. Reconnect and
  issue fresh links as needed. Scale capacity with `resources`.
  [Kubernetes Deployment strategies](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#recreate-deployment)
- **Two or more replicas need a link store and pinned browsers.** The chart
  refuses to render more than one replica without both. For the link store,
  set `linkStore.valkey.enabled` (the chart runs one Valkey) or
  `linkStore.redis.existingSecret` (your Redis), so every replica serves every
  share and upload link. For pinning, the chart adds a Gateway API
  `sessionPersistence` cookie to its HTTPRoute, because sessions live in the pod
  that opened them. That field needs the experimental-channel CRDs; with the
  standard channel and Envoy Gateway, set
  `gateway.sessionPersistence.provider: envoyGateway`. With an Ingress, you add the controller's affinity
  annotations and set `ingress.stickySessions`. With neither an Ingress nor a
  gateway, set `service.sessionAffinity: ClientIP` (the Service pins by client
  address) or `externalPinning: true` (your own load balancer pins browsers).
  Rollouts then use `RollingUpdate`. See the chart README, "Two or more replicas".
- **Allow DNS and the S3 endpoint** (§2). Enabling `networkPolicy.enabled`
  creates an ingress-only policy by default. Upgrading removes the old chart's
  allow-all egress rule. Check existing cluster policies for DNS and S3 access.
  To manage outbound traffic in the chart, set `networkPolicy.egress` to a list
  of rules. An empty list grants no outbound access through this policy.
  [Chart example](../deploy/helm/galiot/README.md#networkpolicy) · [Kubernetes NetworkPolicies](https://kubernetes.io/docs/concepts/services-networking/network-policies/)
- **Ingress:** terminate TLS there. The server emits HSTS only when the request
  is HTTPS or carries `X-Forwarded-Proto: https`. Uploads stream through the
  server (up to 1 GiB per object), so raise the proxy body limit — for nginx:
  `nginx.ingress.kubernetes.io/proxy-body-size: "0"`.
- **Gateway API:** instead of (or alongside) Ingress, set `gateway.enabled=true`
  with `gateway.parentRefs` naming your Gateway; the chart renders an
  `HTTPRoute` (standard-channel CRDs must be installed). Cross-namespace
  attachment needs `gateway.referenceGrant` — the grant is created in the
  Gateway's namespace. TLS lives on the Gateway listener. Details and an
  example: `deploy/helm/galiot/README.md`.
- **Private CAs:** a container does not inherit the node's trust store. Build
  a derived image that installs your CA into its trust store and point
  `image.repository` at it.
- **Probes** use `/api/health`, which needs no gate and never calls S3.
- Pods run as non-root uid 1000 with a read-only root filesystem; the listen
  port must be ≥1024.

Verify the chart offline (lint, render matrix, strict schema checks), or end
to end against the current kubectl context — `--live` installs into a scratch
namespace, proves health + gate over HTTP, runs `helm test`, and tears down:

```bash
bash scripts/helm-check.sh
bash scripts/helm-check.sh --live
```

## 2. The host must reach the bucket

This is the whole point of the architecture, and the most common failure.

- The machine running Galiot must resolve the endpoint's hostname and open a
  TCP connection to its port. A bucket that is only routable from a laptop VPN
  is unreachable from a server that is not on that VPN.
- Public destination addresses are allowed by default. Loopback, RFC1918,
  carrier-grade NAT, and IPv6 ULA addresses require the operator to list the
  endpoint's exact scheme, host, and port in `GALIOT_S3_PRIVATE_ORIGINS`. The
  approval also covers the virtual-hosted bucket host `<bucket>.<host>` for
  buckets without dots, and nothing deeper. The
  exception is evaluated after every DNS resolution, and any unapproved answer
  rejects the whole request.
- Link-local, metadata, multicast, reserved, benchmarking, and documentation
  addresses remain refused even when configured as private origins. This also
  covers IPv4-mapped IPv6 and standard NAT64 representations. Non-HTTP schemes
  and URLs with embedded credentials are refused.
- TLS is verified, including the endpoint hostname. For a private CA or
  self-signed gateway, supply a trusted public PEM certificate with
  [`NODE_EXTRA_CA_CERTS`](https://nodejs.org/api/cli.html#node_extra_ca_certsfile)
  when starting Bun. For Kubernetes, mount it into the Galiot pod using the
  [Helm private CA instructions](../deploy/helm/galiot/README.md#private-cas).
  Do not paste certificates into the connection form.
- **Last resort:** `GALIOT_INSECURE_S3_ORIGINS` skips certificate and hostname
  verification only for the listed outbound HTTPS origins. The connection stays
  encrypted but the server identity is not authenticated: an impostor can read
  or alter traffic. Configure only a gateway you control, remove the exception
  after troubleshooting, and restart Galiot. DNS and address checks still apply;
  this will not fix `SignatureDoesNotMatch`. Do not use a process-wide TLS bypass.
- Most MinIO and on-premises gateways need **path-style addressing** (Advanced
  settings in the connection form). The connection test turns it on
  automatically when the endpoint is an IP address.

If a connection fails, the message says whether the server could not reach the
endpoint or the bucket refused the request. Bucket CORS is not involved in
either case: the browser never calls S3.

## 3. Where credentials live

- At rest: sealed in the browser vault (AES-GCM-256, key derived from your
  master password). The server never stores them.
- In use: the vault worker sends them to your own server once per session. The
  server keeps them in memory, wipes them when the vault locks or the session
  idles out (15 minutes), and never writes them to disk.
- Share and upload links through this server hold no S3 credentials. Each
  holds presigned URLs for its one object, encrypted under a key that only the
  link carries. In-app previews are bound to the session and end with it.
- Whoever runs the server, or a TLS-terminating proxy in front of it, can still
  see the credentials of active sessions: the server needs them to sign, and the
  proxy sees the request that opens a session. Run both on infrastructure you
  trust with the keys, and keep link paths (`/api/s3/media/`,
  `/api/s3/upload/`) out of proxy access logs.
- The access gate is separate from S3 credentials. It protects the server API
  on a public bind; it is not a key and grants nothing in S3.

## 4. Which network each feature uses

| Feature | Network path |
|---|---|
| List, search, folder sizes | Galiot server → S3 |
| Upload, download, resume | browser → Galiot server → S3 |
| Edit and preview (Markdown, image, PDF, audio, video) | browser → Galiot server → S3 |
| Copy, new folder | inside S3 (`CopyObject` / `UploadPartCopy`); bytes never pass through the browser |
| Object versions (list, restore, download, purge) | Galiot server → S3; restore is a server-side copy of the old version onto the key |
| Whole-bucket search | Galiot server walks the bucket (capped at 50,000 keys / 500 matches) |
| Share link, "Through this server" | recipient → Galiot server → S3 |
| Share link, "Direct S3" (presigned) | recipient → S3 directly |
| Upload link, "Through this server" | recipient → Galiot server → S3; one key, byte cap, expiry, revocable |
| Upload link, "Direct S3" (presigned PUT) | recipient → S3 directly |

A server share link works for people who cannot reach S3 themselves, and can be
revoked in the share dialog: the record is deleted and the URL stops working at
once. An issued link holds presigned URLs for its one object, not your keys, so
it survives the operator locking the vault. It dies at its expiry or at
revocation. Without Redis it also dies when the server restarts. With
`GALIOT_REDIS_URL` (and `GALIOT_LINK_KEY`), links live in Redis, survive
restarts, and every replica serves them. Revocation removes the server's record; the presigned URL inside
it never leaves the server, but it stays valid at S3 until its expiry. To cut
off every link at the storage side at once, rotate the access key. A presigned
S3 link cannot be revoked; it stays valid until it expires, and the recipient
must be able to reach the bucket. A link made with temporary (STS) credentials
stops working when they expire.

### Upgrading to encrypted link history

**Before upgrading, close other Galiot tabs and revoke any outstanding server
links you no longer want active from the old share dialog, or wait for them to
expire.** This includes download, upload, and Markdown preview links. If you
already upgraded, restarting the issuing Galiot server clears its in-memory
shares. Direct S3 links are not revoked by Galiot or a server restart; let them
expire, or invalidate the signing credentials at the storage provider if
immediate cutoff is needed.

The upgrade replaces the live history table. Old entries keep metadata such as
object key and expiry, but no URL: they cannot be copied, opened, or used to
revoke a grant. Forgetting an entry is not revocation, and the migration does
not invalidate URLs that were already issued. Newly issued links are stored
encrypted in the vault's local database.

Replacing the table is **not secure erasure**. Older browser profiles, database
backups or exports, storage snapshots, and residual database or browser storage
may still contain the original URLs. Treat those copies as sensitive; protect
or dispose of them under your retention policy. The migration cannot scrub
those copies, and the URLs can remain usable until expiry or invalidation.

### Image previews

Galiot streams images to the browser without transcoding. For named objects with generic S3 metadata, the preview recognizes PNG/APNG, JPEG (including JFIF), GIF, WebP, AVIF, BMP, ICO/CUR, SVG, TIFF, HEIC/HEIF, JPEG 2000 (`.jp2`) and JPEG XL (`.jxl`). Only image requests get this filename-based MIME fallback; downloading does not change the stored object or its metadata. Rendering still depends on the [browser's image decoders](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Formats/Image_types). If decoding fails, use **Download file** to open the original locally.

Use **Previous image** / **Next image** or the left/right arrow keys in the preview to browse recognized images in the current Explorer results. Navigation follows the table order, skips non-images, and stops at either end. Other objects are not fetched in advance.

### Share a rendered Markdown file

Open a Markdown object and choose **Preview** beside **Edit** and **Diff** to
read your current draft. Choose **Save & upload** to publish edits to the bucket.
Recipients see the saved object each time they open the link.

1. Select the file in the explorer and choose **Share → Read → Through this server**.
2. Choose an expiry, leave **Open as Markdown preview** checked, and select
   **Generate preview link**. Copy the link from history.
3. A recipient can open the document in a fresh browser or choose **Download
   original** for the source bytes. Use **Revoke this link now** in history to
   stop subsequent reads and downloads.

The rendered view supports UTF-8 Markdown up to 2 MiB, including files ending
in `.md`, `.markdown`, and `.mdx`. MDX is displayed as Markdown. Clear the
preview checkbox for a regular server read link. **Direct S3** generates a
presigned URL that serves the object using the bucket's response headers.
[Preview implementation](../src/editor/SharedMarkdown.tsx) · [Share controls](../src/components/ShareDialog.tsx)

Upload links through the server accept a single PUT to exactly one key, up to
the byte cap chosen at creation (10 MiB / 100 MiB / 1 GiB), until they expire
or are revoked. The server requires Content-Length and rejects oversized bodies
with 413 before consuming the link. Once it forwards a PUT, an interrupted or
failed upload needs a new link. The recipient can upload directly with
`curl -X PUT --data-binary @file <url>`.

## 5. Limits worth knowing

- Single-request copy is limited to 5 GiB by S3. Larger objects are copied with
  multipart `UploadPartCopy`, still entirely inside S3.
- Copying a folder walks at most 10,000 objects and refuses beyond that. To
  rename or move, copy to an unused destination, review the copy and originals,
  then explicitly delete originals if appropriate. Automatic deletion is not
  available. The legacy rename API copies but returns a failure explaining that
  sources remain, preventing older clients from reporting a successful move.
- The in-browser editor opens text files up to 2 MB. Larger files: download.
- Uploads are multipart with a part ledger, so a paused or interrupted transfer
  resumes from the parts S3 already acknowledged.

### Transfers in multiple tabs

Tabs open on the same Galiot origin in the same browser profile share the transfer drawer, not their vault unlock state. In an unlocked tab you can **Pause** or **Cancel** a task started in another tab. Only the owner executes it. If its tab closes, a surviving tab (or the next tab you open) marks unfinished work **Paused** after the owner releases its locks; it does not restart it automatically. To resume an upload, reselect the original file. A download resumed in another tab cannot reuse the first tab’s local directory handle.

Use HTTPS or localhost and a browser supporting [Web Locks](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API) and [BroadcastChannel](https://developer.mozilla.org/en-US/docs/Web/API/Broadcast_Channel_API). This is local browser coordination, not synchronization between devices or browser profiles. When upgrading from the previous transfer schema, pause active transfers first and reload all Galiot tabs so they run the same build. [Transfer coordination implementation](../src/transfer/ownership.ts) · [Browser verification](../tests/ui/README.md)

### Large folder listings

Opening or refreshing a folder fetches one page of up to 1,000 keys and common prefixes. By default, Explorer waits about five seconds after each successful page commit and then loads one more page in the visible, focused folder tab. The timer stops while navigating, refreshing, editing, or in a dialog, or when offline or the browser reports Data Saver. When the folder is eligible again, it waits a full five seconds. If a next page fails, use **Retry loading more**; Explorer will not retry it automatically. A failed refresh preserves cached rows but does not resume an old cursor.

**Pause auto-load** switches to manual paging across folders and reloads in the same browser when storage is available. Select **Auto-load** to resume, or **Load more** to fetch the next page immediately. Scrolling does not fetch anything. Refresh starts again at page one. Counts, filters, and selection refer to loaded rows, and cached search does not search the entire bucket. A provider may return fewer than 1,000 entries without being finished. If it returns an unusable continuation token or the 20-page safety limit is reached, Explorer labels the listing incomplete rather than treating it as the whole folder.

Schema v11 stores paging progress alongside the local cache. An upgraded cache has no continuation token until its first successful refresh. When upgrading, pause transfers and reload all tabs on the origin so an older build cannot replace a paged cache behind a newer tab. See the [listing implementation](../src/db/objects.ts), [schema](../src/db/schema.sql), and [S3 ListObjectsV2 specification](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html).

## 6. Moving connections between people

Three different tools, three different trust levels:

- **Share connection** (card action): secret-free JSON — endpoint, bucket,
  region and addressing. The sender may opt in to including screened routing
  headers after checking their values. The recipient imports it
  (**Import connection → Shared connection file**) and types their own credentials. A file that contains
  credential fields is refused on import. Several files can be selected
  together: a form opens for each one in turn, and closing a form skips that file.
- **Vault backup / restore** encrypts and authenticates connection settings and
  sealed credentials. Restoring requires the backup's master password. When
  restoring a version 1 backup, review each connection destination before
  confirming. That format stored settings outside the authenticated ciphertext.
- **Import connection → Galeon export**: reads one or more Galeon profile exports and
  seals their credentials into this vault. Each file is imported on its own, and the
  result names any file that failed and why. For connections exported without secrets,
  a prefilled form opens so the user can type the keys.

There is deliberately no "share connection with keys" button: handing someone
a working key is a credential decision, not a convenience feature, and the
vault backup already covers it with a password boundary.

## 7. Verifying against a real S3 server

The unit suites stub the upstream transport. Two live suites run against a real
S3 implementation that validates signatures independently:

```bash
GALIOT_S3_KEY=galiotadmin GALIOT_S3_SECRET="$(openssl rand -hex 16)" ./scripts/live-s3-test.sh
```

It starts Zenko CloudServer (Scality) in a container, then runs the byte-integrity
suite and the server-path suite (sessions, multipart parts, range downloads,
copy/rename, share read and revoke). The credential is generated per run and
never stored.

MinIO is no longer publicly pullable as of 2026-11 (quay.io answers 401, Docker
Hub denies; upstream archived 2026-04-25). `scripts/minio-test.sh` still works
for operators who hold cached MinIO images, and adds the MinIO-quirk protocol
suite.

### Against a real AWS S3 bucket

With the AWS CLI authenticated (`aws configure`, `aws login`, or SSO), run the
same server-path suite against a throwaway bucket. Export the profile's
credentials into your shell with the CLI's `export-credentials` command in
`env-no-export` format and `eval` (it prints nothing), then map the three
exported AWS values onto `GALIOT_S3_KEY`, `GALIOT_S3_SECRET`, and
`GALIOT_S3_STS` using the same indirect-export loop as
`scripts/live-s3-test.sh`. The credential never appears in chat or in a file.

```bash
REGION=us-east-1                      # or your bucket's region
BUCKET=galiot-live-$(openssl rand -hex 4)
aws s3api create-bucket --bucket "$BUCKET" --region "$REGION" \
  $( [ "$REGION" = us-east-1 ] || echo --create-bucket-configuration LocationConstraint=$REGION )

GALIOT_S3_ENDPOINT="https://s3.$REGION.amazonaws.com" \
GALIOT_S3_BUCKET="$BUCKET" \
GALIOT_S3_REGION="$REGION" \
bun run test:minio-server
```

The suite enables versioning on the bucket, so cleanup must remove versions and
delete markers, not just current objects:

```bash
aws s3 rm "s3://$BUCKET" --recursive
for kind in Versions DeleteMarkers; do
  aws s3api list-object-versions --bucket "$BUCKET" \
    --query "$kind[].[Key,VersionId]" --output text |
  while IFS=$'\t' read -r key ver; do
    [ -n "$key" ] && aws s3api delete-object --bucket "$BUCKET" --key "$key" --version-id "$ver"
  done
done
aws s3api delete-bucket --bucket "$BUCKET" --region "$REGION"
```

Expect a few hundred requests at most; cost is negligible, and the bucket is
deleted afterwards. Use a profile whose account you intend to test in.

This procedure was run against real AWS S3 (us-east-1) on 2026-11-17 with
temporary credentials: 26/26 server-path checks passed, and the throwaway
bucket was deleted afterwards. If the key lacks `s3:PutBucketVersioning`, the
versioning checks skip with an explanation rather than failing.

## 8. Provider notes: Dell ECS / ObjectScale

Galiot speaks the S3 protocol, and ECS exposes an S3-compatible API, so ECS
buckets work through the same server path. What to set:

- **Endpoint and port.** Dell's default port table lists S3 on HTTP 9020 and
  HTTPS 9021. Use `https://<ecs-host>:9021` (or your load balancer's port).
- **Path-style addressing: on.** ECS is a path-style vendor; virtual-hosted
  bucket subdomains generally do not resolve. IP endpoints turn it on
  automatically.
- **Namespace.** Only if your gateway requires an explicit namespace for this
  connection, add `x-emc-namespace: <namespace>` under Advanced settings →
  custom headers. If the same connection works without it in another client,
  leave it unset. It is a routing header, not a secret.
- **Region.** Galiot never calls `GetBucketLocation`, which Dell's S3 support
  matrix lists as unsupported. Type the region your ECS namespace signs with
  (commonly `us-east-1`); a wrong region shows up as `SignatureDoesNotMatch`.
- **Older gateways.** ECS-family systems (including ViPR-era ones) may implement
  only ListObjects v1. Galiot detects the refusal and falls back to v1 marker
  paging for the rest of the session, automatically.
- **CORS and preflight.** Irrelevant here: the server calls S3, so a gateway
  with no CORS API (or no preflight at all) still works.
- **Retention.** Objects under ECS compliance retention refuse overwrite and
  delete. That refusal is the storage system enforcing policy, not a Galiot
  fault; the S3 error code is shown as-is. Where the provider sends Object Lock
  headers, Details shows mode / retain-until / legal hold, and Galiot refuses
  single-object delete, rename, and copy-over early with the date instead of
  forwarding a doomed request.
- **TLS.** Configure the private CA in the Galiot process as described in
  [The host must reach the bucket](#2-the-host-must-reach-the-bucket).

Verified against: Zenko CloudServer, real AWS S3 (§27 of the decision log),
and — on 2026-11-17 — a live on-premises ECS dev gateway in **scoped mode**
(`GALIOT_LIVE_SCOPED=1`): 20/20 checks, with every object read and write inside
a fresh test prefix that was deleted afterwards, and no bucket-level change.
Two behaviours observed there are permission boundaries, not defects:
`ListBuckets` answers `AccessDenied` for a bucket-scoped key (the suite skips
that check with the code), and versioning checks are skipped in scoped mode
because the bucket's configuration belongs to its owner.

Scoped mode exists for exactly this situation: testing against a bucket that
belongs to another project. It confines the suite to its own prefix, skips
bucket-level configuration, and cleans up only that prefix.

Sources: Dell EMC ECS default port table and S3 guidance via the Kemp ECS
Connection Manager deployment guide
(https://docs.progress.com/bundle/ecs-connection-manager-deployment-guide-kemp-ecs-connection-manager-ga/page/hqi1696458877261.html);
path-style requirement for ECS/ObjectScale per Starburst's Dell object storage
connector documentation
(https://starburstdata.github.io/latest/connector/starburst-dell-object-storage.html).

## 9. What Galiot is not

- Not a multi-protocol client. S3 only.
- Not an object-storage admin console: no users, policies, lifecycle rules, or
  replication management. Use your provider's tools for those.
- Not a hosted service. You run it, you reach the bucket, you hold the keys.
