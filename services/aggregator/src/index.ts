import { config, redactedConfigView } from './infrastructure/config';
import { brownoutPolicy } from './infrastructure/brownout';
import { tryCatchAsync } from './infrastructure/result';
import { logger } from './observability/logger';
import { CryptoCompareSource, RedstoneSource, BandSource, ReflectorSource } from './oracle-sources';
import { PriceAggregator } from './price-aggregation/aggregator';
import { anomalyDetector } from './price-aggregation/anomaly-detector';
import { driftDetector } from './price-aggregation/drift-detector';
import { AggregatedPrice, type NormalizedPrice, type OracleSourceName } from './infrastructure/types';
import { ContractPublisher } from './contract-publishing/publisher';
import { LeaderElector, InClusterLeaseClient } from './infrastructure/leader-election';
import { writeAggregatedSnapshot, toStoredAggregate } from './persistence/aggregated-store';
import { historyWriter, type HistoryRoundEntry } from './persistence/history-writer';
import { ObservationDeduper, recordDuplicateSkip } from './persistence/observation-dedupe';
import { appendUptimeSnapshot } from './persistence/uptime-history';
import { saveAggregates, toStoredAggregate } from './persistence/aggregate-store';
import { FileArchivalService } from './persistence/file-archival';
import { RegionPriceReplicator } from './replication/region-price-replicator';
import { RegionQuarantineManager } from './replication/region-quarantine';
import { KafkaReplicator } from './replication/kafka-replicator';
import { FeedReplicationMonitor } from './replication/feed-replication-monitor';
import { FeedHealthRouter } from './replication/feed-health-router';
import {
  oracleSourceUptimePercent,
  onChainPriceStalenessSeconds,
  onChainHeartbeatAlertsTotal,
  serviceStartupDurationMs,
  pipelineStageLatencyMs,
  pollCycleDurationMs,
  pollCycleOverrunsTotal,
  regionDriftKnown,
  providerDriftDetected,
  providerDriftMeanPriceChangePercent,
  providerDriftObservedAtCoverageChange,
  providerDriftReportingLagChangeSeconds,
  regionDriftPercent,
  regionPeersConfigured,
  regionPeersReporting,
  brownoutTierGauge,
  brownoutShedTotal,
  oracleSourceFetchesTotal,
  oracleAggregateContributionsTotal,
} from './observability/metrics';
import { DatabaseClient } from './persistence/database';
import { BaseSource, fetchSourcesConcurrently } from './oracle-sources/base';
import {
  assessProviderConcentration,
  parseShadowSources,
  recordProviderConcentration,
  recordProviderFreshness,
  recordShadowObservation,
} from './oracle-sources/provider-operations';
import { WebSocketServer } from './infrastructure/ws-server';
import { HealthServer } from './observability/health-server';
import { GracefulShutdownCoordinator, type ShutdownHooks } from './infrastructure/shutdown';
import { PollLoop } from './infrastructure/poll-loop';
import { isAbortError, throwIfAborted } from './infrastructure/abort';
import AlertManager from './observability/alert-manager';
import { SourceBiasTracker } from './price-aggregation/source-bias';
import { PriceUpdateCounters } from './observability/price-update-counters';
import { sourceCircuitBreaker } from './price-aggregation/source-circuit-breaker';
import { eventBus } from './domain-events';
import { decryptSecret } from './infrastructure/crypto';
import { flushDailyCounts } from './infrastructure/cost-model';
import { getVaultClient } from '@stellar-oracle/vault-client';
import {
  enforceStartupCardinalityBudget,
  incAnomaly,
  setAllowedAssets,
  setAllowedSources,
} from './observability/cardinality';
import {
  resolveCellTopology,
  CellTopologyError,
  type CellTopology,
} from './infrastructure/cell-topology';
import { SorobanRpc } from '@stellar/stellar-sdk';
import { OnchainEventExporter } from './onchain-events/exporter';

// In-process counters surfaced as structured log lines; the API /metrics
// endpoint (prom-client) collects the canonical Prometheus metrics.
const internalCounters = {
  priceUpdates: new Map<string, number>(),
};

// #1094 — a fetched price and an aggregate contribution are different
// events; they are counted in separate series so a contributing source is
// not counted twice per poll round.
const priceUpdateCounters = new PriceUpdateCounters();

function incSourceFetch(asset: string, source: string): void {
  priceUpdateCounters.recordFetch(asset, source);
  oracleSourceFetchesTotal.inc({ asset, source });
}

function incAggregateContributions(asset: string, sources: Iterable<string>): void {
  const unique = Array.from(new Set(sources));
  priceUpdateCounters.recordContributions(asset, unique);
  for (const source of unique) {
    oracleAggregateContributionsTotal.inc({ asset, source });
  }
}

// #889/#890/#893 — last successfully persisted history timestamp per asset, so
// skipped samples can be reported with the size of the gap they open.
const lastPersistedHistoryAt = new Map<string, number>();
const historySourceKey = (asset: string, source: string) => `${asset}|${source}`;
// Repeated cached observations are not re-stored on the database path either.
const dbHistoryDeduper = new ObservationDeduper();

