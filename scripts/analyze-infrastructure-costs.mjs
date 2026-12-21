import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const modelPath = path.join(root, "config", "cost-model.json");
const reportPath = path.join(root, "docs", "COST_OPTIMIZATION.md");
const kustomizationPath = path.join(root, "k8s", "base", "kustomization.yaml");

async function loadAutoscalers() {
  const kustomization = parseAllDocuments(await readFile(kustomizationPath, "utf8"))[0].toJS();
  const autoscalers = [];
  for (const resource of kustomization.resources ?? []) {
    if (!/\.ya?ml$/.test(resource)) continue;
    const file = path.join(path.dirname(kustomizationPath), resource);
    for (const doc of parseAllDocuments(await readFile(file, "utf8"))) {
      const manifest = doc.toJS();
      if (manifest?.kind !== "HorizontalPodAutoscaler") continue;
      autoscalers.push({
        name: manifest.metadata.name,
        target: manifest.spec.scaleTargetRef.name,
        minReplicas: manifest.spec.minReplicas ?? 1,
        maxReplicas: manifest.spec.maxReplicas,
        source: path.relative(root, file).replaceAll(path.sep, "/"),
      });
    }
  }
  return autoscalers.sort((a, b) => a.name.localeCompare(b.name));
}

function perReplicaMonthly(service, model) {
  const o = service.optimized;
  return monthlyCost(
    { cpu: o.cpuCoresPerReplica, memory: o.memoryGibPerReplica, storage: 0 },
    model,
  );
}

function autoscalerRow(hpa, model) {
  const service = model.services.find((s) => (s.workloads ?? [s.name]).includes(hpa.target));
  if (!service) {
    throw new Error(
      `${hpa.source}: HPA ${hpa.name} targets ${hpa.target}, which no service in config/cost-model.json lists in "workloads"`,
    );
  }
  const each = perReplicaMonthly(service, model);
  return `| ${hpa.name} | ${hpa.target} | ${service.name} | ${hpa.minReplicas} | ${hpa.maxReplicas} | ${money(each * hpa.minReplicas)} | ${money(each * hpa.maxReplicas)} |`;
}

function pct(value) {
  return `${Number(value).toFixed(1)}%`;
}

function aggregate(services, profile) {
  return services.reduce(
    (totals, service) => {
      const values = service[profile];
      totals.cpu += values.replicas * values.cpuCoresPerReplica;
      totals.memory += values.replicas * values.memoryGibPerReplica;
      totals.storage += values.storageGib;
      return totals;
    },
    { cpu: 0, memory: 0, storage: 0 },
  );
}

function monthlyCost(resources, model) {
  return (
    resources.cpu * model.rates.cpuPerVcpuHour * model.hoursPerMonth +
    resources.memory * model.rates.memoryPerGibHour * model.hoursPerMonth +
    resources.storage * model.rates.storagePerGibMonth
  );
}

function money(value) {
  return `$${value.toFixed(2)}`;
}

function rate(value) {
  return `$${value.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}`;
}

function percent(before, after) {
  return ((before - after) / before) * 100;
}

function serviceRow(service, model) {
  const baseline = aggregate([service], "baseline");
  const optimized = aggregate([service], "optimized");
  const before = monthlyCost(baseline, model);
  const after = monthlyCost(optimized, model);
  return `| ${service.name} | ${service.team} | ${service.optimized.replicas} | ${service.optimized.cpuCoresPerReplica} | ${service.optimized.memoryGibPerReplica} | ${money(before)} | ${money(after)} | ${percent(before, after).toFixed(1)}% |`;
}

