#!/usr/bin/env bash
# Packs every API pod onto one kind worker, then drains every worker while
# sampling the API pods, and fails if at any point zero API pods are Ready.
# Uses the real PDBs from the rendered prod overlay; the Deployments are
# stand-ins (pause image) with the same pod labels and replica counts.
#
# Usage: scripts/k8s-pdb-drain-test.sh            (needs docker, kind, kubectl, kustomize)
#        KEEP_CLUSTER=1 scripts/k8s-pdb-drain-test.sh
#        WITHOUT_PDB=1 scripts/k8s-pdb-drain-test.sh   (negative control: must FAIL)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLUSTER="${CLUSTER:-pdb-drain-test}"
NS=stellar-oracle-prod
WORK="$(mktemp -d)"

cleanup() {
  [[ -n "${SAMPLER_PID:-}" ]] && kill "${SAMPLER_PID}" 2>/dev/null || true
  [[ "${KEEP_CLUSTER:-0}" == "1" ]] || kind delete cluster --name "${CLUSTER}" >/dev/null 2>&1 || true
  rm -rf "${WORK}"
}
trap cleanup EXIT

cat > "${WORK}/kind.yaml" <<'EOF'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
  - role: worker
  - role: worker
  - role: worker
EOF
kind create cluster --name "${CLUSTER}" --config "${WORK}/kind.yaml" --wait 120s
kubectl create namespace "${NS}"

kustomize build "${ROOT}/k8s/overlays/prod" 2>/dev/null > "${WORK}/prod.yaml"
python3 - "${WORK}/prod.yaml" "${WORK}/test.yaml" <<'PY'
import os, sys, yaml
without_pdb = os.environ.get('WITHOUT_PDB') == '1'
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if isinstance(d, dict)]
out = []
for d in docs:
    if d['kind'] == 'PodDisruptionBudget':
        if not without_pdb:
            out.append(d)
    elif d['kind'] == 'Deployment' and d['metadata']['name'] in ('api-stable', 'api-canary', 'aggregator'):
        labels = d['spec']['template']['metadata']['labels']
        out.append({
            'apiVersion': 'apps/v1', 'kind': 'Deployment',
            'metadata': {'name': d['metadata']['name'], 'namespace': d['metadata']['namespace']},
            'spec': {
                'replicas': d['spec']['replicas'],
                'selector': d['spec']['selector'],
                'template': {'metadata': {'labels': labels}, 'spec': {
                    'terminationGracePeriodSeconds': 5,
                    'containers': [{'name': 'pause', 'image': 'registry.k8s.io/pause:3.9'}],
                }},
            },
        })
yaml.safe_dump_all(out, open(sys.argv[2], 'w'))
PY
WORKERS=($(kubectl get nodes -l '!node-role.kubernetes.io/control-plane' -o name))
for node in "${WORKERS[@]:1}"; do kubectl cordon "${node}"; done
kubectl apply -f "${WORK}/test.yaml"
kubectl -n "${NS}" wait --for=condition=Available deployment --all --timeout=180s
for node in "${WORKERS[@]:1}"; do kubectl uncordon "${node}"; done
kubectl -n "${NS}" get pods -o wide
kubectl -n "${NS}" get pdb

ready_api() {
  kubectl -n "${NS}" get pods -l app=api \
    -o jsonpath='{range .items[*]}{.status.conditions[?(@.type=="Ready")].status}{"\n"}{end}' | grep -c True || true
}

: > "${WORK}/samples"
( while true; do ready_api >> "${WORK}/samples"; sleep 0.5; done ) &
SAMPLER_PID=$!

for node in "${WORKERS[@]}"; do
  echo "==> draining ${node}"
  kubectl drain "${node}" --ignore-daemonsets --delete-emptydir-data --timeout=180s
  kubectl uncordon "${node}"
  kubectl -n "${NS}" wait --for=condition=Available deployment --all --timeout=180s
done

kill "${SAMPLER_PID}"; SAMPLER_PID=
MIN="$(sort -n "${WORK}/samples" | head -1)"
echo "samples=$(wc -l < "${WORK}/samples") min_ready_api_pods=${MIN}"
if [[ "${MIN}" -lt 1 ]]; then
  echo "FAIL: a drain left zero Ready API pods" >&2
  exit 1
fi
echo "PASS: no drain took every API replica at once"