function logHistoryGapRisk(
  price: { asset: string; source: string; timestamp: number },
  reason: 'brownout_shed' | 'db_append_failed' | 'file_append_failed',
  err?: unknown,
): void {
  const lastTs = lastPersistedHistoryAt.get(historySourceKey(price.asset, price.source));
  const gapSeconds = lastTs === undefined
    ? null
    : Math.max(0, Math.floor(price.timestamp - lastTs));
  logger.warn('[HistoryGap] price_history sample not persisted', {
    asset: price.asset,
    source: price.source,
    reason,
    sampleTimestamp: price.timestamp,
    lastPersistedTimestamp: lastTs ?? null,
    gapSeconds,
    error: err instanceof Error ? err.message : err === undefined ? undefined : String(err),
  });
}

// Issue #736 — cell topology resolved once at module load so that feed
// partitioning, dependency routing and per-cell health/metrics all agree on
// the same cell assignment. A duplicate-feed claim is fatal (see main()).
let cellTopology: CellTopology | null = null;
let cellTopologyError: CellTopologyError | null = null;
try {
  cellTopology = resolveCellTopology(config);
} catch (err) {
  if (err instanceof CellTopologyError) {
    cellTopologyError = err;
  } else {
    throw err;
  }
}

const aggregator = new PriceAggregator(undefined, process.env.VOLATILITY_FRESHNESS_POLICY
  ? JSON.parse(process.env.VOLATILITY_FRESHNESS_POLICY) : undefined, {
  // #1091 — a source whose fetch circuit is open is unavailable: its last
  // price must not contribute or count towards confidence/degradation.
  isSourceCircuitOpen: (source) => sourceCircuitBreaker.getStatus(source).state === 'OPEN',
});
const fileArchival = new FileArchivalService();
const regionReplicator = new RegionPriceReplicator();
const regionQuarantine = new RegionQuarantineManager();
// Issue #739 — per-feed replication lag and missing-sequence tracking.
const feedReplicationMonitor = new FeedReplicationMonitor({
  lagWarnMs: config.region.feedLagWarnMs,
  lagCriticalMs: config.region.feedLagCriticalMs,
  missingSequenceThreshold: config.region.feedMissingSequenceThreshold,
  windowSize: config.region.feedLagWindowSize,
});
// Issue #740 — consumer routing driven by per-feed freshness and integrity.
const feedHealthRouter = new FeedHealthRouter({
  priority: config.region.feedRoutingPriority,
  lagWarnMs: config.region.feedLagWarnMs,
  lagCriticalMs: config.region.feedLagCriticalMs,
  missingSequenceThreshold: config.region.feedMissingSequenceThreshold,
});
regionReplicator.setFeedMonitor(feedReplicationMonitor);
const alertManager = new AlertManager({
  webhookUrl: process.env.ALERT_WEBHOOK_URL ? decryptSecret(process.env.ALERT_WEBHOOK_URL) : undefined,
  slackWebhookUrl: process.env.ALERT_SLACK_WEBHOOK_URL ? decryptSecret(process.env.ALERT_SLACK_WEBHOOK_URL) : undefined,
  pagerDutyRoutingKey: process.env.ALERT_PAGERDUTY_ROUTING_KEY ? decryptSecret(process.env.ALERT_PAGERDUTY_ROUTING_KEY) : undefined,
  opsGenieApiKey: process.env.ALERT_OPSGENIE_API_KEY ? decryptSecret(process.env.ALERT_OPSGENIE_API_KEY) : undefined,
  emailWebhookUrl: process.env.ALERT_EMAIL_WEBHOOK_URL ? decryptSecret(process.env.ALERT_EMAIL_WEBHOOK_URL) : undefined,
  emailRecipients: (process.env.ALERT_EMAIL_RECIPIENTS || '').split(',').map((s) => s.trim()).filter(Boolean),
  sourceDisagreementThresholdPercent: parseFloat(process.env.ALERT_SOURCE_DISAGREEMENT_PERCENT || '5'),
  slaBreachMaxPerWindow: parseInt(process.env.ALERT_SLA_BREACH_MAX_PER_WINDOW || '10', 10),
  slaBreachWindowSeconds: parseInt(process.env.ALERT_SLA_BREACH_WINDOW_SECONDS || '300', 10),
});
const sourceBiasTracker = new SourceBiasTracker();

let lastAggregated: AggregatedPrice[] = [];
const startupStartedAt = Date.now();
let startupTimeMs = 0;
// Issue #382 — on-chain price staleness heartbeat, seconds since last on-chain
// update per asset; surfaced on the /health status page.
const onChainHeartbeat: Record<string, number> = {};
let db: DatabaseClient | null = null;
let pollSources: BaseSource[] = [];
let shadowSourceNames = parseShadowSources(process.env.SHADOW_PROVIDER_SOURCES);
let publisher: ContractPublisher | null = null;
let leaderElector: LeaderElector | null = null;
// Issue #579 — readiness flag flipped before any other shutdown step.
let shutdownInProgress = false;