function render(model, autoscalers) {
  const baseline = aggregate(model.services, "baseline");
  const optimized = aggregate(model.services, "optimized");
  const baselineCost = monthlyCost(baseline, model);
  const optimizedCost = monthlyCost(optimized, model);
  const savings = baselineCost - optimizedCost;
  const reduction = percent(baselineCost, optimizedCost);
  const warningBudget =
    model.budget.monthly * (model.budget.warningPercent / 100);
  const thresholds = model.varianceThresholds;
  const bands = model.inferredCostErrorBands;

  return `# Infrastructure Cost Optimization Report

This report is generated from \`config/cost-model.json\` by \`npm run cost:analyze\`.
It models Kubernetes requested capacity, which is the controllable cost driver in
the repository. Replace the documented rates with the cluster provider's effective
rates when reconciling this forecast against an invoice.

## Executive summary

| Metric | Baseline | Optimized | Reduction |
| --- | ---: | ---: | ---: |
| Requested CPU | ${baseline.cpu.toFixed(3)} vCPU | ${optimized.cpu.toFixed(3)} vCPU | ${percent(baseline.cpu, optimized.cpu).toFixed(1)}% |
| Requested memory | ${baseline.memory.toFixed(3)} GiB | ${optimized.memory.toFixed(3)} GiB | ${percent(baseline.memory, optimized.memory).toFixed(1)}% |
| Modeled monthly run rate | ${money(baselineCost)} | ${money(optimizedCost)} | ${reduction.toFixed(1)}% |

The production overlay keeps all ${model.services.reduce((sum, service) => sum + service.optimized.replicas, 0)} replicas and the 10 GiB database volume. Right-sizing saves a modeled
${money(savings)} per month (${reduction.toFixed(1)}%), exceeding the issue's 20% target
without reducing redundancy.

## Cost allocation and recommendations

| Service | Owning team | Replicas | CPU request/replica | Memory request/replica (GiB) | Baseline/month | Optimized/month | Reduction |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
${model.services.map((service) => serviceRow(service, model)).join("\n")}

Production pods and the namespace carry \`cost.stellar.org/service\`,
\`cost.stellar.org/team\`, and \`cost.stellar.org/environment\` labels. These labels
support invoice allocation and Prometheus grouping by service and team.

Implemented recommendations:

- API requests: 100m/256Mi to 50m/128Mi per replica.
- Aggregator requests: 100m/256Mi to 75m/192Mi per replica.
- TimescaleDB requests: 250m/512Mi to 200m/384Mi.
- Limits remain above requests to absorb bursts; probes and replica counts are unchanged.
- A namespace ResourceQuota caps accidental capacity growth.
- Budget alerts evaluate the Kubernetes requested-capacity monthly run rate.

## Autoscaling bounds

Read from the HorizontalPodAutoscalers listed in \`k8s/base/kustomization.yaml\`.
The modeled run rate above uses the fixed replica counts in the cost model. These
rows show the requested-capacity cost of each autoscaled workload at its HPA floor
and ceiling, using the optimized per-replica requests.

| HPA | Target | Service | Min replicas | Max replicas | Monthly at min | Monthly at max |
| --- | --- | --- | ---: | ---: | ---: | ---: |
${autoscalers.map((hpa) => autoscalerRow(hpa, model)).join("\n")}

Changing HPA bounds changes this table. Regenerate the report in the same PR.

## Budget and alerts

The configured production budget is ${money(model.budget.monthly)} per month.
\`StellarOracleCostBudgetWarning\` fires at ${money(warningBudget)}
(${model.budget.warningPercent}%), and \`StellarOracleCostBudgetExceeded\` fires at
${money(model.budget.monthly)} (${model.budget.criticalPercent}%).

The alert expression uses kube-state-metrics request and PVC metrics. Alert routing
must send labels \`team=platform\` and \`cost_center=stellar-oracle\` to the
organization's notification receiver. Rates and thresholds live in both the
cost-model source and the production monitoring manifest so changes are reviewable.
The \`stellar_oracle:requested_monthly_cost_usd_by_service_team\` recording rule
exposes the same model grouped by the pod allocation labels for dashboards and
chargeback reports.

## Assumptions and verification

- ${model.hoursPerMonth} hours per month.
- CPU: ${rate(model.rates.cpuPerVcpuHour)} per vCPU-hour.
- Memory: ${rate(model.rates.memoryPerGibHour)} per GiB-hour.
- Persistent storage: ${rate(model.rates.storagePerGibMonth)} per GiB-month.
- Network egress and control-plane fees are reconciled as inferred categories with stated error bands.
- Validate the recommendation for at least seven days. CPU p95 should remain below
  70% of requests, memory p95 below 80%, and throttling/error SLOs unchanged.
- If those thresholds are exceeded, raise the affected request independently and
  regenerate this report rather than reducing replicas.

## Reconciling Modeled Cost against Real Cloud Billing (#555)

The modeled requested capacity (\`config/cost-model.json\`) is reconciled monthly against actual cloud provider invoices (\`config/cost-invoices.json\`) via \`npm run cost:reconcile\`.

### 1. Attributable vs. Non-Attributable / Inferred Categories

Cloud billing aggregates disparate infrastructure charges. Attribution is structured at two levels:

1. **Directly Attributable Categories:**
   - **Compute (vCPU):** Directly derived from Kubernetes pod requests and node instance pricing (${rate(model.rates.cpuPerVcpuHour)}/vCPU-hr).
   - **Memory (RAM):** Directly derived from container memory requests (${rate(model.rates.memoryPerGibHour)}/GiB-hr).
   - **Persistent Storage:** Directly mapped from TimescaleDB PersistentVolumeClaims (${rate(model.rates.storagePerGibMonth)}/GiB-mo).
   - **Oracle API Calls:** Quota-tracked calls against oracle provider contracts (${Object.keys(model.runtimeOracleCallModel.ratesPer1kCalls).map((source) => `\`${source}\``).join(", ")}).
