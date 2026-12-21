#!/usr/bin/env bash
# Runs `promtool test rules` against the PrometheusRule manifests in k8s/base.
# PrometheusRule is a CRD, so each manifest's `.spec` is extracted into a plain
# rules file. Every rule is syntax-checked; unit tests load only the groups
# that contain an alert the test file names, so unrelated long-window rules
# (e.g. 30d objectives) don't blow the promtool sample limit.
#
# Requires promtool and yq (mikefarah, v4) on PATH.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

status=0
for test in "$ROOT"/monitoring/tests/*.test.yaml; do
  name="$(basename "$test" .test.yaml)"
  manifest="$ROOT/k8s/base/$name.yaml"
  if [[ ! -f "$manifest" ]]; then
    echo "error: $test has no matching manifest $manifest" >&2
    status=1
    continue
  fi
  yq '.spec' "$manifest" > "$WORK/$name.all.yaml"
  promtool check rules "$WORK/$name.all.yaml" || status=1
  NAMES="$(yq '[.tests[].alert_rule_test[].alertname] | unique | join(",")' "$test")" \
    yq '.groups |= map(select(.rules | any_c(.alert as $a | (strenv(NAMES) | split(",")) | contains([$a]))))' \
    "$WORK/$name.all.yaml" > "$WORK/$name.rules.yaml"
  cp "$test" "$WORK/"
  promtool test rules "$WORK/$(basename "$test")" || status=1
done
exit "$status"