async function poll(signal?: AbortSignal): Promise<AggregatedPrice[]> {
  // Issue #741 — evaluate brownout tier at the start of every cycle. Price
  // freshness and publication are never gated; only non-critical work is shed.
  const tierChange = brownoutPolicy.evaluate();
  if (tierChange) {
    brownoutTierGauge.set({ tier: tierChange.tier }, 1);
    for (const other of ['full', 'reduced', 'minimal'] as const) {
      if (other !== tierChange.tier) brownoutTierGauge.set({ tier: other }, 0);
    }
    logger[tierChange.tier === 'full' ? 'info' : 'warn'](`[Brownout] Tier ${tierChange.previous} -> ${tierChange.tier}`, {
      reason: tierChange.reason,
      shed: brownoutPolicy.getShedFeatures(),
    });
  }

  const sources: BaseSource[] = pollSources;
  const sourcePricesByAsset: Map<string, { source: string; price: string }[]> = new Map();
  // Issue #524 — file-backed history is collected for the whole round and
  // written once per asset after the fetch phase, asynchronously.
  const roundHistory: (HistoryRoundEntry & { price: NormalizedPrice })[] = [];
  const sourceFetchStarted = performance.now();

  // Issue #736 — only poll the feeds assigned to this deployment's cell. A
  // failure in this cell's dependencies therefore cannot stall feeds owned by
  // other cells, and vice versa.
  const cellAssets = cellTopology ? cellTopology.assets : config.assets;

  for (const source of sources) {
    const prices = await source.fetchAll(cellAssets, signal);
    for (const price of prices) {
      // Issue #575 — a poll aborted on its deadline must not write anything:
      // the next cycle may already own this round's history and submission.
      throwIfAborted(signal);
      recordProviderFreshness(price);
      if (shadowSourceNames.has(price.source.toLowerCase())) {
        recordShadowObservation(price, aggregator.getFreshSourcePricesForAsset(price.asset));
        continue;
      }

      eventBus.publish({
        type: 'price_fetched',
        payload: price,
        timestamp: Date.now(),
      });

      aggregator.updateSourcePrice(price);
      incSourceFetch(price.asset, price.source);

      const list = sourcePricesByAsset.get(price.asset) || [];
      // Keep decimals with the price: cross-source comparisons must
      // normalize scales first (#1092, #1093).
      list.push(price);
      sourcePricesByAsset.set(price.asset, list);

      // Issue #741 — history persistence is non-critical; shed under reduced/minimal.
      if (brownoutPolicy.isFeatureEnabled('history_persistence')) {
        if (db && db.isInitialized()) {
          if (dbHistoryDeduper.isDuplicate(price.asset, price.source, price.observedAt)) {
            recordDuplicateSkip(price.asset, price.source);
            continue;
          }
          try {
            await db.appendHistoricalPrice(
              price.asset,
              price.price.toString(),
              price.decimals,
              price.source,
              price.timestamp,
            );
            dbHistoryDeduper.record(price.asset, price.source, price.timestamp);
            lastPersistedHistoryAt.set(historySourceKey(price.asset, price.source), price.timestamp);
          } catch (err) {
            // #889/#890/#893 — a failed append is a silent history gap in the
            // making; surface it before the scheduled gap detector fires.
            logHistoryGapRisk(price, 'db_append_failed', err);
          }
        } else {
          roundHistory.push({
            asset: price.asset,
            price,
            observedAt: price.observedAt,
            entry: {
              price: price.price.toString(),
              decimals: price.decimals,
              source: price.source,
              timestamp: price.timestamp,
            },
          });
        }
      } else {
        brownoutShedTotal.inc({ feature: 'history_persistence' });
        logHistoryGapRisk(price, 'brownout_shed');
      }
    }

    // Publish SourceDegradedEvent if source is unhealthy
    if (!source.health.healthy) {
      eventBus.publish({
        type: 'source_degraded',
        payload: {
          source: source.name,
          reason: 'Source is unhealthy',
        },
        timestamp: Date.now(),
      });
    }
  }

  pipelineStageLatencyMs.observe({ stage: 'source_fetch', status: 'ok' }, performance.now() - sourceFetchStarted);
  throwIfAborted(signal);

  if (roundHistory.length > 0) {
    const historyResult = await historyWriter.writeRound(roundHistory);
    const skipped = new Set<HistoryRoundEntry>(historyResult.skipped);
    for (const item of roundHistory) {
      const failure = historyResult.failed.get(item.asset);
      if (failure) {
        logHistoryGapRisk(item.price, 'file_append_failed', failure.error);
      } else if (!skipped.has(item)) {
        lastPersistedHistoryAt.set(historySourceKey(item.asset, item.price.source), item.price.timestamp);
      }
    }
    for (const [asset, failure] of historyResult.failed) {
      logger.error('Failed to append historical prices for asset', {
        asset,
        entries: failure.entries.length,
        error: failure.error instanceof Error ? failure.error.message : String(failure.error),
      });
    }
    throwIfAborted(signal);
  }

  const aggregationStarted = performance.now();
  // #1091 — prune assets removed from config/cell assignment and source
  // prices past the hard maximum age before aggregating this round.
  const aggregated = aggregator.getAllPrices(cellAssets);
  for (const asset of cellAssets) {
    for (const price of aggregator.getSourcePricesForAsset(asset)) recordProviderFreshness(price);
    const price = aggregated.find((candidate) => candidate.asset === asset);
    const concentration = assessProviderConcentration(asset, price?.sources ?? []);
    recordProviderConcentration(concentration);
  }
  pipelineStageLatencyMs.observe({ stage: 'aggregation', status: 'ok' }, performance.now() - aggregationStarted);

  // Issue #1106 — persist the round's aggregates; the API serves these, not raw source rows.
  if (aggregated.length > 0 && (!leaderElector || leaderElector.isLeader())) {
    const stored = await tryCatchAsync(async () => {
      if (db && db.isInitialized()) await db.appendAggregatedPrices(aggregated.map(toStoredAggregate));
      await writeAggregatedSnapshot(aggregated);
    });
    if (!stored.ok) {
      logger.error('Failed to persist aggregated prices', {
        assetCount: aggregated.length,
        error: stored.error instanceof Error ? stored.error.message : String(stored.error),
      });
    }
  }

  // Dashboard series (issue #1063): per-source circuit breaker state.
  for (const [source, status] of Object.entries(sourceCircuitBreaker.getAllStatuses())) {
    oracleCircuitBreakerState.set(
      { source },
      status.state === 'OPEN' ? 2 : status.state === 'HALF_OPEN' ? 1 : 0,
    );
  }

  const replicationStarted = performance.now();
  regionReplicator.mergeLocalPrices(aggregated);
  pipelineStageLatencyMs.observe({ stage: 'replication', status: 'ok' }, performance.now() - replicationStarted);
  if (replicationPublisher) void replicationPublisher.publish();
  const allSourceNames = ['cryptocompare', 'redstone', 'band', 'reflector'];
  for (const ap of aggregated) {
    throwIfAborted(signal);
    // Publish PriceAggregatedEvent
    eventBus.publish({
      type: 'price_aggregated',
      payload: ap,
      timestamp: Date.now(),
    });

    const usdPrice = BigInt(ap.price) / (10n ** BigInt(ap.decimals));
    oraclePriceUsd.set({ asset: ap.asset }, Number(ap.price) / 10 ** ap.decimals);
    const healthStatuses = sources.map((s) => ({
      name: s.name,
      healthy: s.health.healthy,
      uptime: `${s.health.uptimePercent}%`,
      uptimeWindow: s.health.uptimeWindow,
      consecutiveFailures: s.health.consecutiveFailures,
    }));
    logger.info(`Aggregated ${ap.asset}: ~$${usdPrice} (sources: ${ap.sources.join(', ')}, confidence: ${(ap.confidence * 100).toFixed(0)}%)`, { health: healthStatuses });

    incAggregateContributions(ap.asset, ap.sources);

    const participation: Record<string, number> = {};
    for (const src of allSourceNames) {
      participation[src] = ap.sources.includes(src as OracleSourceName) ? 1 : 0;
    }
    logger.debug(`[Metrics] Source participation for ${ap.asset}`, participation);

    if (ap.anomaly) {
      // Publish AnomalyDetectedEvent
      eventBus.publish({
        type: 'anomaly_detected',
        payload: {
          asset: ap.asset,
          anomaly: ap.anomaly,
        },
        timestamp: Date.now(),
      });

      incAnomaly(ap.asset, ap.anomaly.method);
      logger.warn(`[Anomaly] ${ap.asset} score=${ap.anomaly.score.toFixed(3)} method=${ap.anomaly.method}: ${ap.anomaly.details}`);
    }

    // Check price against alert thresholds (critical: always runs)
    await alertManager.checkPrice(ap);

    // Issue #707 — detect provider semantic drift against versioned baselines
    const driftResult = driftDetector.detectDrift(ap.asset, [
      ...aggregator.getSourcePrices(ap.asset),
    ]);
    for (const comparison of driftResult.comparisons) {
      providerDriftDetected.set(
        { asset: comparison.asset, source: comparison.source, baseline_version: comparison.baselineVersion },
        comparison.driftDetected ? 1 : 0,
      );
      providerDriftMeanPriceChangePercent.set(
        { asset: comparison.asset, source: comparison.source, baseline_version: comparison.baselineVersion },
        comparison.meanPriceChangePercent,
      );
      providerDriftObservedAtCoverageChange.set(
        { asset: comparison.asset, source: comparison.source, baseline_version: comparison.baselineVersion },
        comparison.observedAtCoverageChange,
      );
      providerDriftReportingLagChangeSeconds.set(
        { asset: comparison.asset, source: comparison.source, baseline_version: comparison.baselineVersion },
        comparison.reportingLagChangeSeconds ?? 0,
      );
      if (comparison.driftDetected) {
        eventBus.publish({
          type: 'provider_drift_detected',
          payload: comparison,
          timestamp: Date.now(),
        });
        logger.warn(
          `[Drift] ${comparison.asset}/${comparison.source} drift detected vs baseline ${comparison.baselineVersion}: ${comparison.driftReasons.join('; ')}`,
        );
      }
    }

    // Check for disagreement between live oracle sources — non-essential
    // webhook fan-out is shed under brownout, but the check itself is kept.
    const sourcePrices = sourcePricesByAsset.get(ap.asset);
    if (sourcePrices && brownoutPolicy.isFeatureEnabled('source_disagreement_alerts')) {
      await alertManager.checkSourceDisagreement(ap.asset, sourcePrices);
      for (const entry of sourcePrices) {
        const estimate = sourceBiasTracker.observe(ap.asset, entry,
          sourcePrices.filter((peer) => peer.source !== entry.source));
        if (estimate?.significant) await alertManager.reportSourceBias(ap.asset, entry.source, estimate);
      }
    } else if (sourcePrices) {
      brownoutShedTotal.inc({ feature: 'source_disagreement_alerts' });
    }
  }

  const drift = regionReplicator.getDriftReport();
  regionDriftPercent.set({ region: config.region.id }, drift.maxDriftPercent);
  regionDriftKnown.set({ region: config.region.id }, drift.driftKnown ? 1 : 0);
  regionPeersReporting.set({ region: config.region.id }, drift.peerCount);
  if (!drift.driftKnown && config.region.activeActive) {
    logger.warn('Cross-region drift cannot be computed: no peer region has reported', {
      region: config.region.id,
      regionCount: drift.regionCount,
      configuredPeers: config.region.peers,
    });
  }
  if (drift.maxDriftPercent > config.region.driftAlertPercent) {
    logger.warn('Cross-region price drift exceeds threshold', drift);
  }
  const quarantine = regionQuarantine.evaluate(drift, feedReplicationMonitor.getFeedHealthSnapshot());
  if (quarantine.transition) {
    logger[quarantine.quarantined ? 'error' : 'info'](`Region ${config.region.id} ${quarantine.transition}`, {
      quarantine,
      drift,
    });
    await alertManager.reportRegionQuarantine({
      region: config.region.id,
      transition: quarantine.transition,
      maxDriftPercent: drift.maxDriftPercent,
      thresholdPercent: config.region.driftAlertPercent,
      recoverPercent: config.region.quarantineRecoverPercent,
      driftKnown: drift.driftKnown,
      regionCount: drift.regionCount,
      peerCount: drift.peerCount,
    });
  }
  if (publisher) {
    publisher.setPublishingEnabled(
      !quarantine.quarantined,
      quarantine.quarantined ? quarantine.reason ?? 'cross-region drift' : 'quarantine cleared',
    );
  }

  // Issue #739/#740 — evaluate per-feed health and route consumers accordingly.
  const feedHealth = feedReplicationMonitor.evaluate();
  const routingDecision = feedHealthRouter.route(feedHealth);
  if (routingDecision.failover) {
    logger.warn('Feed health routing triggered failover', {
      region: config.region.id,
      decision: routingDecision,
    });
    await alertManager.reportFeedHealthFailover({
      region: config.region.id,
      decision: routingDecision,
      feeds: feedHealth,
    });
  }
  for (const feed of feedHealth) {
    if (feed.status === 'critical') {
      logger.error('Feed replication lag critical', { region: config.region.id, feed });
    } else if (feed.status === 'degraded') {
      logger.warn('Feed replication lag degraded', { region: config.region.id, feed });
    }
  }

  const unhealthy = sources.filter((s) => !s.health.healthy);
  if (unhealthy.length > 0) {
    logger.warn(`Unhealthy sources: ${unhealthy.map((s) => s.name).join(', ')}`);
  }

  throwIfAborted(signal);
  if (config.soroban.contractId && publisher && leaderElector && !leaderElector.isLeader()) {
    logger.debug('Skipping on-chain publication: not the publisher leader');
  } else if (config.soroban.contractId && publisher) {
    const published = await tryCatchAsync(() => publisher!.publishAggregated(aggregated, { signal }));
    if (!published.ok && isAbortError(published.error, signal)) throw published.error;
    if (!published.ok) {
      logger.error('Failed to publish aggregated prices to the contract', {
        assetCount: aggregated.length,
        error: published.error.message,
        errorStack: published.error.stack,
      });
    }

    // Publish PricePublishedEvent
    eventBus.publish({
      type: 'price_published',
      payload: aggregated,
      timestamp: Date.now(),
    });

    // Issue #382 — on-chain price staleness heartbeat: detect when the
    // contract itself stops receiving submissions, independent of whether
    // this aggregator process looks healthy.
    for (const asset of cellTopology ? cellTopology.assets : config.assets) {
      throwIfAborted(signal);
      const onChainTimestamp = await publisher.getOnChainTimestamp(asset);
      if (onChainTimestamp === null) continue;

      const ageSeconds = Math.floor(Date.now() / 1000) - onChainTimestamp;
      onChainPriceStalenessSeconds.set({ asset }, ageSeconds);

      const isStale = await alertManager.checkOnChainHeartbeat(
        asset,
        onChainTimestamp,
        Math.floor(config.stalenessThresholdMs / 1000),
      );
      if (isStale) {
        onChainHeartbeatAlertsTotal.inc({ asset });
      }
      onChainHeartbeat[asset] = ageSeconds;
    }
  }

  throwIfAborted(signal);
  lastAggregated = aggregated;

  for (const source of sources) {
    source.refreshUptime();
    // Issue #741 — uptime history snapshots are non-critical background work.
    if (brownoutPolicy.isFeatureEnabled('uptime_history')) {
      appendUptimeSnapshot(source.name, source.health);
    } else {
      brownoutShedTotal.inc({ feature: 'uptime_history' });
    }
    oracleSourceUptimePercent.set({ source: source.name }, source.health.uptimePercent);
  }

  return aggregated;
}

