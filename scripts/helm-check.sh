#!/usr/bin/env bash
# Galiot Helm chart gate.
#
#   bash scripts/helm-check.sh          # lint + render matrix + negative renders
#   bash scripts/helm-check.sh --live   # additionally install into a scratch
#                                       # namespace on the CURRENT kubectl
#                                       # context, prove health + gate over
#                                       # HTTP, run helm test, tear down.
#
# Offline mode needs only helm. If kubeconform is on PATH (or $KUBECONFORM),
# rendered manifests are also schema-validated, against the schemas in
# tests/helm/schemas, so nothing is downloaded. The scratch gate value is random
# and never printed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHART="$ROOT/deploy/helm/galiot"
LIVE=0
[[ "${1:-}" == "--live" ]] && LIVE=1

command -v helm >/dev/null 2>&1 || { echo "FAIL: helm is not on PATH"; exit 1; }

WORK="$(mktemp -d)"
GATE="$(openssl rand -hex 24)"
HDR='x-galiot-access-token'
PF_PID=""
LIVE_NS=""

cleanup() {
  [[ -n "$PF_PID" ]] && kill "$PF_PID" 2>/dev/null || true
  if [[ -n "$LIVE_NS" ]]; then
    helm uninstall galiot -n "$LIVE_NS" --wait 2>/dev/null || true
    kubectl delete namespace "$LIVE_NS" --wait=false 2>/dev/null || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

tpl() { helm template galiot "$CHART" "$@"; }

pass=0
ok() { pass=$((pass + 1)); echo "  ok: $1"; }

assert_contains() { # file, pattern, label
  grep -q -- "$2" "$1" || { echo "FAIL: $3 (missing: $2)"; exit 1; }
  ok "$3"
}
assert_absent() { # file, pattern, label
  if grep -q -- "$2" "$1"; then echo "FAIL: $3 (unexpected: $2)"; exit 1; fi
  ok "$3"
}
assert_render_fails() { # label, args...
  local label="$1"; shift
  if tpl "$@" >"$WORK/negative.yaml" 2>"$WORK/negative.err"; then
    echo "FAIL: render should have failed: $label"; exit 1
  fi
  ok "negative render rejected: $label"
}

assert_schema_rejects() { # label, args...: must fail on values.schema.json, not on a template rule
  local label="$1"; shift
  if tpl "$@" >"$WORK/negative.yaml" 2>"$WORK/negative.err"; then
    echo "FAIL: render should have failed: $label"; exit 1
  fi
  grep -q "specifications of the schema" "$WORK/negative.err" \
    || { echo "FAIL: $label failed, but not on the values schema"; exit 1; }
  ok "schema rejected: $label"
}

echo "== helm lint =="
helm lint "$CHART" --set gate.value="$GATE" --quiet
ok "lint"

echo "== case 1: defaults (chart-managed gate) =="
tpl --set gate.open=false --set gate.value="$GATE" > "$WORK/default.yaml"
assert_contains "$WORK/default.yaml" '^kind: Deployment' "Deployment renders"
assert_contains "$WORK/default.yaml" '^kind: Service$' "Service renders"
assert_contains "$WORK/default.yaml" '^kind: Secret' "gate Secret renders"
assert_contains "$WORK/default.yaml" '^kind: ServiceAccount' "ServiceAccount renders"
assert_absent  "$WORK/default.yaml" '^kind: Ingress' "no Ingress by default"
assert_absent  "$WORK/default.yaml" '^kind: NetworkPolicy' "no NetworkPolicy by default"
assert_absent  "$WORK/default.yaml" '^kind: PodDisruptionBudget' "no PDB by default"
assert_contains "$WORK/default.yaml" 'name: galiot-gate' "secretKeyRef names the rendered Secret"
assert_contains "$WORK/default.yaml" 'key: gate' "secretKeyRef key matches the Secret"
assert_absent  "$WORK/default.yaml" 'name: GALIOT_GATE_OPEN' "boolean false keeps the token gate"
assert_contains "$WORK/default.yaml" 'checksum/gate:' "chart-managed gate rotation rolls pods"
tpl --set gate.open=false --set gate.value="$GATE-rotated" > "$WORK/rotated.yaml"
if [ "$(grep -o 'checksum/gate: .*' "$WORK/default.yaml")" = "$(grep -o 'checksum/gate: .*' "$WORK/rotated.yaml")" ]; then
  echo "FAIL: rotating gate.value does not change the pod checksum"; exit 1
fi
echo "ok: rotating gate.value changes the pod checksum"
assert_contains "$WORK/default.yaml" 'value: "http://galiot:8788"' "test pod targets the rendered Service"
tpl --show-only templates/tests/test-connection.yaml --set gate.existingSecret=my-gate > "$WORK/hook.yaml"
assert_contains "$WORK/hook.yaml" 'image: "oven/bun:.*@sha256:[0-9a-f]\{64\}"' "test hook uses a pinned Bun runtime"
tpl --show-only templates/tests/test-connection.yaml --set gate.existingSecret=my-gate \
  --set testImage=registry.example.com/bun:mirror --set 'imagePullSecrets[0].name=mirror-pull' > "$WORK/hook-mirror.yaml"
assert_contains "$WORK/hook-mirror.yaml" 'image: "registry.example.com/bun:mirror"' "test hook honors the mirror"
assert_contains "$WORK/hook-mirror.yaml" 'name: mirror-pull' "test hook receives registry credentials"
assert_contains "$WORK/default.yaml" 'path: /api/health' "probes use /api/health"
assert_contains "$WORK/default.yaml" 'runAsNonRoot: true' "pod runs non-root"
assert_contains "$WORK/default.yaml" 'readOnlyRootFilesystem: true' "root filesystem read-only"
assert_contains "$WORK/default.yaml" 'automountServiceAccountToken: false' "no API token automount"
assert_contains "$WORK/default.yaml" 'replicas: 1' "single replica by default"
assert_contains "$WORK/default.yaml" '^    type: Recreate$' "upgrade stops the previous issuer first"
assert_absent  "$WORK/default.yaml" 'rollingUpdate:' "no surge settings on a Recreate Deployment"
assert_absent  "$WORK/default.yaml" 'name: GALIOT_BRAND_NAME' "no branding env by default"
assert_absent  "$WORK/default.yaml" 'name: GALIOT_PRESET_ENDPOINT' "no preset env by default"
assert_absent  "$WORK/default.yaml" 'name: GALIOT_PRESET_PATH_STYLE' "path-style is left to the app by default"

echo "== case 1b: session rate limit =="
assert_contains "$WORK/default.yaml" 'name: GALIOT_SESSION_RATE_LIMIT$' "session rate limit renders by default"
[[ "$(grep -A1 'name: GALIOT_SESSION_RATE_LIMIT$' "$WORK/default.yaml" | tail -1 | tr -d ' ')" == 'value:"50"' ]] \
  || { echo "FAIL: default session rate limit is not 50"; exit 1; }
ok "default session rate limit is 50"
for limit in 0 120; do
  tpl --set gate.value="$GATE" --set rateLimit.sessionsPerMinute="$limit" > "$WORK/rate-$limit.yaml"
  [[ "$(grep -A1 'name: GALIOT_SESSION_RATE_LIMIT$' "$WORK/rate-$limit.yaml" | tail -1 | tr -d ' ')" == "value:\"$limit\"" ]] \
    || { echo "FAIL: session rate limit $limit did not render"; exit 1; }
  ok "session rate limit $limit renders"
done
assert_render_fails "negative session rate limit" --set gate.value="$GATE" --set rateLimit.sessionsPerMinute=-1
assert_render_fails "fractional session rate limit" --set gate.value="$GATE" --set rateLimit.sessionsPerMinute=1.5
assert_render_fails "non-numeric session rate limit" --set gate.value="$GATE" --set rateLimit.sessionsPerMinute=abc
tpl --set gate.value="$GATE" --set-json 'extraEnv=[{"name":"GALIOT_SESSION_RATE_LIMIT","value":"7"}]' > "$WORK/rate-extra.yaml"
[[ "$(grep -c 'name: GALIOT_SESSION_RATE_LIMIT$' "$WORK/rate-extra.yaml")" == 1 ]] \
  || { echo "FAIL: expected one session rate limit entry with extraEnv"; exit 1; }
assert_contains "$WORK/rate-extra.yaml" 'value: "7"' "extraEnv replaces the chart value instead of duplicating it"
ok "extraEnv session rate limit appears once"

echo "== case 2: existingSecret =="
tpl --set gate.existingSecret=my-gate --set gate.existingSecretKey=token > "$WORK/existing.yaml"
assert_absent  "$WORK/existing.yaml" '^kind: Secret' "no chart Secret when existingSecret is set"
assert_contains "$WORK/existing.yaml" 'name: my-gate' "secretKeyRef uses the existing Secret"
assert_contains "$WORK/existing.yaml" 'key: token' "secretKeyRef uses the custom key"

echo "== case 3: ingress + TLS =="
cat > "$WORK/ingress-values.yaml" <<EOF
gate:
  value: "$GATE"
ingress:
  enabled: true
  className: nginx
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: "0"
  hosts:
    - host: galiot.example.com
      paths:
        - path: /
          pathType: Prefix
  tls:
    - secretName: galiot-tls
      hosts:
        - galiot.example.com
EOF
tpl -f "$WORK/ingress-values.yaml" > "$WORK/ingress.yaml"
assert_contains "$WORK/ingress.yaml" '^kind: Ingress' "Ingress renders when enabled"
assert_contains "$WORK/ingress.yaml" 'host: "galiot.example.com"' "ingress host renders"
assert_contains "$WORK/ingress.yaml" 'secretName: galiot-tls' "ingress TLS renders"
assert_contains "$WORK/ingress.yaml" 'ingressClassName: nginx' "ingress class renders"
assert_contains "$WORK/ingress.yaml" 'proxy-body-size' "ingress annotations render"
assert_absent "$WORK/ingress.yaml" 'name: GALIOT_PUBLIC_ORIGINS' "token gate skips ingress origin generation"

echo "== case 4: networkPolicy =="
tpl --set gate.value="$GATE" --set networkPolicy.enabled=true > "$WORK/netpol.yaml"
assert_contains "$WORK/netpol.yaml" '^kind: NetworkPolicy' "NetworkPolicy renders when enabled"
assert_contains "$WORK/netpol.yaml" '- Ingress' "policy types include Ingress"
assert_absent  "$WORK/netpol.yaml" '- Egress' "default policy manages ingress only"
assert_absent  "$WORK/netpol.yaml" '^  egress:' "default policy grants no egress rules"
assert_absent  "$WORK/netpol.yaml" '^      from:' "default ingress accepts all sources on the HTTP port"
tpl --show-only templates/networkpolicy.yaml --set gate.existingSecret=my-gate \
  --set networkPolicy.enabled=true --set-json 'networkPolicy.ingressFrom=[{}]' > "$WORK/netpol-legacy.yaml"
assert_absent "$WORK/netpol-legacy.yaml" '^      from:' "legacy default renders valid unrestricted sources"
tpl --show-only templates/networkpolicy.yaml --set gate.existingSecret=my-gate \
  --set networkPolicy.enabled=true --set-json 'networkPolicy.egress=[]' > "$WORK/netpol-empty.yaml"
assert_contains "$WORK/netpol-empty.yaml" '- Egress' "explicit empty rules isolate egress"
assert_contains "$WORK/netpol-empty.yaml" '^    \[\]$' "empty rules grant no outbound connections"
tpl --show-only templates/networkpolicy.yaml --set gate.existingSecret=my-gate \
  --set networkPolicy.enabled=true \
  --set-json 'networkPolicy.ingressFrom=[{"podSelector":{"matchLabels":{"role":"gateway"}}}]' \
  --set-json 'networkPolicy.egress=[{"to":[{"ipBlock":{"cidr":"10.0.0.5/32"}}],"ports":[{"protocol":"TCP","port":443}]}]' > "$WORK/netpol-scoped.yaml"
assert_contains "$WORK/netpol-scoped.yaml" 'role: gateway' "custom ingress peer preserved"
assert_contains "$WORK/netpol-scoped.yaml" '- Egress' "explicit rules manage egress"
assert_contains "$WORK/netpol-scoped.yaml" 'cidr: 10.0.0.5/32' "outbound destination preserved"
assert_contains "$WORK/netpol-scoped.yaml" 'port: 443' "outbound port preserved"
assert_absent "$WORK/netpol-scoped.yaml" '- {}' "no unrestricted rule added to scoped policy"

echo "== case 5: PDB =="
tpl --set gate.value="$GATE" --set pdb.create=true > "$WORK/pdb.yaml"
assert_contains "$WORK/pdb.yaml" '^kind: PodDisruptionBudget' "PDB renders when enabled"
assert_contains "$WORK/pdb.yaml" 'minAvailable: 1' "PDB defaults to minAvailable"
tpl --set gate.value="$GATE" --set pdb.create=true --set pdb.maxUnavailable=1 > "$WORK/pdb2.yaml"
assert_contains "$WORK/pdb2.yaml" 'maxUnavailable: 1' "PDB maxUnavailable override"
assert_absent  "$WORK/pdb2.yaml" 'minAvailable' "maxUnavailable replaces minAvailable"

echo "== case 6: open bind (dangerous) =="
tpl --set gate.open=true > "$WORK/open.yaml"
assert_absent  "$WORK/open.yaml" '^kind: Secret' "no Secret in open mode"
assert_contains "$WORK/open.yaml" 'name: GALIOT_GATE_OPEN' "open mode sets GALIOT_GATE_OPEN"
assert_absent  "$WORK/open.yaml" 'name: GALIOT_GATE$' "no gate env in open mode"
assert_absent  "$WORK/open.yaml" 'name: GALIOT_PUBLIC_ORIGINS' "disabled ingress contributes no origins"

echo "== case 6b: open ingress browser origins =="
cat > "$WORK/origins-values.yaml" <<'EOF'
gate:
  open: true
ingress:
  enabled: true
  hosts:
    - host: secure.example.com
      paths: &paths [{path: /, pathType: Prefix}]
    - {host: files.dev.example.com, paths: *paths}
    - {host: deep.files.dev.example.com, paths: *paths}
    - {host: "*.example.com", paths: *paths}
    - {paths: *paths}
    - host: secure.example.com
      paths: [{path: /files, pathType: Prefix}]
  tls:
    - hosts: [secure.example.com, tls-only.example.com]
    - hosts: ["*.dev.example.com"]
EOF
origins_deploy() {
  tpl -f "$WORK/origins-values.yaml" --show-only templates/deployment.yaml "$@"
}
origins_deploy --set-json 'extraEnv=[{"name":"TZ","value":"UTC"}]' > "$WORK/origins.yaml"
assert_contains "$WORK/origins.yaml" 'name: GALIOT_PUBLIC_ORIGINS$' "open ingress sets server origins"
assert_contains "$WORK/origins.yaml" 'value: "https://secure\.example\.com,https://files\.dev\.example\.com,http://deep\.files\.dev\.example\.com"$' "only concrete route hosts appear once with their public schemes"
origins_deploy --set-json 'ingress.hosts=[{"host":"*.example.com","paths":[{"path":"/","pathType":"Prefix"}]},{"host":"","paths":[{"path":"/","pathType":"Prefix"}]}]' > "$WORK/origins-wildcard.yaml"
assert_absent "$WORK/origins-wildcard.yaml" 'name: GALIOT_PUBLIC_ORIGINS' "wildcard and hostless routes grant no origins"

origins_deploy --set-json 'extraEnv=[{"name":"GALIOT_PUBLIC_ORIGINS","value":"https://proxy.example.com:8443"}]' > "$WORK/origins-override.yaml"
assert_contains "$WORK/origins-override.yaml" 'https://proxy\.example\.com:8443' "explicit origin preserves public scheme and port"
origins_deploy --set-json 'extraEnv=[{"name":"GALIOT_PUBLIC_ORIGINS","valueFrom":{"configMapKeyRef":{"name":"public-origins","key":"origins"}}}]' > "$WORK/origins-from.yaml"
assert_contains "$WORK/origins-from.yaml" 'name: public-origins' "explicit origins can come from a ConfigMap"
for f in origins-override origins-from; do
  [[ "$(grep -c 'name: GALIOT_PUBLIC_ORIGINS$' "$WORK/$f.yaml")" == 1 ]] || { echo "FAIL: expected one origins entry in $f"; exit 1; }
  ok "only the operator's origins entry renders in $f"
done

echo "== case 7: replicas edge values =="
tpl --set gate.value="$GATE" --set replicaCount=0 > "$WORK/r0.yaml"
assert_contains "$WORK/r0.yaml" 'replicas: 0' "can scale down for maintenance"
assert_contains "$WORK/r0.yaml" '^    type: Recreate$' "zero replicas keep Recreate"
tpl --set gate.value="$GATE" --set replicaCount=3 --set linkStore.valkey.enabled=true --set externalPinning=true > "$WORK/r3.yaml"
assert_contains "$WORK/r3.yaml" 'replicas: 3' "several replicas render"
assert_contains "$WORK/r3.yaml" '^    type: RollingUpdate$' "several replicas upgrade without downtime"
assert_absent  "$WORK/r3.yaml" '^    type: Recreate$' "no Recreate with several replicas"
tpl -f "$WORK/ingress-values.yaml" --set replicaCount=2 --set ingress.stickySessions=true --set linkStore.valkey.enabled=true > "$WORK/ingress-sticky.yaml"
assert_contains "$WORK/ingress-sticky.yaml" 'replicas: 2' "pinned ingress allows several replicas"
tpl --set gate.value="$GATE" --set replicaCount=2 --set linkStore.valkey.enabled=true --set service.sessionAffinity=ClientIP \
  --show-only templates/service.yaml > "$WORK/service-affinity.yaml"
assert_contains "$WORK/service-affinity.yaml" 'sessionAffinity: ClientIP' "ClientIP affinity pins browsers at the Service"
assert_contains "$WORK/service-affinity.yaml" 'timeoutSeconds: 10800' "ClientIP affinity keeps the three-hour default"
tpl --set gate.value="$GATE" --set replicaCount=2 --set linkStore.valkey.enabled=true --set service.sessionAffinity=ClientIP > "$WORK/affinity-replicas.yaml"
assert_contains "$WORK/affinity-replicas.yaml" 'replicas: 2' "ClientIP affinity allows several replicas"
tpl --set gate.value="$GATE" --show-only templates/service.yaml > "$WORK/service-default.yaml"
assert_absent  "$WORK/service-default.yaml" 'sessionAffinity' "no Service affinity by default"

echo "== case 7b: PodDisruptionBudget and spreading follow replicaCount =="
tpl --set gate.value="$GATE" --set replicaCount=2 --set linkStore.valkey.enabled=true --set externalPinning=true > "$WORK/pdb-auto.yaml"
assert_contains "$WORK/pdb-auto.yaml" '^kind: PodDisruptionBudget' "several replicas get a PDB automatically"
assert_contains "$WORK/pdb-auto.yaml" 'maxUnavailable: 1' "the automatic PDB allows one pod down"
tpl --set gate.value="$GATE" --set replicaCount=2 --set linkStore.valkey.enabled=true --set externalPinning=true --set pdb.create=false > "$WORK/pdb-off.yaml"
assert_absent  "$WORK/pdb-off.yaml" '^kind: PodDisruptionBudget' "pdb.create=false renders no PDB with several replicas"
tpl --set gate.value="$GATE" --set replicaCount=2 --set linkStore.valkey.enabled=true --set externalPinning=true \
  --show-only templates/deployment.yaml > "$WORK/spread-auto.yaml"
assert_contains "$WORK/spread-auto.yaml" 'topologySpreadConstraints:' "several replicas spread by default"
assert_contains "$WORK/spread-auto.yaml" 'topologyKey: kubernetes.io/hostname' "spreading is per node"
assert_contains "$WORK/spread-auto.yaml" 'whenUnsatisfiable: ScheduleAnyway' "spreading is soft"
tpl --set gate.value="$GATE" --set replicaCount=2 --set linkStore.valkey.enabled=true --set externalPinning=true \
  --set-json 'topologySpreadConstraints=[]' --show-only templates/deployment.yaml > "$WORK/spread-off.yaml"
assert_absent  "$WORK/spread-off.yaml" 'topologySpreadConstraints' "an empty list turns spreading off"
tpl --set gate.value="$GATE" --show-only templates/deployment.yaml > "$WORK/spread-one.yaml"
assert_absent  "$WORK/spread-one.yaml" 'topologySpreadConstraints' "one replica needs no spreading"
tpl --set gate.value="$GATE" --set-json 'topologySpreadConstraints=[{"maxSkew":2,"topologyKey":"topology.kubernetes.io/zone","whenUnsatisfiable":"DoNotSchedule"}]' \
  --show-only templates/deployment.yaml > "$WORK/spread-custom.yaml"
assert_contains "$WORK/spread-custom.yaml" 'topology.kubernetes.io/zone' "operator constraints render as given"

echo "== case 8: custom port + digest pin =="
tpl --set gate.value="$GATE" --set service.port=9000 > "$WORK/port.yaml"
assert_contains "$WORK/port.yaml" 'value: "9000"' "GALIOT_PORT follows service.port"
assert_contains "$WORK/port.yaml" 'containerPort: 9000' "containerPort follows service.port"
tpl --set gate.value="$GATE" --set image.digest=sha256:abc123 > "$WORK/digest.yaml"
assert_contains "$WORK/digest.yaml" 'image: ghcr.io/fiztoz/galiot@sha256:abc123' "digest pin wins over tag"
tpl --set gate.value="$GATE" --set image.digest=sha256:abc123 --set image.tag=0.5.1 > "$WORK/digest-and-tag.yaml"
assert_contains "$WORK/digest-and-tag.yaml" 'image: ghcr.io/fiztoz/galiot@sha256:abc123' "digest pin wins over an explicit tag"
assert_contains "$WORK/default.yaml" 'image: ghcr.io/fiztoz/galiot@sha256:[0-9a-f]\{64\}$' "default image is the annotated digest"
tpl --set gate.value="$GATE" --set image.tag=0.5.1 > "$WORK/tag.yaml"
assert_contains "$WORK/tag.yaml" 'image: ghcr.io/fiztoz/galiot:0.5.1$' "explicit tag beats the annotated digest"
assert_absent "$WORK/tag.yaml" 'image: ghcr.io/fiztoz/galiot@' "explicit tag renders no digest"
# Without the annotation the chart falls back to the appVersion tag.
cp -R "$CHART" "$WORK/chart-no-annotation"
sed -i.bak '/^annotations:/,/galiot\/image-digest:/d' "$WORK/chart-no-annotation/Chart.yaml"
helm template galiot "$WORK/chart-no-annotation" --set gate.value="$GATE" > "$WORK/no-annotation.yaml"
assert_contains "$WORK/no-annotation.yaml" 'image: ghcr.io/fiztoz/galiot:[0-9][0-9.]*$' "no annotation falls back to the appVersion tag"

echo "== case 9: branding (name + inline SVG logo) =="
cat > "$WORK/branding-values.yaml" <<EOF
gate:
  value: "$GATE"
branding:
  name: Acme Explorer
  tagline: Company object storage
  logo:
    svg: '<svg viewBox="0 0 8 8"><rect width="8" height="8"/></svg>'
EOF
tpl -f "$WORK/branding-values.yaml" > "$WORK/branded.yaml"
assert_contains "$WORK/branded.yaml" '^kind: ConfigMap' "branding ConfigMap renders"
assert_contains "$WORK/branded.yaml" 'name: GALIOT_BRAND_NAME' "brand name env renders"
assert_contains "$WORK/branded.yaml" 'value: "Acme Explorer"' "brand name value renders"
assert_contains "$WORK/branded.yaml" 'name: GALIOT_BRAND_TAGLINE' "tagline env renders"
assert_contains "$WORK/branded.yaml" 'value: "/etc/galiot/branding/logo.svg"' "logo env points at the mount"
assert_contains "$WORK/branded.yaml" 'mountPath: /etc/galiot/branding' "logo volume is mounted"
assert_contains "$WORK/branded.yaml" 'name: galiot-branding' "volume names the rendered ConfigMap"
assert_contains "$WORK/branded.yaml" 'checksum/branding' "logo change rolls the pods"

echo "== case 10: branding (existing ConfigMap, png key) =="
tpl --set gate.value="$GATE" --set branding.logo.existingConfigMap=acme-logo --set branding.logo.key=logo.png > "$WORK/branded-existing.yaml"
assert_absent  "$WORK/branded-existing.yaml" '^kind: ConfigMap' "no chart ConfigMap for existingConfigMap"
assert_contains "$WORK/branded-existing.yaml" 'value: "/etc/galiot/branding/logo.png"' "logo env follows the custom key"
assert_contains "$WORK/branded-existing.yaml" 'name: acme-logo' "volume names the existing ConfigMap"
assert_contains "$WORK/branded-existing.yaml" 'key: logo.png' "volume items select the custom key"

echo "== case 11: preset connection defaults =="
tpl --set gate.value="$GATE" --set preset.endpoint=https://s3.example.com --set preset.region=eu-central-1 --set preset.pathStyle=true > "$WORK/preset.yaml"
assert_contains "$WORK/preset.yaml" 'name: GALIOT_PRESET_ENDPOINT' "preset endpoint env renders"
assert_contains "$WORK/preset.yaml" 'value: "https://s3.example.com"' "preset endpoint value renders"
assert_contains "$WORK/preset.yaml" 'name: GALIOT_PRESET_REGION' "preset region env renders"
assert_contains "$WORK/preset.yaml" 'value: "eu-central-1"' "preset region value renders"
assert_contains "$WORK/preset.yaml" 'name: GALIOT_PRESET_PATH_STYLE' "preset path-style env renders"
assert_contains "$WORK/preset.yaml" 'value: "1"' "path-style uses the 1 convention"
tpl --set gate.value="$GATE" --set preset.pathStyle=false > "$WORK/preset-virtual.yaml"
[[ "$(grep -A1 'name: GALIOT_PRESET_PATH_STYLE$' "$WORK/preset-virtual.yaml" | tail -1 | tr -d ' ')" == 'value:"0"' ]] \
  || { echo "FAIL: preset.pathStyle=false must reach the server as 0"; exit 1; }
ok "an explicit preset.pathStyle=false reaches the server"

echo "== case 12: Gateway API (cross-namespace + ReferenceGrant) =="
cat > "$WORK/gateway-values.yaml" <<EOF
gate:
  value: "$GATE"
gateway:
  enabled: true
  parentRefs:
    - name: corp-gateway
      namespace: gateway-system
      sectionName: https
  hostnames:
    - galiot.example.com
  referenceGrant:
    create: true
    namespace: gateway-system
EOF
tpl -f "$WORK/gateway-values.yaml" > "$WORK/gateway.yaml"
assert_contains "$WORK/gateway.yaml" '^kind: HTTPRoute' "HTTPRoute renders when enabled"
assert_contains "$WORK/gateway.yaml" 'apiVersion: gateway.networking.k8s.io/v1$' "HTTPRoute uses the GA v1 API"
assert_contains "$WORK/gateway.yaml" 'name: corp-gateway' "parentRef names the Gateway"
assert_contains "$WORK/gateway.yaml" 'namespace: gateway-system' "cross-namespace parentRef renders"
assert_contains "$WORK/gateway.yaml" 'sectionName: https' "listener sectionName renders"
assert_contains "$WORK/gateway.yaml" '- galiot.example.com' "hostname renders"
assert_contains "$WORK/gateway.yaml" '^kind: ReferenceGrant' "ReferenceGrant renders for cross-namespace"
assert_contains "$WORK/gateway.yaml" 'apiVersion: gateway.networking.k8s.io/v1beta1' "ReferenceGrant uses v1beta1"

echo "== case 12b: Gateway API (same namespace, empty hostnames) =="
cat > "$WORK/gateway-local-values.yaml" <<EOF
gate:
  value: "$GATE"
gateway:
  enabled: true
  parentRefs:
    - name: corp-gateway
  hostnames: []
EOF
tpl -f "$WORK/gateway-local-values.yaml" > "$WORK/gateway-local.yaml"
assert_absent  "$WORK/gateway-local.yaml" '^kind: ReferenceGrant' "no grant for same-namespace attachment"
assert_absent  "$WORK/gateway-local.yaml" 'hostnames:' "empty hostnames list is omitted"
assert_contains "$WORK/gateway-local.yaml" 'name: corp-gateway' "parentRef still renders"

echo "== case 12c: Gateway API pins browsers with several replicas =="
assert_absent  "$WORK/gateway-local.yaml" 'sessionPersistence:' "one replica needs no pinning"
tpl -f "$WORK/gateway-local-values.yaml" --set replicaCount=2 --set linkStore.valkey.enabled=true > "$WORK/gateway-sticky.yaml"
assert_contains "$WORK/gateway-sticky.yaml" '^      sessionPersistence:$' "several replicas pin browsers by default"
assert_contains "$WORK/gateway-sticky.yaml" 'sessionName: "galiot-pod"' "default cookie name renders"
assert_contains "$WORK/gateway-sticky.yaml" 'type: Cookie' "pinning uses a gateway cookie"
assert_contains "$WORK/gateway-sticky.yaml" 'lifetimeType: Session' "cookie lasts for the browser session"
tpl -f "$WORK/gateway-local-values.yaml" --set replicaCount=2 --set linkStore.valkey.enabled=true --set gateway.sessionPersistence.enabled=false \
  --show-only templates/httproute.yaml > "$WORK/gateway-unpinned.yaml"
assert_absent  "$WORK/gateway-unpinned.yaml" 'sessionPersistence:' "explicit false turns pinning off"
tpl -f "$WORK/gateway-local-values.yaml" --set gateway.sessionPersistence.enabled=true \
  --set gateway.sessionPersistence.sessionName=acme-pod --show-only templates/httproute.yaml > "$WORK/gateway-forced.yaml"
assert_contains "$WORK/gateway-forced.yaml" 'sessionName: "acme-pod"' "explicit true pins one replica with a custom cookie"
assert_contains "$WORK/gateway-sticky.yaml" 'kind: Gateway$' "parentRef group and kind are explicit (no GitOps drift)"
assert_contains "$WORK/gateway-sticky.yaml" '^          weight: 1$' "backendRef defaults are explicit (no GitOps drift)"
assert_absent  "$WORK/gateway-sticky.yaml" 'BackendTrafficPolicy' "the gatewayAPI provider adds no Envoy policy"

echo "== case 12d: Envoy Gateway pins browsers on standard-channel CRDs =="
tpl -f "$WORK/gateway-local-values.yaml" --set replicaCount=2 --set linkStore.valkey.enabled=true \
  --set gateway.sessionPersistence.provider=envoyGateway \
  --set-json 'gateway.sessionPersistence.envoyGateway.extraSpec={"timeout":{"http":{"requestTimeout":"0s"}}}' > "$WORK/gateway-envoy.yaml"
assert_contains "$WORK/gateway-envoy.yaml" '^kind: BackendTrafficPolicy' "envoyGateway provider renders a BackendTrafficPolicy"
assert_absent  "$WORK/gateway-envoy.yaml" 'sessionPersistence:' "envoyGateway provider leaves the HTTPRoute without sessionPersistence"
assert_contains "$WORK/gateway-envoy.yaml" 'type: ConsistentHash' "policy hashes consistently"
assert_contains "$WORK/gateway-envoy.yaml" 'name: galiot-pod' "policy hashes on the pinning cookie"
assert_contains "$WORK/gateway-envoy.yaml" 'ttl: 24h' "generated cookie has a TTL"
assert_contains "$WORK/gateway-envoy.yaml" 'kind: HTTPRoute' "policy targets the chart's HTTPRoute"
assert_contains "$WORK/gateway-envoy.yaml" 'requestTimeout: 0s' "extraSpec merges into the policy"
tpl -f "$WORK/gateway-local-values.yaml" --set gateway.sessionPersistence.provider=envoyGateway > "$WORK/gateway-envoy-single.yaml"
assert_absent  "$WORK/gateway-envoy-single.yaml" 'BackendTrafficPolicy' "one replica needs no Envoy policy"

echo "== case 13: share links in Redis =="
assert_absent  "$WORK/default.yaml" 'name: GALIOT_REDIS_URL' "links stay in memory by default"
tpl --set gate.value="$GATE" --set replicaCount=2 --set externalPinning=true --set linkStore.redis.existingSecret=galiot-redis > "$WORK/redis.yaml"
assert_contains "$WORK/redis.yaml" 'name: GALIOT_REDIS_URL' "Redis URL env renders"
assert_contains "$WORK/redis.yaml" 'name: galiot-redis' "Redis URL comes from the operator's Secret"
assert_contains "$WORK/redis.yaml" 'key: url' "Redis Secret key defaults to url"
tpl --set gate.value="$GATE" --set linkStore.redis.existingSecret=galiot-redis --set linkStore.redis.existingSecretKey=connection \
  --show-only templates/deployment.yaml > "$WORK/redis-key.yaml"
assert_contains "$WORK/redis-key.yaml" 'key: connection' "custom Redis Secret key renders"
assert_absent  "$WORK/redis.yaml" '^kind: StatefulSet' "your own Redis starts no Valkey"
assert_contains "$WORK/redis.yaml" 'name: GALIOT_LINK_KEY' "Galiot gets the link key with your Redis"
assert_contains "$WORK/redis.yaml" 'name: galiot-link-key$' "chart generates the link key Secret"
assert_contains "$WORK/redis.yaml" '^  key: "' "link key Secret holds a generated key"
assert_absent  "$WORK/default.yaml" 'GALIOT_LINK_KEY' "memory links need no link key"
assert_absent  "$WORK/default.yaml" 'link-key' "no link key Secret with memory links"
tpl --set gate.value="$GATE" --set linkStore.redis.existingSecret=galiot-redis \
  --set linkStore.key.existingSecret=my-link-key --set linkStore.key.existingSecretKey=secret > "$WORK/link-key-existing.yaml"
assert_absent  "$WORK/link-key-existing.yaml" 'name: galiot-link-key$' "existing link key Secret replaces the generated one"
assert_contains "$WORK/link-key-existing.yaml" 'name: my-link-key$' "Galiot reads the operator's link key Secret"
assert_contains "$WORK/link-key-existing.yaml" 'key: secret$' "custom link key Secret key renders"

echo "== case 13b: metrics for the operator's Prometheus =="
assert_absent  "$WORK/default.yaml" 'GALIOT_METRICS_PORT' "metrics are off by default"
assert_absent  "$WORK/default.yaml" 'name: metrics$' "no metrics port by default"
assert_absent  "$WORK/default.yaml" '^kind: PodMonitor' "no PodMonitor by default"
tpl --set gate.value="$GATE" --set metrics.enabled=true > "$WORK/metrics.yaml"
[[ "$(grep -A1 'name: GALIOT_METRICS_PORT$' "$WORK/metrics.yaml" | tail -1 | tr -d ' ')" == 'value:"9464"' ]] \
  || { echo "FAIL: metrics.enabled does not set GALIOT_METRICS_PORT to 9464"; exit 1; }
ok "metrics.enabled sets the metrics port"
assert_contains "$WORK/metrics.yaml" 'containerPort: 9464$' "the pod names the metrics port"
assert_absent  "$WORK/metrics.yaml" '^kind: PodMonitor' "metrics alone need no Prometheus Operator"
tpl --set gate.value="$GATE" --set metrics.enabled=true --show-only templates/service.yaml > "$WORK/metrics-service.yaml"
assert_absent  "$WORK/metrics-service.yaml" 'metrics\|9464' "the Service never exposes the metrics port"
tpl --set gate.value="$GATE" --set metrics.enabled=true --set metrics.port=9100 --set metrics.podMonitor.enabled=true \
  --set metrics.podMonitor.interval=15s --set metrics.podMonitor.labels.release=prom > "$WORK/metrics-podmonitor.yaml"
assert_contains "$WORK/metrics-podmonitor.yaml" '^kind: PodMonitor' "PodMonitor renders when enabled"
assert_contains "$WORK/metrics-podmonitor.yaml" '^    - port: metrics$' "PodMonitor reads the named pod port"
assert_contains "$WORK/metrics-podmonitor.yaml" 'interval: "15s"' "PodMonitor interval renders"
assert_contains "$WORK/metrics-podmonitor.yaml" '^    release: prom$' "PodMonitor carries the operator's labels"
assert_contains "$WORK/metrics-podmonitor.yaml" 'containerPort: 9100$' "custom metrics port renders"
tpl --show-only templates/networkpolicy.yaml --set gate.value="$GATE" --set metrics.enabled=true --set networkPolicy.enabled=true \
  --set-json 'networkPolicy.metricsFrom=[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"monitoring"}}}]' > "$WORK/metrics-netpol.yaml"
assert_contains "$WORK/metrics-netpol.yaml" 'port: 9464$' "the policy admits the metrics port"
assert_contains "$WORK/metrics-netpol.yaml" 'kubernetes.io/metadata.name: monitoring$' "only from metricsFrom"
[[ "$(grep -c '^      from:$' "$WORK/metrics-netpol.yaml")" == 1 ]] || { echo "FAIL: metricsFrom must limit the metrics port only"; exit 1; }
ok "metricsFrom leaves the HTTP port rule alone"
assert_absent  "$WORK/netpol.yaml" '9464' "no metrics rule while metrics are off"
assert_render_fails "network policy that would block Prometheus" --set gate.value="$GATE" --set metrics.enabled=true --set networkPolicy.enabled=true
assert_render_fails "empty metricsFrom peer" --set gate.value="$GATE" --set metrics.enabled=true --set networkPolicy.enabled=true \
  --set-json 'networkPolicy.metricsFrom=[{}]'
assert_render_fails "PodMonitor without metrics" --set gate.value="$GATE" --set metrics.podMonitor.enabled=true
assert_render_fails "metrics on the app's port" --set gate.value="$GATE" --set metrics.enabled=true --set metrics.port=8788
assert_render_fails "privileged metrics port" --set gate.value="$GATE" --set metrics.enabled=true --set metrics.port=90
assert_render_fails "metrics port set twice" --set gate.value="$GATE" --set metrics.enabled=true \
  --set-json 'extraEnv=[{"name":"GALIOT_METRICS_PORT","value":"9100"}]'
assert_schema_rejects "misspelled metrics key" --set gate.value="$GATE" --set metrics.enable=true
assert_schema_rejects "string metrics.enabled" --set gate.value="$GATE" --set-string metrics.enabled=true

echo "== case 14: Valkey run by the chart =="
assert_absent  "$WORK/default.yaml" 'valkey' "no Valkey by default"
tpl --set gate.value="$GATE" --set replicaCount=2 --set linkStore.valkey.enabled=true --set externalPinning=true > "$WORK/valkey.yaml"
assert_contains "$WORK/valkey.yaml" '^kind: StatefulSet' "Valkey StatefulSet renders"
assert_contains "$WORK/valkey.yaml" '^  replicas: 1$' "exactly one Valkey pod"
assert_contains "$WORK/valkey.yaml" 'image: "valkey/valkey:[0-9.]*-alpine@sha256:[0-9a-f]\{64\}"' "Valkey image is digest-pinned"
assert_contains "$WORK/valkey.yaml" 'name: galiot-valkey$' "Valkey Service and Secret render"
assert_contains "$WORK/valkey.yaml" '^  password: "' "chart generates a Valkey password"
assert_contains "$WORK/valkey.yaml" '- \$(VALKEY_PASSWORD)$' "Valkey requires the password"
assert_contains "$WORK/valkey.yaml" '- noeviction$' "Valkey never evicts a live link"
assert_contains "$WORK/valkey.yaml" 'emptyDir: {}' "no PersistentVolume by default"
assert_absent  "$WORK/valkey.yaml" 'volumeClaimTemplates' "no claim without persistence"
assert_contains "$WORK/valkey.yaml" 'name: GALIOT_VALKEY_PASSWORD' "Galiot reads the Valkey password from the Secret"
assert_contains "$WORK/valkey.yaml" 'value: "redis://default:\$(GALIOT_VALKEY_PASSWORD)@galiot-valkey:6379/0"' "Galiot connects to the chart's Valkey"
assert_contains "$WORK/valkey.yaml" 'app.kubernetes.io/name: galiot-valkey' "Valkey has its own selector"
assert_contains "$WORK/valkey.yaml" 'readOnlyRootFilesystem: true' "Valkey root filesystem read-only"
assert_contains "$WORK/valkey.yaml" 'name: GALIOT_LINK_KEY' "Galiot gets the link key with Valkey"
tpl --set gate.value="$GATE" --set linkStore.valkey.enabled=true --show-only templates/valkey-statefulset.yaml > "$WORK/valkey-pod.yaml"
assert_absent  "$WORK/valkey-pod.yaml" 'link-key' "the Valkey pod never reads the link key"
assert_contains "$WORK/valkey-pod.yaml" 'readOnlyRootFilesystem: true' "the Valkey pod root filesystem is read-only"
assert_contains "$WORK/valkey-pod.yaml" 'runAsNonRoot: true' "the Valkey pod runs as non-root"
assert_contains "$WORK/valkey-pod.yaml" 'automountServiceAccountToken: false' "the Valkey pod mounts no ServiceAccount token"
assert_contains "$WORK/valkey-pod.yaml" 'memory: 256Mi' "the Valkey pod has a memory limit"
assert_absent  "$WORK/valkey-pod.yaml" ' -a ' "the Valkey probes keep the password off the command line"
assert_contains "$WORK/valkey-pod.yaml" 'name: VALKEYCLI_AUTH' "valkey-cli reads the password from its environment"
[[ "$(grep -c 'valkey-cli ping' "$WORK/valkey-pod.yaml")" == 2 ]] || { echo "FAIL: readiness and liveness should both run valkey-cli ping"; exit 1; }
ok "readiness and liveness both exec valkey-cli ping"
assert_absent  "$WORK/valkey-pod.yaml" 'tcpSocket' "Valkey liveness no longer needs network admission"
tpl --set gate.value="$GATE" --set linkStore.valkey.enabled=true > "$WORK/valkey-isolated.yaml"
[[ "$(grep -c '^kind: NetworkPolicy' "$WORK/valkey-isolated.yaml")" == 1 ]] || { echo "FAIL: Valkey should get a NetworkPolicy without networkPolicy.enabled"; exit 1; }
ok "Valkey is isolated by default even with networkPolicy.enabled off"
tpl --set gate.value="$GATE" --set linkStore.valkey.enabled=true --set linkStore.valkey.networkPolicy.enabled=false > "$WORK/valkey-open.yaml"
assert_absent  "$WORK/valkey-open.yaml" '^kind: NetworkPolicy' "linkStore.valkey.networkPolicy.enabled=false turns the Valkey policy off"
tpl --set gate.value="$GATE" --set linkStore.valkey.enabled=true --show-only templates/valkey-networkpolicy.yaml > "$WORK/valkey-policy.yaml"
assert_contains "$WORK/valkey-policy.yaml" '^kind: NetworkPolicy' "the Valkey policy renders on its own"
assert_contains "$WORK/valkey-policy.yaml" '^      app.kubernetes.io/name: galiot-valkey$' "the Valkey policy selects the Valkey pod"
assert_contains "$WORK/valkey-policy.yaml" '^              app.kubernetes.io/name: galiot$' "only Galiot pods may reach Valkey"
assert_contains "$WORK/valkey-policy.yaml" 'port: 6379' "the Valkey policy opens only the Valkey port"
tpl --set gate.value="$GATE" --set linkStore.valkey.enabled=true --set linkStore.valkey.persistence.enabled=true \
  --set linkStore.valkey.persistence.size=5Gi --set linkStore.valkey.persistence.storageClass=fast \
  --show-only templates/valkey-statefulset.yaml > "$WORK/valkey-pvc.yaml"
assert_contains "$WORK/valkey-pvc.yaml" 'volumeClaimTemplates' "persistence adds a claim"
assert_contains "$WORK/valkey-pvc.yaml" 'storage: "5Gi"' "claim size renders"
assert_contains "$WORK/valkey-pvc.yaml" 'storageClassName: "fast"' "claim StorageClass renders"
assert_absent  "$WORK/valkey-pvc.yaml" 'emptyDir' "persistence replaces the emptyDir"
assert_contains "$WORK/valkey-pvc.yaml" '"yes"' "persistence turns on the append-only file"
tpl --set gate.value="$GATE" --set linkStore.valkey.enabled=true \
  --set linkStore.valkey.auth.existingSecret=my-valkey --set linkStore.valkey.auth.existingSecretKey=pw > "$WORK/valkey-existing.yaml"
[[ "$(grep -c '^kind: Secret' "$WORK/valkey-existing.yaml")" == 2 ]] || { echo "FAIL: existingSecret should leave only the gate and link key Secrets"; exit 1; }
ok "existingSecret leaves only the gate and link key Secrets"
[[ "$(grep -c 'name: my-valkey' "$WORK/valkey-existing.yaml")" == 3 ]] || { echo "FAIL: Valkey and Galiot must both read my-valkey"; exit 1; }
ok "Valkey and Galiot both read the operator's password Secret"
assert_contains "$WORK/valkey-existing.yaml" 'key: pw' "custom password key renders"
tpl --set gate.value="$GATE" --set linkStore.valkey.enabled=true --set networkPolicy.enabled=true \
  --set-json 'networkPolicy.egress=[{"to":[{"ipBlock":{"cidr":"10.0.0.5/32"}}],"ports":[{"protocol":"TCP","port":443}]}]' > "$WORK/valkey-netpol.yaml"
[[ "$(grep -c '^kind: NetworkPolicy' "$WORK/valkey-netpol.yaml")" == 2 ]] || { echo "FAIL: expected Galiot and Valkey NetworkPolicies"; exit 1; }
ok "Valkey gets its own NetworkPolicy"
assert_contains "$WORK/valkey-netpol.yaml" 'cidr: 10.0.0.5/32' "operator egress rules are kept"
assert_contains "$WORK/valkey-netpol.yaml" 'port: 6379' "Galiot may reach Valkey when egress is managed"
tpl --set gate.value="$GATE" --set linkStore.valkey.enabled=true --set networkPolicy.enabled=true \
  --show-only templates/networkpolicy.yaml > "$WORK/valkey-netpol-open.yaml"
assert_absent  "$WORK/valkey-netpol-open.yaml" '- Egress' "unmanaged egress stays unmanaged with Valkey"

echo "== case 15: generated Secrets are new on every render =="
# A known limit of Helm's lookup: under `helm template` (Argo CD) it finds no
# live Secret, so the generated password changes on each render. This
# documents the hazard the README's GitOps section works around. Hashes only;
# the values are never printed.
tpl --set gate.value="$GATE" --set linkStore.valkey.enabled=true --show-only templates/valkey-secret.yaml | sha256sum > "$WORK/valkey-secret-1.sha"
tpl --set gate.value="$GATE" --set linkStore.valkey.enabled=true --show-only templates/valkey-secret.yaml | sha256sum > "$WORK/valkey-secret-2.sha"
if cmp -s "$WORK/valkey-secret-1.sha" "$WORK/valkey-secret-2.sha"; then
  echo "FAIL: the generated Valkey Secret did not change between renders (lookup limit gone? update the GitOps docs)"; exit 1
fi
ok "generated Valkey Secret changes on every helm template render"

echo "== negative renders (must fail) =="
assert_render_fails "no gate configured"
assert_render_fails "boolean false needs a token" --set gate.open=false
assert_render_fails "string false" --set-string gate.open=false
assert_render_fails "string true" --set-string gate.open=true
assert_render_fails "numeric gate mode" --set gate.open=1
assert_render_fails "numeric zero with a token" --set gate.open=0 --set gate.existingSecret=my-gate
assert_render_fails "null gate mode with a token" --set gate.open=null --set gate.existingSecret=my-gate
assert_render_fails "egress rules must be a list" --set gate.existingSecret=my-gate --set networkPolicy.enabled=true --set-string networkPolicy.egress=false
assert_render_fails "null egress rule" --set gate.existingSecret=my-gate --set networkPolicy.enabled=true --set-json 'networkPolicy.egress=[null]'
assert_render_fails "gate.value + gate.existingSecret" --set gate.value="$GATE" --set gate.existingSecret=my-gate
assert_render_fails "gate.open + gate.value" --set gate.open=true --set gate.value="$GATE"
assert_render_fails "privileged port 80" --set gate.value="$GATE" --set service.port=80
assert_render_fails "empty existingSecretKey" --set gate.existingSecret=my-gate --set gate.existingSecretKey=""
cat > "$WORK/branding-both-values.yaml" <<EOF
gate:
  value: "$GATE"
branding:
  logo:
    svg: '<svg viewBox="0 0 8 8"/>'
    existingConfigMap: acme-logo
EOF
assert_render_fails "branding.logo.svg + existingConfigMap" -f "$WORK/branding-both-values.yaml"
assert_render_fails "overlong branding.name" --set gate.value="$GATE" --set branding.name="$(printf 'x%.0s' $(seq 1 65))"
assert_render_fails "string preset.pathStyle" --set gate.value="$GATE" --set-string preset.pathStyle=false
cat > "$WORK/gateway-noparents-values.yaml" <<EOF
gate:
  value: "$GATE"
gateway:
  enabled: true
  parentRefs: []
EOF
assert_render_fails "gateway.enabled without parentRefs" -f "$WORK/gateway-noparents-values.yaml"
cat > "$WORK/gateway-nograntns-values.yaml" <<EOF
gate:
  value: "$GATE"
gateway:
  enabled: true
  parentRefs:
    - name: corp-gateway
  referenceGrant:
    create: true
EOF
assert_render_fails "referenceGrant.create without namespace" -f "$WORK/gateway-nograntns-values.yaml"
assert_render_fails "negative replicaCount" --set gate.value="$GATE" --set replicaCount=-1
assert_render_fails "fractional replicaCount" --set gate.value="$GATE" --set replicaCount=1.5
assert_render_fails "several replicas behind an unpinned ingress" -f "$WORK/ingress-values.yaml" --set replicaCount=2 --set linkStore.valkey.enabled=true
assert_render_fails "string ingress.stickySessions" -f "$WORK/ingress-values.yaml" --set replicaCount=2 --set linkStore.valkey.enabled=true --set-string ingress.stickySessions=true
assert_render_fails "string sessionPersistence.enabled" -f "$WORK/gateway-local-values.yaml" --set-string gateway.sessionPersistence.enabled=true
assert_render_fails "unknown sessionPersistence provider" -f "$WORK/gateway-local-values.yaml" --set gateway.sessionPersistence.provider=nginx
assert_render_fails "malformed Envoy cookie TTL" -f "$WORK/gateway-local-values.yaml" --set replicaCount=2 --set linkStore.valkey.enabled=true \
  --set gateway.sessionPersistence.provider=envoyGateway --set gateway.sessionPersistence.envoyGateway.cookieTTL=forever
assert_render_fails "extraSpec overriding the load balancer" -f "$WORK/gateway-local-values.yaml" --set replicaCount=2 --set linkStore.valkey.enabled=true \
  --set gateway.sessionPersistence.provider=envoyGateway --set gateway.sessionPersistence.envoyGateway.extraSpec.loadBalancer.type=RoundRobin
assert_render_fails "empty sessionName while pinning" -f "$WORK/gateway-local-values.yaml" --set replicaCount=2 --set linkStore.valkey.enabled=true --set gateway.sessionPersistence.sessionName=""
assert_render_fails "empty Redis Secret key" --set gate.value="$GATE" --set linkStore.redis.existingSecret=galiot-redis --set linkStore.redis.existingSecretKey=""
assert_render_fails "string pdb.create" --set gate.value="$GATE" --set-string pdb.create=true
assert_render_fails "several replicas with nothing pinning browsers" --set gate.value="$GATE" --set replicaCount=2 --set linkStore.valkey.enabled=true
assert_render_fails "invalid service.sessionAffinity" --set gate.value="$GATE" --set service.sessionAffinity=Sticky
assert_render_fails "string externalPinning" --set gate.value="$GATE" --set-string externalPinning=true
assert_render_fails "several replicas without a link store" --set gate.value="$GATE" --set replicaCount=2
assert_render_fails "both link stores" --set gate.value="$GATE" --set linkStore.valkey.enabled=true --set linkStore.redis.existingSecret=galiot-redis
assert_render_fails "string linkStore.valkey.enabled" --set gate.value="$GATE" --set-string linkStore.valkey.enabled=true
assert_render_fails "malformed Valkey maxMemory" --set gate.value="$GATE" --set linkStore.valkey.enabled=true --set linkStore.valkey.maxMemory=lots
assert_render_fails "empty Valkey password key" --set gate.value="$GATE" --set linkStore.valkey.enabled=true \
  --set linkStore.valkey.auth.existingSecret=my-valkey --set linkStore.valkey.auth.existingSecretKey=""
assert_render_fails "link key given as a value" --set gate.value="$GATE" --set linkStore.valkey.enabled=true \
  --set-string linkStore.key="$(openssl rand -hex 32)"
assert_render_fails "empty link key Secret key" --set gate.value="$GATE" --set linkStore.valkey.enabled=true \
  --set linkStore.key.existingSecret=my-link-key --set linkStore.key.existingSecretKey=""
assert_render_fails "Valkey persistence without a size" --set gate.value="$GATE" --set linkStore.valkey.enabled=true \
  --set linkStore.valkey.persistence.enabled=true --set linkStore.valkey.persistence.size=""
# values.schema.json rejects a misspelled key under a strict object.
assert_schema_rejects "misspelled linkStore.valkey.persistence key" --set gate.value="$GATE" --set linkStore.valkey.persistance.enabled=true
assert_schema_rejects "misspelled pdb key" --set gate.value="$GATE" --set pdb.maxUnavaliable=1
assert_schema_rejects "misspelled networkPolicy key" --set gate.value="$GATE" --set networkPolicy.ingresFrom=null
assert_schema_rejects "misspelled gateway.sessionPersistence key" --set gate.value="$GATE" --set gateway.sessionPersistance.enabled=true
assert_schema_rejects "misspelled linkStore.valkey.networkPolicy key" --set gate.value="$GATE" --set linkStore.valkey.networkPolicy.enable=false
assert_schema_rejects "wrong type: replicaCount as a string" --set gate.value="$GATE" --set-string replicaCount=2
assert_schema_rejects "wrong type: pdb.maxUnavailable as a boolean" --set gate.value="$GATE" --set pdb.maxUnavailable=true

KUBECONFORM="${KUBECONFORM:-$(command -v kubeconform || true)}"
if [[ -n "$KUBECONFORM" ]]; then
  echo "== kubeconform schema validation =="
  # Schemas come from the repo: fetching about 250 per run made the check fail
  # whenever one download did. A kind or Kubernetes version without a schema
  # here fails; add it with scripts/update-helm-schemas.sh.
  SCHEMAS="$ROOT/tests/helm/schemas"
  KUBE_SCHEMAS="$SCHEMAS/kubernetes/{{.NormalizedKubernetesVersion}}-standalone{{.StrictSuffix}}/{{.ResourceKind}}{{.KindSuffix}}.json"
  for f in default hook-mirror existing ingress netpol netpol-legacy netpol-empty netpol-scoped pdb pdb2 open origins origins-wildcard origins-override origins-from r0 r3 ingress-sticky redis redis-key link-key-existing valkey valkey-pvc valkey-existing valkey-netpol valkey-isolated valkey-open valkey-policy service-affinity service-default affinity-replicas pdb-auto pdb-off spread-auto spread-off spread-one spread-custom port digest branded branded-existing preset preset-virtual metrics metrics-service metrics-netpol; do
    "$KUBECONFORM" -strict -summary -kubernetes-version 1.31.0 \
      -schema-location "$KUBE_SCHEMAS" "$WORK/$f.yaml"
  done
  # Gateway API, Envoy Gateway and Prometheus Operator kinds are CRDs: validate
  # against copies from the community CRD schema catalog.
  for f in gateway gateway-local gateway-sticky gateway-envoy metrics-podmonitor; do
    "$KUBECONFORM" -strict -summary -kubernetes-version 1.31.0 \
      -schema-location "$KUBE_SCHEMAS" \
      -schema-location "$SCHEMAS/crds/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json" \
      "$WORK/$f.yaml"
  done
  ok "schema validation"
else
  echo "note: kubeconform not found — skipping schema validation (CI runs it)"
fi

if [[ "$LIVE" == 1 ]]; then
  echo "== LIVE verification (scratch namespace, torn down on exit) =="
  command -v kubectl >/dev/null 2>&1 || { echo "FAIL: kubectl is not on PATH"; exit 1; }
  kubectl cluster-info >/dev/null 2>&1 || { echo "FAIL: no reachable cluster in the current kubectl context"; exit 1; }
  LIVE_NS="galiot-helm-verify-$$"
  helm install galiot "$CHART" -n "$LIVE_NS" --create-namespace \
    --set gate.value="$GATE" --wait --timeout 240s
  helm test galiot -n "$LIVE_NS" --timeout 120s
  ok "helm test passed immediately after install"
  kubectl -n "$LIVE_NS" rollout status deployment/galiot --timeout=120s
  ok "release installed and rolled out"

  kubectl -n "$LIVE_NS" port-forward svc/galiot 18788:8788 >/dev/null 2>&1 &
  PF_PID=$!
  up=0
  for _ in $(seq 1 30); do
    if curl -sf http://127.0.0.1:18788/api/health >/dev/null 2>&1; then up=1; break; fi
    sleep 0.5
  done
  [[ "$up" == 1 ]] || { echo "FAIL: port-forward never became healthy"; exit 1; }

  body="$(curl -sf http://127.0.0.1:18788/api/health)"
  [[ "$body" == *'"tokenRequired":true'* ]] || { echo "FAIL: gate not required: $body"; exit 1; }
  [[ "$body" == *'"tokenAccepted":false'* ]] || { echo "FAIL: anonymous accepted"; exit 1; }
  ok "health reports gate required, anonymous rejected"

  body="$(curl -sf -H "$HDR: probe-$RANDOM$RANDOM" http://127.0.0.1:18788/api/health)"
  [[ "$body" == *'"tokenAccepted":false'* ]] || { echo "FAIL: wrong probe accepted"; exit 1; }
  ok "wrong probe rejected"

  body="$(curl -sf -H "$HDR: $GATE" http://127.0.0.1:18788/api/health)"
  [[ "$body" == *'"tokenAccepted":true'* ]] || { echo "FAIL: configured gate rejected — Secret wiring wrong"; exit 1; }
  ok "configured gate accepted (Secret wiring proven)"

  code="$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:18788/api/s3)"
  [[ "$code" == 403 ]] || { echo "FAIL: /api/s3 without gate returned $code, expected 403"; exit 1; }
  ok "/api/s3 without gate returns 403"

  kill "$PF_PID" 2>/dev/null || true
  PF_PID=""
  echo "LIVE verification passed; tearing down $LIVE_NS"
fi

echo "PASS: $pass assertions"
