#!/usr/bin/env bash
# Refreshes the JSON schemas in tests/helm/schemas that scripts/helm-check.sh
# validates the chart against. The check reads them from the repo, so it never
# depends on a download. Run this after changing a pin or a kind below, then
# commit the result:
#
#   bash scripts/update-helm-schemas.sh
#
# With nothing changed it reproduces the committed files, so an empty
# `git status` afterwards proves that they match upstream.
set -euo pipefail

# Keep in step with -kubernetes-version in scripts/helm-check.sh. A mismatch
# fails that check: it finds no schemas for the version it asks for.
KUBERNETES_VERSION=1.31.0
# https://github.com/yannh/kubernetes-json-schema
KUBERNETES_COMMIT=d1c4696e4196b30341bd6831f1eaead0585ce936
# https://github.com/datreeio/CRDs-catalog
CRDS_COMMIT=784ec895547a36e548e6810b41f27baade3a0890

# Every kind the chart renders. A new kind fails helm-check until it is here.
KUBERNETES_KINDS="
  configmap-v1
  deployment-apps-v1
  ingress-networking-v1
  networkpolicy-networking-v1
  pod-v1
  poddisruptionbudget-policy-v1
  secret-v1
  service-v1
  serviceaccount-v1
  statefulset-apps-v1
"
CRD_KINDS="
  gateway.envoyproxy.io/backendtrafficpolicy_v1alpha1
  gateway.networking.k8s.io/httproute_v1
  gateway.networking.k8s.io/referencegrant_v1beta1
  monitoring.coreos.com/podmonitor_v1
"

DEST="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/tests/helm/schemas"
RAW=https://raw.githubusercontent.com
NEW="$(mktemp -d)"
trap 'rm -rf "$NEW"' EXIT

fetch() { # url, path under tests/helm/schemas
  mkdir -p "$NEW/$(dirname "$2")"
  curl -fsSL --retry 5 --retry-all-errors -o "$NEW/$2" "$1"
}

core="v$KUBERNETES_VERSION-standalone-strict"
for kind in $KUBERNETES_KINDS; do
  fetch "$RAW/yannh/kubernetes-json-schema/$KUBERNETES_COMMIT/$core/$kind.json" "kubernetes/$core/$kind.json"
done
for kind in $CRD_KINDS; do
  fetch "$RAW/datreeio/CRDs-catalog/$CRDS_COMMIT/$kind.json" "crds/$kind.json"
done

# Replace the old set only once every download has succeeded.
rm -rf "$DEST/kubernetes" "$DEST/crds"
mv "$NEW/kubernetes" "$NEW/crds" "$DEST/"
echo "updated $DEST"