async function main(): Promise<void> {
  logger.info('Stellar Price Oracle Aggregator starting...');

  // Issue #736 — refuse to start if two cells claim the same feed. Overlapping
  // ownership would let one cell's failure bleed into another's feeds.
  if (cellTopologyError || !cellTopology) {
    logger.error('Cell topology is invalid; refusing to start', {
      error: cellTopologyError?.message ?? 'cell topology not resolved',
      duplicates: cellTopologyError?.duplicates ?? [],
    });
    process.exit(1);
  }

  logger.info('Cell topology resolved', {
    cellId: cellTopology.cellId,
    assets: cellTopology.assets,
    dependencies: cellTopology.dependencies,
    cells: cellTopology.cells.map((c) => ({ cellId: c.cellId, assets: c.assets })),
  });

  logger.info(`Polling interval: ${config.pollingIntervalMs}ms`);
  logger.info(`Watched assets (cell ${cellTopology.cellId}): ${cellTopology.assets.join(', ')}`);
  logger.info(
    'Resolved configuration (redacted)',
    redactedConfigView(config) as Record<string, unknown>,
  );

  // Enforce Prometheus cardinality budget for configured sources and assets (#553)
  // Issue #736 — scope the budget to this cell's feeds only.
  enforceStartupCardinalityBudget(['cryptocompare', 'redstone', 'band', 'reflector'], cellTopology.assets);
  setAllowedAssets(cellTopology.assets);
  setAllowedSources(['cryptocompare', 'redstone', 'band', 'reflector']);

  for (const asset of cellTopology.assets) {
    anomalyDetector.applyRuntimeConfig(asset);
    const summary = anomalyDetector.getConfigSummary(asset);
    logger.info(`[AnomalyConfig] ${asset}: zscore=${summary.config.zScoreThreshold}, deviation=${summary.config.movingAverageDeviationPercent}%, volatility=${summary.config.volatilityMultiplier}, false_positive_rate=${summary.falsePositiveRate.toFixed(3)}`);
  }

  // Initialize Vault for contract admin key management
  try {
    const vault = getVaultClient();
    await vault.initialize();

    // Load contract admin key from Vault; fall back to env if not present
    const vaultAdmin = await vault.loadContractAdmin();
    if (vaultAdmin && !process.env.ADMIN_SECRET_KEY) {
      process.env.ADMIN_SECRET_KEY = decryptSecret(vaultAdmin.secretKey);
      logger.info('Loaded contract admin key from Vault');
    } else if (!vaultAdmin && process.env.ADMIN_SECRET_KEY) {
      await vault.seedDefaults({
        contractAdmin: {
          secretKey: process.env.ADMIN_SECRET_KEY,
          contractId: config.soroban.contractId,
          networkPassphrase: config.soroban.networkPassphrase,
          label: 'default-admin',
        },
      });
      logger.info('Seeded contract admin key into Vault from environment');
    }
    logger.info('Vault secrets engine initialized');
  } catch (err) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(`Vault is required in production and is unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
    logger.warn('Vault not available — using environment-based secrets fallback', err);
  }

  if (!config.soroban.contractId) {
    logger.warn('No contract ID configured — running in dry-run mode');
  } else if (!config.soroban.adminSecret) {
    logger.error('ADMIN_SECRET_KEY is required when CONTRACT_ID is configured');
    process.exitCode = 1;
    return;
  }

  if (config.database.url) {
    try {
      db = new DatabaseClient(config.database.url, logger);
      await db.initialize();
      logger.info('PostgreSQL database connected');
    } catch (err) {
      logger.warn('Failed to connect to PostgreSQL, falling back to file-based storage', err);
      db = null;
    }
  } else {
    logger.info('DATABASE_URL not configured, using file-based storage');
  }

  const resolvedPorts = { base: config.port, ws: config.port + 1, http: config.port + 2 };

  const wss = new WebSocketServer(config.port);
  wss.start();

  // Issue #736 — route each source through this cell's dependency endpoints so
  // a dependency outage is confined to the cell that depends on it.
  const persistentSources = {
    cryptocompare: new CryptoCompareSource({ endpoint: cellTopology.dependencies.cryptocompare ?? cellTopology.dependencies.chainlink }),
    redstone: new RedstoneSource({ endpoint: cellTopology.dependencies.redstone }),
    band: new BandSource({ endpoint: cellTopology.dependencies.band }),
    reflector: new ReflectorSource({ endpoint: cellTopology.dependencies.reflector }),
  };
  pollSources = Object.values(persistentSources);
  shadowSourceNames = parseShadowSources(process.env.SHADOW_PROVIDER_SOURCES);
  const knownSources = new Set(pollSources.map((source) => source.name));
  for (const source of shadowSourceNames) {
    if (!knownSources.has(source)) {
      throw new Error(`SHADOW_PROVIDER_SOURCES contains unregistered adapter: ${source}`);
    }
  }
  if (shadowSourceNames.size > 0) {
    logger.warn('[ProviderShadow] Shadow mode enabled; listed adapters will not contribute to aggregation', {
      sources: [...shadowSourceNames],
    });
  }

  // Subscribe to SLA breach events and route to alert manager
  eventBus.subscribe('sla_breach', (event) => {
    if (event.type === 'sla_breach') {
      alertManager.checkSlaBreach(
        event.payload.source,
        event.payload.asset,
        event.payload.elapsedSeconds,
      );
    }
  });

  const healthServer = new HealthServer(config.port + 2, () => ({
    evidence: (asset: string) => aggregator.getEvidence(asset),
    sourceHealth: {
      cryptocompare: persistentSources.cryptocompare.health,
      redstone: persistentSources.redstone.health,
      band: persistentSources.band.health,
      reflector: persistentSources.reflector.health,
    },
    lastAggregated,
    replicatedPrices: regionReplicator.getLatestPrices(),
    region: regionQuarantine.getStatus(),
    // Issue #736 — per-cell health so operators can see which cell owns which
    // feeds and whether this cell's dependencies are degraded.
    cell: {
      cellId: cellTopology.cellId,
      assets: cellTopology.assets,
      dependencies: cellTopology.dependencies,
    },
    circuitBreakerMetrics: aggregator.getCircuitBreakerMetrics(),
    circuitBreakerStates: sourceCircuitBreaker.getAllStatuses(),
    uptime: process.uptime(),
    startupTimeMs,
    onChainHeartbeat,
    ports: resolvedPorts,
    brownout: brownoutPolicy.getStatus(),
  }));
  healthServer.start();
  logger.info(
    `Resolved ports: ws=${resolvedPorts.ws} health+metrics=${resolvedPorts.http} ` +
      `(PORT base ${resolvedPorts.base}; no listener on the base port)`,
  );

  regionPeersConfigured.set({ region: config.region.id }, config.region.peers.length);
  // Issue #736 — per-cell metrics: feed ownership and dependency endpoints.
  cellFeedsAssigned.set({ cell: cellTopology.cellId }, cellTopology.assets.length);
  for (const [source, endpoint] of Object.entries(cellTopology.dependencies)) {
    cellDependencyEndpointInfo.set({ cell: cellTopology.cellId, source }, endpoint);
  }
  if (config.region.activeActive && config.kafka.brokers.length > 0) {
    replicationPublisher = new KafkaReplicator(
      {
        regionId: config.region.id,
        kafkaBrokers: config.kafka.brokers,
        replicationTopic: config.region.replicationTopic,
        consumerGroup: `${config.region.id}-replication`,
        maxReplicationLagMs: config.region.maxReplicationLagMs,
        sslEnabled: config.kafka.sslEnabled,
      },
      regionReplicator,
    );
    await replicationPublisher.ensureStarted();
  } else {
    logger.info('Cross-region replication disabled', {
      activeActive: config.region.activeActive,
      brokersConfigured: config.kafka.brokers.length,
      peers: config.region.peers,
    });
  }

  if (config.soroban.contractId) {
    publisher = new ContractPublisher();
    logger.info('Initialized process-scoped ContractPublisher');
    if (process.env.LEADER_ELECTION_ENABLED === 'true') {
      const activePublisher = publisher;
      leaderElector = new LeaderElector({
        identity: process.env.POD_NAME ?? `aggregator-${process.pid}`,
        leaseName: process.env.LEADER_ELECTION_LEASE_NAME ?? `aggregator-publisher-${config.region.id}`,
        leaseDurationMs: Number(process.env.LEADER_ELECTION_LEASE_MS ?? 15_000),
        client: new InClusterLeaseClient(),
      });
      leaderElector.on('elected', (epoch) => activePublisher.adoptFencingEpoch(epoch));
      leaderElector.on('deposed', () => activePublisher.relinquishLeadership());
      await leaderElector.start();
    }
  }

  await poll();
  startupTimeMs = Date.now() - startupStartedAt;
  serviceStartupDurationMs.set({ service: 'aggregator' }, startupTimeMs);
  logger.info(`Aggregator startup complete in ${startupTimeMs}ms`);

  // Issue #575 — self-scheduling, single-flight poll loop. A cycle that hits
  // its deadline is aborted and stays in flight until poll() has actually
  // returned, so an orphaned poll can never overlap the next cycle.
  const OVERRUN_ALERT_THRESHOLD = 3;
  const pollLoop = new PollLoop<AggregatedPrice[]>({
    intervalMs: config.pollingIntervalMs,
    deadlineMs: Math.max(10_000, config.pollingIntervalMs * 1.5),
    run: (signal) => poll(signal),
    onResult: (prices) => wss.broadcast({ type: 'price_update', data: prices }),
    onError: (err, aborted) => {
      logger.error(aborted ? 'Poll cycle aborted; its remaining writes were discarded' : 'Poll cycle failed', err);
    },
    onOverrun: (consecutive) => {
      pollCycleOverrunsTotal.inc();
      logger.warn('[PollLoop] Overrun detected: previous cycle still in flight; skipping overlapping tick');
      if (consecutive >= OVERRUN_ALERT_THRESHOLD) {
        logger.error(`[PollLoop] Sustained overrun alert: ${consecutive} consecutive cycles exceeded polling interval ${config.pollingIntervalMs}ms`);
      }
    },
    onCycleComplete: (elapsedMs, overran) => {
      pollCycleDurationMs.observe(elapsedMs);
      if (overran) {
        pollCycleOverrunsTotal.inc();
        logger.warn(`[PollLoop] Cycle duration ${elapsedMs.toFixed(0)}ms exceeded interval ${config.pollingIntervalMs}ms`);
      }
    },
  });
  pollLoop.start();

  // Issue #741 — file archival is a non-critical background job; it is started
  // only when the current tier permits it and re-evaluated on tier changes.
  if (brownoutPolicy.isFeatureEnabled('file_archival')) {
    fileArchival.start();
  } else {
    brownoutShedTotal.inc({ feature: 'file_archival' });
  }

  const onchainExporter =
    config.onchainExporter.enabled && config.soroban.contractId
      ? new OnchainEventExporter({
          rpc: new SorobanRpc.Server(config.soroban.rpcUrl, {
            allowHttp: config.soroban.rpcUrl.startsWith('http://'),
          }),
          contractId: config.soroban.contractId,
          pollIntervalMs: config.onchainExporter.pollIntervalMs,
          startLedger: config.onchainExporter.startLedger,
        })
      : null;
  if (onchainExporter) {
    onchainExporter.start();
  } else {
    logger.warn('[onchain-exporter] disabled (ONCHAIN_EXPORTER_ENABLED=false or CONTRACT_ID unset)');
  }

  // Issue #579 — one idempotent handler covers SIGTERM and SIGINT.
  const shutdownHooks: ShutdownHooks = {
    flipReadiness: () => {
      shutdownInProgress = true;
      pollLoop.stop();
      logger.info('[Shutdown] Readiness flipped to not-ready; waiting for the in-flight poll cycle to finish');
    },
    stopScheduledWork: () => {
      pollLoop.stop();
      fileArchival.stop();
      onchainExporter?.stop();
    },
    waitForInFlightCycle: () => pollLoop.waitForIdle(config.shutdown.drainDeadlineMs),
    drainRetryQueue: async () => {
      if (publisher) await publisher.shutdown();
      await leaderElector?.stop();
    },
    closeServers: async () => {
      // #583 — flush persisted daily call counters so budgets survive restarts.
      flushDailyCounts();
      // #739 — flush final per-feed lag metrics before listeners close.
      feedReplicationMonitor.flushMetrics();
      wss.stop();
      healthServer.stop();
    },
    disconnectDatabase: async () => {
      if (!db) return;
      await db.disconnect();
    },
  };

  const shutdownCoordinator = new GracefulShutdownCoordinator(shutdownHooks, {
    drainDeadlineMs: config.shutdown.drainDeadlineMs,
    forceExitMs: config.shutdown.forceExitMs,
  });
  shutdownCoordinator.register(['SIGTERM', 'SIGINT']);

  // Issue #741 — react to tier transitions: start/stop non-critical background
  // jobs as the tier changes. Price polling and publication are never touched.
  brownoutPolicy.onTierChange((change) => {
    if (change.tier === 'full') {
      fileArchival.start();
    } else {
      fileArchival.stop();
    }
  });
}

if (require.main === module) {
  main().catch((err) => {
    logger.error('Fatal error', err);
    process.exit(1);
  });
}
