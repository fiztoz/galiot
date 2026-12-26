{{/* Expand the name of the chart. */}}
{{- define "galiot.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Fullname: release + chart, truncated to 63 chars (DNS label limit). */}}
{{- define "galiot.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/* Chart name and version as used by the chart label. */}}
{{- define "galiot.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Common labels. NOTE: never add these to spec.selector.matchLabels of an
existing Deployment — selectors are immutable. Selector labels below are a
separate, minimal set. */}}
{{- define "galiot.labels" -}}
helm.sh/chart: {{ include "galiot.chart" . }}
{{ include "galiot.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/* Selector labels — the immutable identity of the workload. */}}
{{- define "galiot.selectorLabels" -}}
app.kubernetes.io/name: {{ include "galiot.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/* Service account name. */}}
{{- define "galiot.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "galiot.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/* Image reference. Precedence: image.digest, then an explicit image.tag,
then the chart's galiot/image-digest annotation (the manifest digest of the
appVersion image, checked by chart-release.yml), then the appVersion tag. */}}
{{- define "galiot.image" -}}
{{- $annotated := (index (.Chart.Annotations | default dict) "galiot/image-digest") | default "" -}}
{{- if .Values.image.digest }}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest }}
{{- else if .Values.image.tag }}
{{- printf "%s:%s" .Values.image.repository .Values.image.tag }}
{{- else if $annotated }}
{{- printf "%s@%s" .Values.image.repository $annotated }}
{{- else }}
{{- printf "%s:%s" .Values.image.repository .Chart.AppVersion }}
{{- end }}
{{- end }}

{{/* Name of the Secret holding the gate token (chart-managed or existing). */}}
{{- define "galiot.gateSecretName" -}}
{{- if .Values.gate.existingSecret }}
{{- .Values.gate.existingSecret }}
{{- else }}
{{- printf "%s-gate" (include "galiot.fullname" .) }}
{{- end }}
{{- end }}

{{/* Key inside the gate Secret. */}}
{{- define "galiot.gateSecretKey" -}}
{{- if .Values.gate.existingSecret -}}
{{- .Values.gate.existingSecretKey | default "gate" -}}
{{- else -}}
gate
{{- end -}}
{{- end }}

{{/* "true" when the HTTPRoute pins each browser to one pod: the explicit
gateway.sessionPersistence.enabled, otherwise on for more than one replica.
Sessions and share links live in the pod that created them. */}}
{{/* Who sets the pinning cookie: gatewayAPI (HTTPRoute sessionPersistence)
or envoyGateway (BackendTrafficPolicy cookie hash). */}}
{{- define "galiot.sessionPersistenceProvider" -}}
{{- (.Values.gateway.sessionPersistence | default dict).provider | default "gatewayAPI" -}}
{{- end }}

{{- define "galiot.sessionPersistence" -}}
{{- $enabled := (.Values.gateway.sessionPersistence | default dict).enabled -}}
{{- if kindIs "bool" $enabled -}}
{{- if $enabled }}true{{ end -}}
{{- else if gt (int .Values.replicaCount) 1 -}}
true
{{- end -}}
{{- end }}

{{/* Fail the render on ambiguous or impossible configuration, mirroring the
server's own refusal to start. Called from deployment.yaml and the test pod. */}}
{{- define "galiot.validateConfig" -}}
{{- $g := .Values.gate -}}
{{- if not (kindIs "bool" $g.open) -}}
{{- fail "gate.open must be a boolean (true or false)." -}}
{{- end -}}
{{- $value := $g.value | toString | trim -}}
{{- if and $g.open (or $value $g.existingSecret) -}}
{{- fail "gate.open=true cannot be combined with gate.value or gate.existingSecret — pick exactly one gate mode." -}}
{{- end -}}
{{- if and $value $g.existingSecret -}}
{{- fail "Set only one of gate.value or gate.existingSecret." -}}
{{- end -}}
{{- if and (not $g.open) (not $value) (not $g.existingSecret) -}}
{{- fail "A gate is required: the server refuses a non-loopback bind without one. Set gate.value, gate.existingSecret, or gate.open=true (dangerous, unauthenticated)." -}}
{{- end -}}
{{- if and $g.existingSecret (not ($g.existingSecretKey | toString | trim)) -}}
{{- fail "gate.existingSecretKey must not be empty when gate.existingSecret is set." -}}
{{- end -}}
{{- $rate := .Values.rateLimit | default dict -}}
{{- if not (regexMatch "^[0-9]+$" (toString (kindIs "invalid" $rate.sessionsPerMinute | ternary 50 $rate.sessionsPerMinute))) -}}
{{- fail "rateLimit.sessionsPerMinute must be a whole number of new sessions per minute (0 turns the limit off)." -}}
{{- end -}}
{{- if not (regexMatch "^[0-9]+$" (toString .Values.replicaCount)) -}}
{{- fail "replicaCount must be a whole number (0 stops serving)." -}}
{{- end -}}
{{- $sp := .Values.gateway.sessionPersistence | default dict -}}
{{- if not (or (kindIs "invalid" $sp.enabled) (kindIs "bool" $sp.enabled)) -}}
{{- fail "gateway.sessionPersistence.enabled must be empty (on when replicaCount > 1), true or false." -}}
{{- end -}}
{{- if and .Values.gateway.enabled (include "galiot.sessionPersistence" .) -}}
{{- $name := $sp.sessionName | default "" | toString | trim -}}
{{- if or (not $name) (gt (len $name) 128) -}}
{{- fail "gateway.sessionPersistence.sessionName must be 1-128 characters." -}}
{{- end -}}
{{- end -}}
{{- $provider := include "galiot.sessionPersistenceProvider" . -}}
{{- if not (has $provider (list "gatewayAPI" "envoyGateway")) -}}
{{- fail "gateway.sessionPersistence.provider must be gatewayAPI or envoyGateway." -}}
{{- end -}}
{{- if eq $provider "envoyGateway" -}}
{{- $eg := $sp.envoyGateway | default dict -}}
{{- if not (regexMatch "^([0-9]+(\\.[0-9]+)?(h|m|s|ms))+$" ($eg.cookieTTL | default "" | toString)) -}}
{{- fail "gateway.sessionPersistence.envoyGateway.cookieTTL must be a duration such as 24h or 30m." -}}
{{- end -}}
{{- $extra := $eg.extraSpec | default dict -}}
{{- if not (kindIs "map" $extra) -}}
{{- fail "gateway.sessionPersistence.envoyGateway.extraSpec must be a map of BackendTrafficPolicy spec fields." -}}
{{- end -}}
{{- range list "targetRef" "targetRefs" "targetSelectors" "loadBalancer" -}}
{{- if hasKey $extra . -}}
{{- fail (printf "gateway.sessionPersistence.envoyGateway.extraSpec must not set %s: the chart sets it." .) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $valkey := (.Values.linkStore | default dict).valkey | default dict -}}
{{- if not (or (kindIs "invalid" $valkey.enabled) (kindIs "bool" $valkey.enabled)) -}}
{{- fail "linkStore.valkey.enabled must be a boolean (true or false)." -}}
{{- end -}}
{{- if and (include "galiot.externalRedis" .) (include "galiot.valkey" .) -}}
{{- fail "Set only one link store: linkStore.redis.existingSecret (your Redis) or linkStore.valkey.enabled (Valkey run by this chart)." -}}
{{- end -}}
{{- if include "galiot.externalRedis" . -}}
{{- if not (.Values.linkStore.redis.existingSecretKey | default "" | toString | trim) -}}
{{- fail "linkStore.redis.existingSecretKey must not be empty when linkStore.redis.existingSecret is set." -}}
{{- end -}}
{{- end -}}
{{- if include "galiot.valkey" . -}}
{{- $auth := $valkey.auth | default dict -}}
{{- $persistence := $valkey.persistence | default dict -}}
{{- if and $auth.existingSecret (not ($auth.existingSecretKey | default "" | toString | trim)) -}}
{{- fail "linkStore.valkey.auth.existingSecretKey must not be empty when linkStore.valkey.auth.existingSecret is set." -}}
{{- end -}}
{{- if not (regexMatch "^[0-9]+([kKmMgG][bB]?)?$" ($valkey.maxMemory | default "" | toString)) -}}
{{- fail "linkStore.valkey.maxMemory must be a size such as 200mb or 1gb." -}}
{{- end -}}
{{- if and $persistence.enabled (not ($persistence.size | default "" | toString | trim)) -}}
{{- fail "linkStore.valkey.persistence.size is required when persistence is enabled." -}}
{{- end -}}
{{- end -}}
{{- $linkKey := (.Values.linkStore | default dict).key | default dict -}}
{{- if not (kindIs "map" $linkKey) -}}
{{- fail "linkStore.key takes existingSecret and existingSecretKey. Put the key itself in a Secret, or leave linkStore.key.existingSecret empty and the chart generates one." -}}
{{- end -}}
{{- if and $linkKey.existingSecret (not ($linkKey.existingSecretKey | default "" | toString | trim)) -}}
{{- fail "linkStore.key.existingSecretKey must not be empty when linkStore.key.existingSecret is set." -}}
{{- end -}}
{{- if and (gt (int .Values.replicaCount) 1) (not (include "galiot.sharedLinks" .)) -}}
{{- fail "replicaCount above 1 needs a link store, so every replica serves every share link: set linkStore.valkey.enabled=true (Valkey run by this chart) or linkStore.redis.existingSecret (your Redis). Without one, keep replicaCount at 1." -}}
{{- end -}}
{{- $sticky := .Values.ingress.stickySessions -}}
{{- if not (or (kindIs "invalid" $sticky) (kindIs "bool" $sticky)) -}}
{{- fail "ingress.stickySessions must be a boolean (true or false)." -}}
{{- end -}}
{{- if and (gt (int .Values.replicaCount) 1) .Values.ingress.enabled (not $sticky) -}}
{{- fail "With replicaCount above 1, each browser must stay on one pod: sessions and share links live in the pod that created them. Add your Ingress controller's cookie-affinity annotations (ingress-nginx: nginx.ingress.kubernetes.io/affinity: cookie), then set ingress.stickySessions=true." -}}
{{- end -}}
{{- $affinity := .Values.service.sessionAffinity | default "" -}}
{{- if not (and (kindIs "string" $affinity) (has $affinity (list "" "None" "ClientIP"))) -}}
{{- fail "service.sessionAffinity must be \"\", \"None\" or \"ClientIP\"." -}}
{{- end -}}
{{- $external := .Values.externalPinning -}}
{{- if not (or (kindIs "invalid" $external) (kindIs "bool" $external)) -}}
{{- fail "externalPinning must be a boolean (true or false)." -}}
{{- end -}}
{{- if and (gt (int .Values.replicaCount) 1) (not .Values.ingress.enabled) (not .Values.gateway.enabled) (ne $affinity "ClientIP") (not $external) -}}
{{- fail "With replicaCount above 1, each browser must stay on one pod: sessions and share links live in the pod that created them, and nothing in this release pins browsers (no ingress, no gateway). Set service.sessionAffinity=ClientIP (the Service pins by client address), or set externalPinning=true if your own load balancer or route pins browsers with cookie affinity." -}}
{{- end -}}
{{- $pdbCreate := (.Values.pdb | default dict).create -}}
{{- if not (or (kindIs "invalid" $pdbCreate) (kindIs "bool" $pdbCreate)) -}}
{{- fail "pdb.create must be true, false or null (null: a PodDisruptionBudget only when replicaCount is above 1)." -}}
{{- end -}}
{{- $port := int .Values.service.port -}}
{{- if or (lt $port 1024) (gt $port 65535) -}}
{{- fail (printf "service.port must be 1024-65535: the container runs as non-root uid 1000 and cannot bind privileged ports (got %v)." .Values.service.port) -}}
{{- end -}}
{{- $metrics := .Values.metrics | default dict -}}
{{- if and ($metrics.podMonitor | default dict).enabled (not $metrics.enabled) -}}
{{- fail "metrics.podMonitor.enabled needs metrics.enabled=true: without it the pods have no metrics port." -}}
{{- end -}}
{{- if $metrics.enabled -}}
{{- $metricsPort := int $metrics.port -}}
{{- if or (lt $metricsPort 1024) (gt $metricsPort 65535) -}}
{{- fail (printf "metrics.port must be 1024-65535: the container runs as non-root uid 1000 and cannot bind privileged ports (got %v)." $metrics.port) -}}
{{- end -}}
{{- if eq $metricsPort $port -}}
{{- fail "metrics.port must differ from service.port, so users of the app cannot read the metrics." -}}
{{- end -}}
{{- range .Values.extraEnv -}}
{{- if eq .name "GALIOT_METRICS_PORT" -}}
{{- fail "Set metrics.port instead of GALIOT_METRICS_PORT in extraEnv: the chart sets that variable when metrics.enabled is true." -}}
{{- end -}}
{{- end -}}
{{- $policy := .Values.networkPolicy | default dict -}}
{{- if $policy.enabled -}}
{{- if not $policy.metricsFrom -}}
{{- fail "networkPolicy.metricsFrom is required when networkPolicy.enabled and metrics.enabled are both true: without it the policy blocks Prometheus. List the sources that may read the metrics port." -}}
{{- end -}}
{{- range $policy.metricsFrom -}}
{{- if or (not (kindIs "map" .)) (not .) -}}
{{- fail "Each networkPolicy.metricsFrom entry must be a Kubernetes NetworkPolicy peer. To allow every pod in the cluster, use namespaceSelector: {}." -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $b := .Values.branding -}}
{{- if and $b.logo.svg $b.logo.existingConfigMap -}}
{{- fail "Set only one of branding.logo.svg or branding.logo.existingConfigMap." -}}
{{- end -}}
{{- if and $b.logo.existingConfigMap (not ($b.logo.key | toString | trim)) -}}
{{- fail "branding.logo.key must not be empty when branding.logo.existingConfigMap is set." -}}
{{- end -}}
{{- if gt (len ($b.name | toString)) 64 -}}
{{- fail "branding.name is too long (max 64 characters)." -}}
{{- end -}}
{{- $p := .Values.preset -}}
{{- if gt (len ($p.endpoint | toString)) 2048 -}}
{{- fail "preset.endpoint is too long (max 2048 characters)." -}}
{{- end -}}
{{- if and (not (kindIs "invalid" $p.pathStyle)) (ne (kindOf $p.pathStyle) "bool") -}}
{{- fail "preset.pathStyle must be a boolean: use --set preset.pathStyle=true, not a quoted string." -}}
{{- end -}}
{{- $gw := .Values.gateway -}}
{{- if $gw.enabled -}}
{{- if ne (kindOf $gw.parentRefs) "slice" -}}
{{- fail "gateway.parentRefs must be a list (supply it via a values file, not --set)." -}}
{{- end -}}
{{- if not $gw.parentRefs -}}
{{- fail "gateway.enabled requires at least one gateway.parentRefs entry — the Gateway to attach to." -}}
{{- end -}}
{{- range $gw.parentRefs -}}
{{- if not .name -}}
{{- fail "every gateway.parentRefs entry needs a name." -}}
{{- end -}}
{{- end -}}
{{- if and $gw.referenceGrant.create (not ($gw.referenceGrant.namespace | toString | trim)) -}}
{{- fail "gateway.referenceGrant.namespace is required when create is true — it must be the Gateway's namespace." -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* Gate environment for the server container AND the helm-test pod — one
source of truth so the two can never disagree. Emits a YAML list fragment. */}}
{{- define "galiot.gateEnv" -}}
{{- if .Values.gate.open -}}
- name: GALIOT_GATE_OPEN
  value: "1"
{{- else -}}
- name: GALIOT_GATE
  valueFrom:
    secretKeyRef:
      name: {{ include "galiot.gateSecretName" . }}
      key: {{ include "galiot.gateSecretKey" . }}
{{- end }}
{{- end }}

{{/* Session rate limit. An explicit env entry takes precedence, so the name
never appears twice. Emits a YAML list fragment, or nothing. */}}
{{- define "galiot.sessionRateLimitEnv" -}}
{{- $emit := true -}}
{{- range .Values.extraEnv -}}
{{- if eq .name "GALIOT_SESSION_RATE_LIMIT" -}}
{{- $emit = false -}}
{{- end -}}
{{- end -}}
{{- $rate := (.Values.rateLimit | default dict).sessionsPerMinute -}}
{{- if kindIs "invalid" $rate -}}
{{- $rate = 50 -}}
{{- end -}}
{{- if $emit -}}
- name: GALIOT_SESSION_RATE_LIMIT
  value: {{ $rate | toString | quote }}
{{- end -}}
{{- end }}

{{/* "true" when the operator's own Redis stores share links. */}}
{{- define "galiot.externalRedis" -}}
{{- if ((.Values.linkStore | default dict).redis | default dict).existingSecret }}true{{ end -}}
{{- end }}

{{/* "true" when this chart runs Valkey for share links. */}}
{{- define "galiot.valkey" -}}
{{- if eq (toString ((.Values.linkStore | default dict).valkey | default dict).enabled) "true" }}true{{ end -}}
{{- end }}

{{/* "true" when every replica reads the same share links. */}}
{{- define "galiot.sharedLinks" -}}
{{- if or (include "galiot.externalRedis" .) (include "galiot.valkey" .) }}true{{ end -}}
{{- end }}

{{/* Valkey resources get their own name label, so the Galiot Service,
PodDisruptionBudget and NetworkPolicy selectors never match the Valkey pod. */}}
{{- define "galiot.valkeyName" -}}
{{- printf "%s-valkey" (include "galiot.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "galiot.valkeySelectorLabels" -}}
app.kubernetes.io/name: {{ printf "%s-valkey" (include "galiot.name" .) | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "galiot.valkeyLabels" -}}
helm.sh/chart: {{ include "galiot.chart" . }}
{{ include "galiot.valkeySelectorLabels" . }}
app.kubernetes.io/component: link-store
app.kubernetes.io/part-of: {{ include "galiot.name" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/* valkey/valkey 9.0.8-alpine, multi-architecture index digest (Docker Hub). */}}
{{- define "galiot.valkeyImage" -}}
{{- .Values.linkStore.valkey.image | default "valkey/valkey:9.0.8-alpine@sha256:139d21c97b1a956e42e29b1e4ede4752a6ff52d1a0db9ef0ff4954a570f23976" }}
{{- end }}

{{- define "galiot.valkeySecretName" -}}
{{- (.Values.linkStore.valkey.auth | default dict).existingSecret | default (include "galiot.valkeyName" .) }}
{{- end }}

{{- define "galiot.valkeySecretKey" -}}
{{- if (.Values.linkStore.valkey.auth | default dict).existingSecret -}}
{{- (.Values.linkStore.valkey.auth | default dict).existingSecretKey -}}
{{- else -}}
password
{{- end -}}
{{- end }}

{{/* The chart-generated Valkey password, kept across upgrades. `lookup` reads
the live Secret on install and upgrade; `helm template` cannot, which is why
GitOps renders need auth.existingSecret. */}}
{{- define "galiot.valkeyPassword" -}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace (include "galiot.valkeyName" .) -}}
{{- if and $existing $existing.data (index $existing.data "password") -}}
{{- index $existing.data "password" | b64dec -}}
{{- else -}}
{{- randAlphaNum 32 -}}
{{- end -}}
{{- end }}

{{/* The link key: mixed into every link record, so writing to the store does
not create a working link. Only the Galiot pods read this Secret. */}}
{{- define "galiot.linkKeySecretName" -}}
{{- ((.Values.linkStore | default dict).key | default dict).existingSecret | default (printf "%s-link-key" (include "galiot.fullname" .) | trunc 63 | trimSuffix "-") }}
{{- end }}

{{- define "galiot.linkKeySecretKey" -}}
{{- $linkKey := (.Values.linkStore | default dict).key | default dict -}}
{{- if $linkKey.existingSecret -}}
{{- $linkKey.existingSecretKey -}}
{{- else -}}
key
{{- end -}}
{{- end }}

{{/* The chart-generated link key, kept across upgrades like the Valkey
password (and with the same `helm template` limit). */}}
{{- define "galiot.linkKey" -}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace (include "galiot.linkKeySecretName" .) -}}
{{- if and $existing $existing.data (index $existing.data "key") -}}
{{- index $existing.data "key" | b64dec -}}
{{- else -}}
{{- randAlphaNum 64 -}}
{{- end -}}
{{- end }}

{{/* Link store connection for the Galiot container. For Valkey, Kubernetes
expands $(GALIOT_VALKEY_PASSWORD) from the env entry defined just before. */}}
{{- define "galiot.linkStoreEnv" -}}
{{- if include "galiot.sharedLinks" . -}}
- name: GALIOT_LINK_KEY
  valueFrom:
    secretKeyRef:
      name: {{ include "galiot.linkKeySecretName" . }}
      key: {{ include "galiot.linkKeySecretKey" . }}
{{- end }}
{{- if include "galiot.externalRedis" . }}
- name: GALIOT_REDIS_URL
  valueFrom:
    secretKeyRef:
      name: {{ .Values.linkStore.redis.existingSecret }}
      key: {{ .Values.linkStore.redis.existingSecretKey }}
{{- else if include "galiot.valkey" . }}
- name: GALIOT_VALKEY_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ include "galiot.valkeySecretName" . }}
      key: {{ include "galiot.valkeySecretKey" . }}
- name: GALIOT_REDIS_URL
  value: "redis://default:$(GALIOT_VALKEY_PASSWORD)@{{ include "galiot.valkeyName" . }}:6379/0"
{{- end }}
{{- end }}

{{/* Browser origins inferred from concrete Ingress rules. An explicit env
entry takes precedence, including valueFrom and an intentionally empty list. */}}
{{- define "galiot.ingressPublicOrigins" -}}
{{- $generate := and .Values.gate.open .Values.ingress.enabled -}}
{{- range .Values.extraEnv -}}
{{- if eq .name "GALIOT_PUBLIC_ORIGINS" -}}
{{- $generate = false -}}
{{- end -}}
{{- end -}}
{{- if $generate -}}
{{- $tlsHosts := list -}}
{{- range .Values.ingress.tls -}}
{{- $tlsHosts = concat $tlsHosts (.hosts | default list) -}}
{{- end -}}
{{- $origins := list -}}
{{- range .Values.ingress.hosts -}}
{{- $host := .host | default "" | toString -}}
{{- if regexMatch `^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$` $host -}}
{{- /* A TLS wildcard covers exactly the leftmost label. */ -}}
{{- $wildcard := regexReplaceAll "^[^.]+" $host "*" -}}
{{- $tls := or (has $host $tlsHosts) (has $wildcard $tlsHosts) -}}
{{- $origins = append $origins (printf "%s://%s" (ternary "https" "http" $tls) $host) -}}
{{- end -}}
{{- end -}}
{{- join "," (uniq $origins) -}}
{{- end -}}
{{- end -}}

{{/* Branding: mount path, ConfigMap name/key, and env fragment. */}}
{{- define "galiot.brandingMountPath" -}}
/etc/galiot/branding
{{- end }}

{{- define "galiot.brandingConfigMapName" -}}
{{- if .Values.branding.logo.existingConfigMap -}}
{{- .Values.branding.logo.existingConfigMap -}}
{{- else -}}
{{- printf "%s-branding" (include "galiot.fullname" .) -}}
{{- end -}}
{{- end }}

{{- define "galiot.brandingLogoKey" -}}
{{- if .Values.branding.logo.existingConfigMap -}}
{{- .Values.branding.logo.key | default "logo.svg" -}}
{{- else -}}
logo.svg
{{- end -}}
{{- end }}

{{- define "galiot.brandingEnv" -}}
{{- if .Values.branding.name }}
- name: GALIOT_BRAND_NAME
  value: {{ .Values.branding.name | quote }}
{{- end }}
{{- if .Values.branding.tagline }}
- name: GALIOT_BRAND_TAGLINE
  value: {{ .Values.branding.tagline | quote }}
{{- end }}
{{- if or .Values.branding.logo.svg .Values.branding.logo.existingConfigMap }}
- name: GALIOT_BRAND_LOGO
  value: "{{ include "galiot.brandingMountPath" . }}/{{ include "galiot.brandingLogoKey" . }}"
{{- end }}
{{- end }}

{{/* Preset connection defaults. Same fragment rules as brandingEnv: each
branch supplies its own leading newline. */}}
{{- define "galiot.presetEnv" -}}
{{- if .Values.preset.endpoint }}
- name: GALIOT_PRESET_ENDPOINT
  value: {{ .Values.preset.endpoint | quote }}
{{- end }}
{{- if .Values.preset.region }}
- name: GALIOT_PRESET_REGION
  value: {{ .Values.preset.region | quote }}
{{- end }}
{{- if not (kindIs "invalid" .Values.preset.pathStyle) }}
- name: GALIOT_PRESET_PATH_STYLE
  value: {{ ternary "1" "0" .Values.preset.pathStyle | quote }}
{{- end }}
{{- end }}
