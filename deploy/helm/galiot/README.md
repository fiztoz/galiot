# Galiot Helm chart

Deploys [Galiot](https://github.com/fiztoz/galiot) — a self-hosted S3 file
browser — as one Deployment + Service. The Bun server serves the SPA and signs
every S3 request, so **the nodes running the pods must be able to reach your S3
endpoint** (DNS, port, TLS). There is no server-side state: no PVC, no database.
Credentials live in each user's browser vault; server sessions are memory-only.

Operator background: [`docs/OPERATIONS.md`](../../../docs/OPERATIONS.md).

## Install

```bash
# Trial: chart-managed Secret (the token is stored in the Helm release record)
helm install galiot deploy/helm/galiot \
  --set gate.value="$(openssl rand -hex 24)"

# Production: bring your own Secret
kubectl create secret generic galiot-gate \
  --from-literal=gate="$(openssl rand -hex 24)"
helm install galiot deploy/helm/galiot \
  --set gate.existingSecret=galiot-gate
```

Released charts are published to GHCR as OCI artifacts (`chart-v*` tags).
Set `CHART_VERSION` to the published version you intend to install.

```bash
helm install galiot oci://ghcr.io/fiztoz/charts/galiot --version "$CHART_VERSION" \
  --set gate.value="$(openssl rand -hex 24)"
```

The gate protects the Galiot API. It is **not** an S3 key. Enter it in the
app's *Server access* panel. A non-loopback bind refuses to start without a
gate, so the chart fails the render when none is configured. `gate.open=true`
explicitly accepts an unauthenticated public bind — dangerous, test networks
only. Supply a YAML boolean or use `--set gate.open=true`. Quoted strings
and numbers fail the render.

Reach the app:

```bash
kubectl port-forward svc/galiot 8788:8788
# open http://127.0.0.1:8788
```

## Replicas, upgrades and downtime

Sessions, share grants and revocations live in the pod that created them.

### One replica (default)

Scale capacity with `resources`. During a pod-template upgrade, `Recreate` waits for the old pod to terminate
before starting its replacement. Schedule downtime until the replacement is
ready. Active transfers can be interrupted. Reconnect and reissue any
through-server links that recipients still need. Direct S3 presigned links
retain their original expiry. For a planned restart, use
`kubectl rollout restart deployment/<name>`. Manually deleting a pod can
start its replacement while the old pod is terminating.
[Kubernetes Deployment strategies](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#recreate-deployment)

### Two or more replicas

Two things are required, and the chart refuses to render `replicaCount` above
1 without them:

1. **A link store**, so every replica serves every share and upload link. A
   recipient has no affinity cookie, so without a shared store they would reach
   a pod that never issued their link. Use the chart's Valkey or your own Redis:
   see [Share links across replicas](#share-links-across-replicas).
2. **Each browser pinned to one pod**, because a session lives in the pod that
   opened it. Without that, a request that reaches another pod gets
   "session expired".

The chart does not quietly drop to one replica when these are missing: a
deployment smaller than the one you asked for would only surface under load.

- **Gateway API:** when `replicaCount` is above 1, the gateway sets a cookie
  (`gateway.sessionPersistence.sessionName`, default `galiot-pod`) that pins
  the browser to its pod. Set `gateway.sessionPersistence.enabled` to `true` or
  `false` to override the automatic choice. Turn it off only if something else
  pins browsers. `gateway.sessionPersistence.provider` picks who sets the
  cookie, and depends on your Gateway API CRDs. Check them first:

  ```bash
  kubectl get crd httproutes.gateway.networking.k8s.io \
    -o jsonpath='{.metadata.annotations.gateway\.networking\.k8s\.io/channel}'
  ```

  - `experimental`: keep `provider: gatewayAPI` (default). The chart adds
    `sessionPersistence` to the HTTPRoute's default rule
    ([GEP-1619](https://gateway-api.sigs.k8s.io/geps/gep-1619/)). Rules in
    `gateway.extraRules` need their own `sessionPersistence`.
  - `standard`: the API server silently drops `sessionPersistence`, and
    browsers are not pinned. With Envoy Gateway, set
    `provider: envoyGateway`. The chart then adds a `BackendTrafficPolicy`
    that hashes on the cookie, which Envoy sets on the first response
    ([Envoy Gateway load balancing](https://gateway.envoyproxy.io/docs/tasks/traffic/load-balancing/)).
    It covers every rule of the route.

    ```yaml
    gateway:
      sessionPersistence:
        provider: envoyGateway
        envoyGateway:
          cookieTTL: 24h        # Max-Age of the cookie
          extraSpec: {}         # e.g. timeout settings for this route
    ```

    Envoy Gateway applies one `BackendTrafficPolicy` per route, so put other
    settings for this route (timeouts, retries) in `extraSpec`, not in a
    second policy. When a pod is replaced, Envoy re-pins its browsers to
    another pod; they reconnect as on any pod replacement.

  The install notes print a `kubectl` command that confirms the pinning is in
  place for the provider you chose.
- **Ingress:** the chart cannot pin browsers for an arbitrary controller. Add
  your controller's cookie-affinity annotations, then set
  `ingress.stickySessions: true`. Until you do, the chart refuses to render with
  more than one replica. For ingress-nginx:

  ```yaml
  ingress:
    stickySessions: true
    annotations:
      nginx.ingress.kubernetes.io/affinity: cookie
      nginx.ingress.kubernetes.io/session-cookie-name: galiot-pod
  ```

- **No ingress or gateway in this release** (a `LoadBalancer` Service, or a
  route you manage yourself): the chart refuses to render more than one
  replica until you say what pins browsers. Set
  `service.sessionAffinity: ClientIP` and the Service sends each client address
  to one pod for `service.sessionAffinityTimeoutSeconds` (default 3 hours).
  Behind NAT or a proxy many users share one address, so they share one pod:
  sessions still work, load is only less even. If your own load balancer or
  route pins browsers (cookie affinity), set `externalPinning: true` instead;
  the chart cannot check it.
- **Spreading:** with several replicas the chart adds a soft topology spread
  constraint (one node at a time, `ScheduleAnyway`), so a single-node cluster
  still runs every replica. Set `topologySpreadConstraints: []` to turn it
  off, or give your own list.
- Upgrades use `RollingUpdate`. Browsers on a replaced pod reconnect to
  another pod automatically. Transfers running on that pod are interrupted.

### Share links across replicas

Pick one link store. Either way, every replica serves, revokes and claims every
link, and links survive Galiot pod restarts and rollouts. An upload link stays
single-use: the store claims it atomically, so two replicas cannot both accept
it.

**Option A: Valkey run by this chart.** One Valkey pod (a StatefulSet) with a
generated password, reachable as `<release>-valkey:6379` inside the cluster.

```yaml
linkStore:
  valkey:
    enabled: true
    persistence:
      enabled: true     # keep links across Valkey restarts (needs a StorageClass)
      size: 1Gi
```

- The image is `valkey/valkey` pinned by digest. Set `linkStore.valkey.image`
  to a mirror if needed.
- **Password:** generated into Secret `<release>-valkey` and kept across
  upgrades. GitOps tools that render with `helm template` (Argo CD) cannot
  read that Secret, so the chart would generate a new password on every
  render. There, follow [GitOps (Argo CD)](#gitops-argo-cd).
- **Persistence off (default):** links live in Valkey's memory and end if the
  Valkey pod restarts. On: an append-only file on a PersistentVolume keeps
  them. The volume size cannot change after install (StatefulSet claim).
- **Memory:** `maxMemory` (default `200mb`) bounds the records; each is a few
  KB. When it is full, new links fail with 503; live links are never evicted.
- **Isolation:** a NetworkPolicy admits only this release's Galiot pods to
  Valkey. It is on whenever the chart runs Valkey
  (`linkStore.valkey.networkPolicy.enabled`, default `true`), not only with the
  global `networkPolicy.enabled`. Your CNI must enforce NetworkPolicy; managed
  Galiot egress (global `networkPolicy.egress`) gains a rule for Valkey.
- Traffic to it is plain `redis://` inside the cluster. It carries sealed
  records and the password. For TLS, use your own Redis (option B) with
  `rediss://`.

**Option B: your own Redis or Valkey.**

```bash
kubectl create secret generic galiot-redis \
  --from-literal=url='rediss://:PASSWORD@redis.example.com:6379/0'
```

```yaml
linkStore:
  redis:
    existingSecret: galiot-redis
    existingSecretKey: url        # default
```

- **Needs one Redis or Valkey 6.2+ instance** (it uses `GETDEL`). Redis
  Cluster is not needed or supported. Use a separate database number per
  Galiot release, for example `/1` in the URL.
- **Network:** the pods must reach Redis. With `networkPolicy.egress` set,
  add a rule for the Redis port. Prefer `rediss://` (TLS) across nodes.

**Both options:**

- **What the store holds:** one sealed record per link, never S3 keys. A
  record holds presigned URLs for one object, encrypted with AES-256-GCM. Its
  key and its record ID come from two secrets: the link token, which only the
  link holder has, and the link key, which only the Galiot pods have. A dump or
  backup of the store opens nothing, even together with the link key.
- **The link key:** generated into Secret `<release>-link-key` and kept across
  upgrades. Only the Galiot pods read it, never Valkey or your Redis. Because
  of it, someone who can write to the store cannot add a link that Galiot
  serves. For Argo CD, see [GitOps (Argo CD)](#gitops-argo-cd); to create it yourself:

  ```bash
  kubectl create secret generic galiot-link-key \
    --from-literal=key="$(openssl rand -base64 32)"
  ```

  ```yaml
  linkStore:
    key:
      existingSecret: galiot-link-key
  ```

  Changing the key ends every live link. Restart the Galiot pods after you
  change it (`kubectl rollout restart deployment/<release>`), so all replicas
  use the same key.
- **Restrict who can write to the store anyway.** A writer cannot add or open
  links, but can delete them, and can put back a record it copied earlier, so
  a revoked or used link works again until its own expiry. Keep the password
  secret and the store reachable only from Galiot.
- **If the store is down,** browsing, transfers and previews keep working.
  Share and upload links answer 503 until it is back. The Galiot pods stay
  ready.
- A link created with temporary (STS) credentials stops working when those
  credentials expire, even if the link's own expiry is later.

#### GitOps (Argo CD)

Argo CD renders the chart with `helm template`, where Helm's `lookup` finds
nothing. The chart then generates a new Valkey password and a new link key on
**every** render. Running pods keep the old values, so the break shows only at
the next pod restart, when Valkey or Galiot starts with a value the other side
does not have. Use one of these:

- **(a) Recommended: your own Secrets.** Create them outside the chart (a
  sealed or external secret, or `kubectl create secret`) and point the chart at
  them. The chart then renders no Secret of its own for these values.

  ```yaml
  linkStore:
    valkey:
      auth:
        existingSecret: galiot-valkey     # letters and digits only
    key:
      existingSecret: galiot-link-key     # at least 32 characters
  ```

- **(b) Keep the generated Secrets** and tell Argo CD to leave their data
  alone once they exist. Add `ignoreDifferences` for each Secret's `/data` to
  the Application, and the `RespectIgnoreDifferences=true` sync option so that
  sync also keeps the live data instead of applying the new render
  (the Secret's name is `<release>-valkey` and `<release>-link-key`; the core
  API group is the empty string):

  ```yaml
  spec:
    ignoreDifferences:
      - group: ""
        kind: Secret
        name: galiot-valkey
        jsonPointers:
          - /data
      - group: ""
        kind: Secret
        name: galiot-link-key
        jsonPointers:
          - /data
    syncPolicy:
      syncOptions:
        - RespectIgnoreDifferences=true
  ```

  `RespectIgnoreDifferences` only takes effect for a resource that already
  exists in the cluster, so the first sync still creates the Secrets with the
  generated values, and later syncs keep them. Deleting a Secret makes the next
  sync generate new values. See Argo CD's
  [diffing customization](https://argo-cd.readthedocs.io/en/stable/user-guide/diffing/)
  and [sync options](https://argo-cd.readthedocs.io/en/stable/user-guide/sync-options/#respect-ignore-differences).

## Custom name and logo (white-label)

```yaml
branding:
  name: Acme Explorer
  tagline: Company object storage
  logo:
    svg: '<svg viewBox="0 0 32 32">…</svg>'   # inline SVG, chart-managed ConfigMap
    # — or —
    existingConfigMap: acme-logo               # kubectl create configmap acme-logo --from-file=logo.png=./logo.png
    key: logo.png
```

The server injects the brand into the title, favicon, PWA manifest and UI at
startup — no image rebuild. Logo files: svg/png/jpg/jpeg/webp/gif/ico, ≤1 MiB;
bad files refuse startup. A pod restart applies changes (`helm upgrade` rolls
them; chart-managed logos roll automatically via checksum). See
`docs/OPERATIONS.md` for the plain-env form.

## Preset connection defaults

```yaml
preset:
  endpoint: https://s3.example.com   # your company S3 gateway
  region: eu-central-1
  pathStyle: true                    # the default; false starts virtual-hosted
```

New "Add connection" forms start pre-filled; fields stay editable and no
credentials are preset. The endpoint is screened at startup (http/https, no
embedded credentials, no metadata addresses) — a bad value refuses the pod.
Existing connections and drafts are untouched.

## Ingress

```yaml
ingress:
  enabled: true
  className: nginx
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: "0"     # uploads stream through the server
    nginx.ingress.kubernetes.io/proxy-read-timeout: "600"
    nginx.ingress.kubernetes.io/proxy-send-timeout: "600"
  hosts:
    - host: galiot.example.com   # replace with your hostname
      paths:
        - path: /
          pathType: Prefix
  tls:
    - secretName: galiot-tls
      hosts:
        - galiot.example.com
```

In open mode (`gate.open: true`), the chart sets `GALIOT_PUBLIC_ORIGINS`
from the concrete hostnames in the enabled Ingress. Each host gets HTTPS
when it matches an `ingress.tls[].hosts` entry and HTTP otherwise. For the
example above, the generated value is `https://galiot.example.com`.
A TLS wildcard covers one DNS label. [Kubernetes Ingress hostnames](https://kubernetes.io/docs/concepts/services-networking/ingress/#hostname-wildcards)

For a wildcard or hostless route, a Gateway, an external proxy, or a public
port other than 80 for HTTP or 443 for HTTPS, set the complete list of browser
origins in `extraEnv`. This entry replaces the inferred list and also accepts
`valueFrom`. Use comma-separated absolute HTTP or HTTPS origins with the port
users visit. Configure the proxy to preserve the public `Host` header,
including any non-default port. Loopback and literal IP access work without
an entry.

```yaml
extraEnv:
  - name: GALIOT_PUBLIC_ORIGINS
    value: "https://galiot.example.com,https://files.example.com:8443"
```

Two server behaviours matter behind a proxy:

- Uploads go through the server (up to 1 GiB per object). nginx's default 1m
  body limit breaks them — set `proxy-body-size` to `0` or a large value.
- The server only emits HSTS when the request is HTTPS or carries
  `X-Forwarded-Proto: https`. Terminate TLS at the ingress and make sure it
  forwards that header (ingress-nginx does by default).

## Gateway API

If your cluster uses Gateway API instead of (or alongside) Ingress, the chart
renders an `HTTPRoute` attaching to your existing Gateway:

```yaml
gateway:
  enabled: true
  parentRefs:
    - name: corp-gateway
      namespace: gateway-system   # optional; cross-namespace needs the grant below
      sectionName: https          # optional listener selection
  hostnames:
    - galiot.example.com
  referenceGrant:                 # only for cross-namespace attachment
    create: true
    namespace: gateway-system
```

- Requires the Gateway API CRDs (standard channel) in the cluster. Kinds:
  `HTTPRoute` (`gateway.networking.k8s.io/v1`, GA) and optionally
  `ReferenceGrant` (`v1beta1`). Galiot is HTTP-only, so no TCP/TLS routes.
  With more than one replica, browsers are pinned either by
  `sessionPersistence` on the route (experimental channel) or by an Envoy
  Gateway policy. See [Two or more replicas](#two-or-more-replicas).
- TLS terminates on the Gateway listener, not in this chart.
- The ReferenceGrant is created in the **Gateway's namespace** (not the
  release namespace): it permits HTTPRoutes from the release namespace to
  attach to Gateways there. The installer needs permission in that namespace.
- `gateway.extraRules` passes extra rules (filters, timeouts) through as-is.
  Uploads stream through the server — give the route/Gateway generous request
  timeouts if your implementation's defaults are short.

## Metrics for your own Prometheus

Off by default. When it is on, each pod counts active sessions, sessions opened
and file bytes, and answers `/metrics` on a port of its own. Galiot sends
nothing out. What is counted, and the Grafana dashboard:
[`docs/OPERATIONS.md`](../../../docs/OPERATIONS.md#metrics-opt-in).

```yaml
metrics:
  enabled: true
  podMonitor:
    enabled: true                       # needs the Prometheus Operator
    labels:
      release: kube-prometheus-stack    # the label your Prometheus selects on
```

- **Needs a Galiot image newer than 0.8.0.** An older image ignores the setting,
  and Prometheus finds nothing on the port.
- **The port is on the pod, not on the Service,** so an ingress or gateway cannot
  route to it. It has no password: other pods in the cluster can read it unless
  a NetworkPolicy stops them.
- **Without the Prometheus Operator,** use Prometheus's own pod discovery and
  keep the container port named `metrics`. `podAnnotations` can carry the
  annotations that some setups look for. Read the pods, not the Service: each
  pod holds its own totals.
- **With `networkPolicy.enabled`,** list who may read the port. The render fails
  while the list is empty, because the policy would block Prometheus:

  ```yaml
  networkPolicy:
    enabled: true
    metricsFrom:
      - namespaceSelector:
          matchLabels:
            kubernetes.io/metadata.name: monitoring
  ```

## Private network S3 origins

When an S3 endpoint resolves to loopback, RFC1918, carrier-grade NAT, or IPv6
ULA addresses, authorize its exact origin through the chart's `extraEnv`:

```yaml
extraEnv:
  - name: GALIOT_S3_PRIVATE_ORIGINS
    value: "https://s3.example.com:9021"
```

The scheme, hostname, and port must match. Metadata and non-routable ranges
remain blocked; paths, credentials, and wildcards are rejected at startup.

## Private CAs

TLS to S3 is verified by default, including the endpoint hostname. A container does
not inherit the node's trust store. To use a private CA without building a new
image, mount a PEM bundle and point `NODE_EXTRA_CA_CERTS` at it. Use the issuing
CA certificate, or the gateway's certificate if it is truly self-signed. Get the
PEM from your gateway administrator; do not put a private key in the ConfigMap.

Create the ConfigMap in the release namespace:

```sh
kubectl -n <namespace> create configmap galiot-s3-ca --from-file=ca.pem=./s3-ca.pem
```

Merge the following entries into your Helm values (preserve any existing entries
in these lists):

```yaml
extraEnv:
  - name: NODE_EXTRA_CA_CERTS
    value: /etc/galiot/s3-ca/ca.pem
extraVolumes:
  - name: s3-ca
    configMap:
      name: galiot-s3-ca
extraVolumeMounts:
  - name: s3-ca
    mountPath: /etc/galiot/s3-ca
    readOnly: true
```

Apply the updated values with your Helm upgrade, then retry **Test connection**.
Restart the Galiot pod after updating the ConfigMap: the
[extra CA bundle is loaded at process startup](https://nodejs.org/api/cli.html#node_extra_ca_certsfile).
A `getaddrinfo ENOTFOUND` error is a DNS failure, not a certificate error. For a
path-style gateway, keep **Path-style addressing** enabled so Galiot connects to
the endpoint hostname rather than the bucket-prefixed hostname.

### Temporary verification exception

Only if the trusted PEM is unavailable, an operator can disable certificate
and hostname verification for specific outbound HTTPS origins. The connection
stays encrypted but Galiot cannot authenticate the gateway. Do not use this on
untrusted networks, and remove the exception once trust is configured.

```yaml
extraEnv:
  - name: GALIOT_INSECURE_S3_ORIGINS
    value: "https://s3.example.com:9021"
```

Merge with existing `extraEnv` entries. Use the exact S3 origin (scheme,
hostname, and port), not the Galiot URL. With virtual-hosted addressing, this
means the actual bucket-prefixed hostname. Multiple origins are comma-separated;
wildcards and URL paths are rejected at startup. This setting does not affect
browser/Ingress TLS or S3 signing.

## Security defaults

- Non-root uid/gid 1000 (the `bun` user in `oven/bun`), `runAsNonRoot`,
  seccomp `RuntimeDefault`, all capabilities dropped, no privilege escalation.
- Read-only root filesystem; `/tmp` is an emptyDir and `HOME=/tmp`.
- Dedicated ServiceAccount with `automountServiceAccountToken: false` — the
  app never talks to the Kubernetes API.
- `service.port` must be ≥1024 (non-root cannot bind privileged ports); the
  render fails otherwise.
- A PodDisruptionBudget (`maxUnavailable: 1`) when `replicaCount` is above 1,
  so one node drain cannot take every replica; `pdb.create` forces it on
  (`true`) or off (`false`).

### NetworkPolicy

With `networkPolicy.enabled: true`, the chart allows ingress on the HTTP port.
Set `ingressFrom` to select allowed sources. The default policy manages ingress
only. When upgrading from 0.2.0, any other policy that isolates these pods for
egress will now determine which outbound connections succeed.

To manage egress here, supply a list of Kubernetes egress rules. This example
allows DNS to labeled pods and HTTPS to a single S3 address. Substitute your
cluster's resolver and endpoint.

```yaml
networkPolicy:
  enabled: true
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - {protocol: UDP, port: 53}
        - {protocol: TCP, port: 53}
    - to:
        - ipBlock: {cidr: 10.0.0.5/32}
      ports:
        - {protocol: TCP, port: 443}
```

`egress: []` isolates the pods for egress and grants no outbound connections
through this policy. Other matching policies can still allow traffic.
`egress: [{}]` explicitly allows all destinations and ports.
[Kubernetes NetworkPolicies](https://kubernetes.io/docs/concepts/services-networking/network-policies/)

## Image

The chart deploys `ghcr.io/fiztoz/galiot`, which `release.yml` publishes for
`linux/amd64` and `linux/arm64`, so the pods schedule on arm64 nodes. 0.7.0 is
the first multi-arch release: images for 0.6.3 and earlier are single-platform
(amd64) and do not run on arm64 nodes.

By default the chart deploys the image by digest, not by tag. A tag can be
pushed again, so nodes could run different builds under one tag; a digest names
exactly one. `Chart.yaml` carries the manifest digest of the appVersion image in
the `galiot/image-digest` annotation. The first match wins:

1. `image.digest`: renders `repository@digest`.
2. `image.tag`: renders `repository:tag`. Use this to stay on a tag you pin today.
3. The `galiot/image-digest` annotation: renders `repository@digest`. This is the default.
4. The appVersion tag, when the annotation is missing.

`chart-release.yml` refuses to publish a chart whose annotation differs from the
digest GHCR holds for `ghcr.io/fiztoz/galiot:<appVersion>`. To release: push the
`v*` tag (the image is published and its digest is printed in the job summary),
set `appVersion` and the annotation in `Chart.yaml`, then push the `chart-v*` tag.
Read the digest yourself with
`docker buildx imagetools inspect ghcr.io/fiztoz/galiot:<appVersion>`.

## Values schema

`values.schema.json` makes Helm reject a misspelled key under `linkStore`,
`gateway`, `metrics`, `pdb` and `networkPolicy` (for example `pdb.maxUnavaliable`) and a
value of the wrong type, instead of rendering and silently ignoring it. The top
level stays open so an umbrella chart can pass `global`. Rules that depend on
several values together (gate mode, replicas and pinning) stay in the templates.

## Verify

```bash
helm lint deploy/helm/galiot
bash scripts/helm-check.sh          # lint + render matrix + negative renders
bash scripts/helm-check.sh --live   # also install into a scratch namespace,
                                    # prove health + gate over HTTP, tear down
helm test galiot                    # in-cluster health + gate wiring check
```

`helm test` runs a pod labeled `app.kubernetes.io/name: galiot-test`. If you
restrict `networkPolicy.ingressFrom`, allow that pod too or the test is blocked.

The test pod uses a digest-pinned Bun image with native builds for amd64 and
arm64. For an offline or private registry, mirror the multi-architecture
image, set `testImage` to its full reference, and configure `imagePullSecrets`
if the mirror requires credentials. [Bun Docker images](https://bun.com/docs/installation#docker)

## Key values

| Value | Default | Meaning |
|---|---|---|
| `replicaCount` | `1` | Pods; 0 stops serving. Above 1 needs a link store and pinned browsers (see [Two or more replicas](#two-or-more-replicas)) |
| `image.repository` / `image.tag` / `image.digest` | `ghcr.io/fiztoz/galiot` / `""` / `""` | Image; first match of digest, tag, the `galiot/image-digest` annotation, appVersion (see [Image](#image)) |
| `gate.value` | `""` | Chart-managed gate Secret |
| `gate.existingSecret` / `gate.existingSecretKey` | `""` / `gate` | Bring-your-own gate Secret |
| `gate.open` | `false` | DANGER: unauthenticated bind |
| `branding.name` / `branding.tagline` | `""` | White-label name and tagline for the app header and browser title |
| `branding.logo.svg` / `branding.logo.existingConfigMap` / `branding.logo.key` | `""` / `""` / `logo.svg` | Custom logo: inline SVG or mounted ConfigMap |
| `preset.endpoint` / `preset.region` / `preset.pathStyle` | `""` / `""` / `null` | Pre-fill new connection forms. `null` keeps path-style, `false` starts virtual-hosted |
| `service.port` | `8788` | Service + container listen port (≥1024) |
| `service.sessionAffinity` / `service.sessionAffinityTimeoutSeconds` | `""` / `10800` | `ClientIP` pins each client address to one pod at the Service; for 2+ replicas with no ingress or gateway |
| `externalPinning` | `false` | Set `true` when your own load balancer or route pins browsers; lifts the 2+ replica check when no ingress or gateway is enabled |
| `ingress.enabled` | `false` | Ingress with hosts/TLS |
| `ingress.stickySessions` | `false` | Set `true` after adding cookie-affinity annotations; required when `replicaCount` > 1 |
| `gateway.enabled` | `false` | Gateway API HTTPRoute (+ optional ReferenceGrant) |
| `gateway.sessionPersistence.enabled` / `.sessionName` | empty / `galiot-pod` | Empty: cookie pinning on when `replicaCount` > 1; `true`/`false` override |
| `gateway.sessionPersistence.provider` | `gatewayAPI` | `gatewayAPI` (needs experimental-channel CRDs) or `envoyGateway` (BackendTrafficPolicy) |
| `gateway.sessionPersistence.envoyGateway.cookieTTL` / `.extraSpec` | `24h` / `{}` | Envoy cookie Max-Age; more policy spec for this route |
| `rateLimit.sessionsPerMinute` | `50` | New S3 sessions per minute, per pod (`GALIOT_SESSION_RATE_LIMIT`). With N replicas the cluster-wide ceiling is N times this. `0` turns the limit off; a negative or non-integer value fails the render. An `extraEnv` entry of the same name replaces it |
| `linkStore.valkey.enabled` | `false` | Run one Valkey for share links; enables `replicaCount` > 1 |
| `linkStore.valkey.persistence.enabled` / `.size` / `.storageClass` | `false` / `1Gi` / `""` | Keep links across Valkey restarts |
| `linkStore.valkey.auth.existingSecret` / `.existingSecretKey` | `""` / `password` | Your Valkey password Secret (needed for Argo CD) |
| `linkStore.valkey.networkPolicy.enabled` | `true` | NetworkPolicy so only this release's Galiot pods reach Valkey (also created when `networkPolicy.enabled` is true) |
| `linkStore.valkey.maxMemory` / `.resources` | `200mb` / 50m/64Mi req, 256Mi limit | Valkey memory bound |
| `linkStore.redis.existingSecret` / `.existingSecretKey` | `""` / `url` | Your own Redis URL Secret instead of the chart's Valkey |
| `linkStore.key.existingSecret` / `.existingSecretKey` | `""` / `key` | Your link key Secret (needed for Argo CD); generated when empty |
| `networkPolicy.enabled` | `false` | Enable the ingress policy |
| `networkPolicy.egress` | `null` | Optional list of outbound rules |
| `networkPolicy.metricsFrom` | `[]` | Who may read the metrics port; required when this policy and metrics are both on |
| `metrics.enabled` / `metrics.port` | `false` / `9464` | Usage totals for your own Prometheus, on a pod port of their own (`GALIOT_METRICS_PORT`) |
| `metrics.podMonitor.enabled` / `.interval` / `.labels` | `false` / `30s` / `{}` | PodMonitor for the Prometheus Operator |
| `topologySpreadConstraints` | `null` | `null`: soft spread across nodes when `replicaCount` > 1; `[]`: none; a list is used as given |
| `pdb.create` | `null` | `null`: PDB with `maxUnavailable: 1` when `replicaCount` > 1; `true`: always; `false`: never |
| `resources` | 100m/128Mi req, 512Mi limit | No CPU limit by design |
| `extraEnv` / `extraVolumes` / `extraVolumeMounts` | `[]` | Escape hatches |