2. **Inferred Categories with Stated Error Bands:**
   Where costs cannot be attributed to a specific pod directly from cloud invoices alone, inferred unit costs carry explicit error bands:
   - **Network Egress:** ${rate(bands.networkEgress.unitRateUsdPerGib)}/GiB with ±${pct(bands.networkEgress.errorBandPct)} error band (${bands.networkEgress.method}).
   - **Shared K8s Control Plane:** ${money(bands.sharedControlPlane.monthlyFixedUsd)}/month with ±${pct(bands.sharedControlPlane.errorBandPct)} error band (${bands.sharedControlPlane.method}).
   - **Disk IOPS Burst:** ±${pct(bands.persistentDiskIops.errorBandPct)} error band (${bands.persistentDiskIops.method}).

### 2. Variance Thresholds & Drift vs. Legitimate Changes

Thresholds defined in \`config/cost-model.json\`:
- **Total Monthly Variance:** ${pct(thresholds.totalMonthlyTolerancePct)}
- **Per-Service Variance:** ${pct(thresholds.perServiceTolerancePct)}
- **Inferred Category Variance:** ${pct(thresholds.inferredCategoryTolerancePct)}
- **Runtime Call Cost Tolerance:** ${pct(thresholds.runtimeCallCostTolerancePct)}

**Distinguishing Drift from Legitimate Changes:**
- If variance exceeds a threshold, \`reconcile-cost-invoices.mjs\` checks \`config/cost-model.json\`'s \`changelog\` array.
- If an intentional infrastructure change (such as database storage expansion or node pool type upgrade) was recorded with author and rationale, the discrepancy is classified as an **Authorized Change** and passes.
- If variance exceeds the threshold without a corresponding changelog entry, the check halts CI with **Unacknowledged Cost Drift**.

### 3. Runtime Budget Controls Verification

The aggregator's runtime scheduling relies on \`oracleApiBudgetUtilization\` (\`services/aggregator/src/infrastructure/cost-model.ts\`).
- \`verifyRuntimeCostModelIntegrity()\` validates that runtime rates (\`COST_PER_1K_CALLS\`) and daily budgets (\`DAILY_BUDGET_CALLS\`) are within ${pct(thresholds.runtimeCallCostTolerancePct)} tolerance of \`config/cost-model.json\`.
- Discrepancies fire the \`oracle_cost_model_drift_percent\` gauge and increment \`oracle_cost_model_drift_alerts_total\`.

### 4. Model Update Process and Evidence

To update the cost model:
1. Collect at least 30 days of AWS/GCP Cost & Usage Reports (CUR) and OpenCost allocation data.
2. Calculate empirical per-unit rates and verify whether variances stem from rate changes or consumption shifts.
3. Append a structured entry to \`changelog\` in \`config/cost-model.json\` with date, author, description, and justification.
4. Run \`npm run cost:reconcile -- --check\` to verify the updated model against recent provider invoices.

## Keeping this report current

This file is generated; edit \`scripts/analyze-infrastructure-costs.mjs\` or its
inputs (\`config/cost-model.json\`, the HPA manifests in \`k8s/base\`), never this file.
Run \`npm run cost:analyze\` and commit the result. \`npm run cost:check\` fails CI
with a diff when the committed report no longer matches its inputs, or when the
modeled reduction drops below 20%.
`;
}

async function printDiff(committedText, expectedText) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cost-report-"));
  try {
    const files = { committed: committedText, generated: expectedText };
    for (const [side, text] of Object.entries(files)) {
      await mkdir(path.join(dir, side, "docs"), { recursive: true });
      await writeFile(path.join(dir, side, "docs", "COST_OPTIMIZATION.md"), text);
    }
    const result = spawnSync(
      "git",
      ["diff", "--no-index", "--no-color", "--", "committed/docs/COST_OPTIMIZATION.md", "generated/docs/COST_OPTIMIZATION.md"],
      { cwd: dir, encoding: "utf8" },
    );
    console.error(result.error ? `(git unavailable; generated report follows)\n${expectedText}` : result.stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const model = JSON.parse(await readFile(modelPath, "utf8"));
const autoscalers = await loadAutoscalers();
const report = render(model, autoscalers);
const baseline = aggregate(model.services, "baseline");
const optimized = aggregate(model.services, "optimized");
const reduction = percent(
  monthlyCost(baseline, model),
  monthlyCost(optimized, model),
);

if (reduction < 20) {
  throw new Error(`Projected reduction ${reduction.toFixed(1)}% is below 20%`);
}

if (process.argv.includes("--check")) {
  const committed = (await readFile(reportPath, "utf8")).replaceAll("\r\n", "\n");
  if (committed !== report) {
    console.error("docs/COST_OPTIMIZATION.md is stale. Diff from the committed file to what the inputs generate:\n");
    await printDiff(committed, report);
    console.error("Run `npm run cost:analyze` and commit docs/COST_OPTIMIZATION.md.");
    process.exit(1);
  }
  console.log(`Cost report is current; projected reduction ${reduction.toFixed(1)}%`);
} else {
  await writeFile(reportPath, report);
  console.log(`Generated ${path.relative(root, reportPath)} (${reduction.toFixed(1)}% reduction)`);
}
