import { logger } from '../observability/logger';
import {
  onchainEventDecodeFailuresTotal,
  onchainEventsProcessedTotal,
  onchainExporterLastSuccessTimestamp,
  onchainExporterLedgerLag,
  onchainExporterPollErrorsTotal,
  onchainGovernanceEventsTotal,
  onchainLastSubmissionLedger,
  onchainPriceSubmissionsTotal,
  onchainUpgradeEventsTotal,
} from '../observability/metrics';
import { sanitizeAssetLabel } from '../observability/cardinality';
import {
  DecodedContractEvent,
  GOVERNANCE_EVENTS,
  KNOWN_EVENTS,
  RawContractEvent,
  SUBMISSION_EVENTS,
  decodeContractEvent,
  shortId,
} from './decoder';

export interface RpcContractEvent extends RawContractEvent {
  pagingToken?: string;
  inSuccessfulContractCall?: boolean;
}

export interface GetEventsRequest {
  filters: { type: 'contract'; contractIds: string[] }[];
  startLedger?: number;
  cursor?: string;
  limit?: number;
}

export interface EventsRpc {
  getEvents(request: GetEventsRequest): Promise<{ latestLedger: number; events: RpcContractEvent[] }>;
  getLatestLedger(): Promise<{ sequence: number }>;
}

export interface OnchainEventExporterOptions {
  rpc: EventsRpc;
  contractId: string;
  pollIntervalMs: number;
  startLedger?: number;
  pageLimit?: number;
  maxPagesPerPoll?: number;
  maxConsecutiveErrors?: number;
  now?: () => number;
}

export interface PollResult {
  processed: number;
  latestLedger: number;
  processedLedger: number;
}

export class OnchainEventExporter {
  private cursor: string | undefined;
  private nextStartLedger: number | undefined;
  private lastWasmHash: string | undefined;
  private consecutiveErrors = 0;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly pageLimit: number;
  private readonly maxPagesPerPoll: number;
  private readonly maxConsecutiveErrors: number;
  private readonly now: () => number;

  constructor(private readonly options: OnchainEventExporterOptions) {
    this.pageLimit = options.pageLimit ?? 200;
    this.maxPagesPerPoll = options.maxPagesPerPoll ?? 10;
    this.maxConsecutiveErrors = options.maxConsecutiveErrors ?? 5;
    this.now = options.now ?? Date.now;
    if (options.startLedger && options.startLedger > 0) this.nextStartLedger = options.startLedger;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = async (): Promise<void> => {
      try {
        await this.pollOnce();
      } catch {
        // pollOnce records the failure; the loop keeps going.
      }
      if (this.running) this.timer = setTimeout(tick, this.options.pollIntervalMs);
    };
    void tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async pollOnce(): Promise<PollResult> {
    try {
      const result = await this.readPages();
      this.consecutiveErrors = 0;
      onchainExporterLedgerLag.set(Math.max(0, result.latestLedger - result.processedLedger));
      onchainExporterLastSuccessTimestamp.set(Math.floor(this.now() / 1000));
      return result;
    } catch (err) {
      this.consecutiveErrors += 1;
      onchainExporterPollErrorsTotal.inc();
      const message = err instanceof Error ? err.message : String(err);
      if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
        logger.error(
          `[onchain-exporter] ${this.consecutiveErrors} consecutive getEvents failures; ` +
            `resetting to the latest ledger, events between the last cursor and now are skipped: ${message}`,
        );
        this.cursor = undefined;
        this.nextStartLedger = undefined;
        this.consecutiveErrors = 0;
      } else {
        logger.warn(`[onchain-exporter] getEvents failed: ${message}`);
      }
      throw err;
    }
  }

  private async readPages(): Promise<PollResult> {
    if (this.cursor === undefined && this.nextStartLedger === undefined) {
      this.nextStartLedger = (await this.options.rpc.getLatestLedger()).sequence;
    }
    const filters = [{ type: 'contract' as const, contractIds: [this.options.contractId] }];
    let processed = 0;
    let latestLedger = 0;
    let processedLedger = 0;

    for (let page = 0; page < this.maxPagesPerPoll; page++) {
      const request: GetEventsRequest = this.cursor
        ? { filters, cursor: this.cursor, limit: this.pageLimit }
        : { filters, startLedger: this.nextStartLedger, limit: this.pageLimit };
      const response = await this.options.rpc.getEvents(request);
      latestLedger = response.latestLedger;

      for (const event of response.events) {
        this.handle(event);
        this.cursor = event.pagingToken ?? event.id;
        processed++;
      }

      if (response.events.length < this.pageLimit) {
        processedLedger = latestLedger;
        if (this.cursor === undefined) this.nextStartLedger = latestLedger;
        break;
      }
      processedLedger = Math.max(0, response.events[response.events.length - 1].ledger - 1);
    }

    return { processed, latestLedger, processedLedger };
  }

  private handle(raw: RpcContractEvent): void {
    if (raw.inSuccessfulContractCall === false) return;
    let event: DecodedContractEvent;
    try {
      event = decodeContractEvent(raw);
    } catch (err) {
      onchainEventDecodeFailuresTotal.inc();
      logger.warn(
        `[onchain-exporter] undecodable event ${raw.id} at ledger ${raw.ledger}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }

    onchainEventsProcessedTotal.inc({ event_type: KNOWN_EVENTS.has(event.name) ? event.name : 'other' });

    if (SUBMISSION_EVENTS.has(event.name)) {
      const asset = sanitizeAssetLabel(String(event.topics[0] ?? ''));
      onchainPriceSubmissionsTotal.inc({ asset });
      onchainLastSubmissionLedger.set({ asset }, event.ledger);
      return;
    }

    if (event.name === 'upgrade_executed' || event.name === 'implementation_updated') {
      const to = event.name === 'upgrade_executed'
        ? shortId(event.topics[0])
        : shortId(Array.isArray(event.data) ? event.data[0] : event.data);
      const from = this.lastWasmHash ?? 'unknown';
      if (event.name === 'upgrade_executed') this.lastWasmHash = to;
      onchainUpgradeEventsTotal.inc({ kind: event.name, from_hash: from, to_hash: to });
      logger.warn(
        `[onchain-exporter] contract ${event.name} to ${to} at ledger ${event.ledger} (tx ${event.txHash})`,
      );
      return;
    }

    if (GOVERNANCE_EVENTS.has(event.name)) {
      onchainGovernanceEventsTotal.inc({ kind: event.name });
      logger.info(
        `[onchain-exporter] governance event ${event.name} at ledger ${event.ledger} (tx ${event.txHash})`,
      );
    }
  }
}
