# Schemas for the Helm check

`scripts/helm-check.sh` validates the rendered chart against these files, so the
check does not depend on a download. They are unmodified upstream copies: change
the pins or the list of kinds in `scripts/update-helm-schemas.sh` and run it
instead of editing them.

| Folder | Source | License |
|---|---|---|
| `kubernetes/` | [yannh/kubernetes-json-schema](https://github.com/yannh/kubernetes-json-schema), generated from Kubernetes | Apache-2.0 (`LICENSE-APACHE`) |
| `crds/` | [datreeio/CRDs-catalog](https://github.com/datreeio/CRDs-catalog) | MIT (`LICENSE-CRDs-catalog`) |

The `crds/` schemas are generated from Gateway API, Envoy Gateway and Prometheus
Operator, all Apache-2.0. Prometheus Operator includes software developed at
CoreOS, Inc.
