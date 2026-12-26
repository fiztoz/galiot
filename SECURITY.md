# Security Policy

Galiot is a self-hosted web client for S3. It holds credentials, so report
problems privately rather than in public issues.

## Reporting a vulnerability

- Use **Report a vulnerability** in the **Security** tab of this repository
  (GitHub private security advisory); it opens a private thread with the
  maintainers.
- **Do not** open a public issue, pull request or discussion for a vulnerability.
- Include what you did, what happened and what you expected. A proof of concept is
  welcome — real credentials and real hostnames are not.
- There is **no bug bounty**. This is a small MIT project.
- Coordinated disclosure is appreciated: give us a reasonable window to ship a fix
  before publishing; we will credit you unless you ask otherwise.

Please redact secrets and substitute RFC 2606 names (`example.com`,
`s3.example.com`) for any endpoint that is not yours.

## Supported versions

Only the `main` branch and the latest tagged release are supported. Fixes land on
`main`; older commits are unmaintained and security backports are not offered.

## Trust model (read this before deploying)

Galiot is **not** zero-knowledge while a session is open. The operator of the
Galiot server is trusted with the S3 credentials of anyone using it.

**What the server operator can see**

- The S3 access key and, for the length of a session, the secret key — in process
  memory. The vault worker sends them once per session so the server can sign
  requests; the server wipes them when the vault locks or the session idles out
  (15 minutes) and never writes them to disk.
- **All S3 traffic**: every list, transfer, preview, edit and copy goes through
  the server, which can read, log or alter it. Rename, move and copy run inside
  S3, but the server still issues those requests.
- Because it signs on demand, it can act with those keys while it holds them.
- **Metrics are off by default.** With `GALIOT_METRICS_PORT` set, the server
  counts file bytes and sessions as totals in memory and offers them on that
  port, without a password. It records no person, file, bucket, connection or IP
  address there, and sends nothing out. Keep the port private. With only a few
  users, a chart of the totals can still show when one of them was working. The
  app tells its users that metrics are on, in the vault settings.

**What stays client-side**

- The vault at rest: ciphertext sealed with AES-GCM-256 under a PBKDF2-derived
  key (600k iterations), stored in the browser. The server never receives the
  vault or its ciphertext blob.
- The data-encryption key (DEK), which only the vault worker unwraps in memory.
  Losing the passphrase and the exported backup makes the vault unrecoverable.

**Access gate**

A bind to any non-loopback interface refuses to start unless
`GALIOT_PROXY_TOKEN` or `GALIOT_GATE` is set. `GALIOT_PROXY_OPEN=1` (or
`GALIOT_GATE_OPEN=1`) deliberately disables that check and exposes an
unauthenticated S3-signing API. The gate protects this server only — it is not
an S3 credential and grants nothing in the bucket.

**Share-grant bounds**

- Server-streamed share and upload links are revocable: deleting the grant stops
  new requests immediately. A download already streaming is stopped on the
  replica that receives the revoke; one streaming from another replica runs to
  its end. The link ends at its expiry or at revocation. Without
  `GALIOT_REDIS_URL` the record lives in process memory and also ends on a server
  restart; with it, links survive restarts and every replica serves them.
- HSTS is sent as `max-age=63072000` on HTTPS responses. `includeSubDomains`
  and `preload` are off unless the operator sets `GALIOT_HSTS_INCLUDE_SUBDOMAINS=1`
  and `GALIOT_HSTS_PRELOAD=1` (preload needs the former).
- Upload links through the server accept one PUT to one fixed key, up to the byte
  cap chosen at creation (10 MiB / 100 MiB / 1 GiB) and refused with `413` above
  it; `Content-Length` is required.
- A link record holds presigned URLs for its one object (GET and HEAD, or PUT),
  not S3 keys, so it survives the operator locking the vault. The record is
  sealed with AES-256-GCM under a key derived (HKDF-SHA256) from the link token
  and `GALIOT_LINK_KEY`; those presigned URLs are delegated authority until the
  link expires. Revocation deletes the server's record, but a presigned URL that
  was inside it stays valid at S3 until its expiry; rotate the access key to cut
  off every link at the storage side at once.
- Preview grants (the same-origin media URLs behind image/PDF/audio/video
  previews and type sniffing) are bound to the issuing session: they are wiped
  when the vault locks or the session closes, and the preview hands its grant
  back as soon as the pane closes or the sniff sample is read.
- Each session may hold at most 50 live preview grants and create at most 50
  share or upload links; one client cannot fill the process-wide tables. The
  process-wide limits remain.
- Opening new sessions is rate limited per server process
  (`GALIOT_SESSION_RATE_LIMIT`, default 50 per minute, `0` turns it off). Over
  the limit the server answers 429 with `Retry-After`. The count is per
  process, so with several replicas the ceiling is their number times the limit.
- `GALIOT_PUBLIC_ORIGINS` without a gate is accepted only with explicit open
  mode (`GALIOT_GATE_OPEN=1`), which states that the reverse proxy
  authenticates every request. Otherwise the server refuses to start.

**Known boundaries**

- **Presigned ("Direct S3") links cannot be revoked.** A presigned URL is a
  self-contained bearer token; it stays valid until it expires. Prefer the
  server-streamed grant when revocation matters.
- **TLS is verified by default.** A private or self-signed CA belongs in the
  trust store of the host running Galiot (`NODE_EXTRA_CA_CERTS`), not pasted into
  a connection. The one exception is operator-set: `GALIOT_INSECURE_S3_ORIGINS`
  lists exact HTTPS origins for which the server skips certificate verification;
  it never extends to subdomains. Prefer `NODE_EXTRA_CA_CERTS`.
- **Link store.** Without `GALIOT_REDIS_URL`, link records live in process memory.
  With it, `GALIOT_LINK_KEY` is required (at least 32 characters, the same on
  every replica) and is never stored in Redis. Without that key a store writer
  cannot seal a record Galiot accepts, and a store dump opens no link without
  the link's own token. A
  process that can write to the store can still delete a record or put back a
  copy of one, reviving a revoked or used link until its sealed expiry. The
  connection to Redis is whatever the URL scheme says (`redis://` is plaintext,
  `rediss://` is TLS), so restrict network access to it. See
  `docs/STACK_DECISION.md` §41 and `docs/OPERATIONS.md`.
- **Private S3 routing is operator-controlled.** Public destinations work by
  default. Loopback, private, carrier-grade NAT and IPv6 ULA destinations require
  an exact `GALIOT_S3_PRIVATE_ORIGINS` entry (plus its `<bucket>.<host>`
  virtual-hosted form for buckets without dots); metadata and non-routable
  ranges remain blocked.
- Stored credentials are only as safe as that machine's browser profile and
  vault passphrase. Export a vault backup before wiping a browser.
