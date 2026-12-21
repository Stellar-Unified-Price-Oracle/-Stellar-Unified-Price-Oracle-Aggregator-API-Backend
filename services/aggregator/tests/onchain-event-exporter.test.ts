import { describe, it, expect, beforeEach } from 'vitest';
import { Address, Keypair, xdr } from '@stellar/stellar-sdk';
import { register } from '../src/observability/metrics';
import { decodeContractEvent, OnchainEventDecodeError } from '../src/onchain-events/decoder';
import { EventsRpc, GetEventsRequest, OnchainEventExporter, RpcContractEvent } from '../src/onchain-events/exporter';

const CONTRACT = 'CCONTRACT';
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const str = (s: string) => xdr.ScVal.scvString(s);
const addr = () => new Address(Keypair.random().publicKey()).toScVal();
const u32 = (n: number) => xdr.ScVal.scvU32(n);

let seq = 0;
function event(ledger: number, topic: xdr.ScVal[], value: xdr.ScVal = xdr.ScVal.scvVoid()): RpcContractEvent {
  seq += 1;
  return { id: `e${seq}`, pagingToken: `p${seq}`, ledger, txHash: `tx${seq}`, topic, value, inSuccessfulContractCall: true };
}

class FakeRpc implements EventsRpc {
  requests: GetEventsRequest[] = [];
  constructor(public pages: { latestLedger: number; events: RpcContractEvent[] }[], public latest = 100) {}
  async getLatestLedger() {
    return { sequence: this.latest };
  }
  async getEvents(request: GetEventsRequest) {
    this.requests.push(request);
    const page = this.pages.shift();
    if (!page) return { latestLedger: this.latest, events: [] };
    if (page.events === undefined) throw new Error('rpc down');
    return page;
  }
}

async function value(name: string, labels: Record<string, string> = {}): Promise<number> {
  const metric = await register.getSingleMetric(name)!.get();
  const hit = metric.values.find((v) =>
    Object.entries(labels).every(([k, want]) => String(v.labels[k]) === want),
  );
  return hit?.value ?? 0;
}

describe('decodeContractEvent', () => {
  it('reads the event name from the first topic', () => {
    const decoded = decodeContractEvent(event(5, [sym('price_submitted'), str('BTC'), addr()]));
    expect(decoded.name).toBe('price_submitted');
    expect(decoded.topics[0]).toBe('BTC');
  });

  it('rejects events whose first topic is not a symbol', () => {
    expect(() => decodeContractEvent(event(5, [str('price_submitted')]))).toThrow(OnchainEventDecodeError);
    expect(() => decodeContractEvent(event(5, []))).toThrow(OnchainEventDecodeError);
  });
});

describe('OnchainEventExporter', () => {
  beforeEach(() => register.resetMetrics());

  it('exports submissions, governance and upgrade events and exporter health', async () => {
    const rpc = new FakeRpc([
      {
        latestLedger: 120,
        events: [
          event(101, [sym('price_submitted'), str('BTC'), addr()]),
          event(102, [sym('batch_entry_applied'), str('BTC')]),
          event(103, [sym('signer_added'), addr()]),
          event(104, [sym('upgrade_executed'), xdr.ScVal.scvBytes(Buffer.alloc(32, 0xab))], u32(2)),
          event(105, [sym('ttl_extended'), str('BTC'), addr()]),
          { ...event(106, [sym('price_submitted'), str('ETH'), addr()]), inSuccessfulContractCall: false },
        ],
      },
    ]);
    const exporter = new OnchainEventExporter({ rpc, contractId: CONTRACT, pollIntervalMs: 1000, now: () => 1_700_000_000_000 });

    const result = await exporter.pollOnce();

    expect(rpc.requests[0]).toEqual({ filters: [{ type: 'contract', contractIds: [CONTRACT] }], startLedger: 100, limit: 200 });
    expect(result).toEqual({ processed: 6, latestLedger: 120, processedLedger: 120 });
    expect(await value('onchain_price_submissions_total', { asset: 'BTC' })).toBe(2);
    expect(await value('onchain_price_submissions_total', { asset: 'ETH' })).toBe(0);
    expect(await value('onchain_last_submission_ledger', { asset: 'BTC' })).toBe(102);
    expect(await value('onchain_governance_events_total', { kind: 'signer_added' })).toBe(1);
    expect(await value('onchain_upgrade_events_total', { kind: 'upgrade_executed', from_hash: 'unknown', to_hash: 'abababababab' })).toBe(1);
    expect(await value('onchain_events_processed_total', { event_type: 'ttl_extended' })).toBe(1);
    expect(await value('onchain_exporter_last_success_timestamp')).toBe(1_700_000_000);
    expect(await value('onchain_exporter_ledger_lag')).toBe(0);
  });

  it('follows the cursor across polls and pages', async () => {
    const rpc = new FakeRpc(
      [
        { latestLedger: 300, events: [event(201, [sym('price_submitted'), str('XLM'), addr()]), event(250, [sym('price_submitted'), str('XLM'), addr()])] },
        { latestLedger: 300, events: [] },
      ],
      200,
    );
    const exporter = new OnchainEventExporter({ rpc, contractId: CONTRACT, pollIntervalMs: 1000, pageLimit: 2 });

    const first = await exporter.pollOnce();
    expect(first.processed).toBe(2);
    expect(rpc.requests[1]).toMatchObject({ cursor: expect.stringMatching(/^p/) });
    expect(rpc.requests[1].startLedger).toBeUndefined();
    expect(await value('onchain_price_submissions_total', { asset: 'XLM' })).toBe(2);

    await exporter.pollOnce();
    expect(rpc.requests[2].cursor).toBe(rpc.requests[1].cursor);
  });

  it('reports lag when it cannot catch up in one poll', async () => {
    const rpc = new FakeRpc([
      { latestLedger: 900, events: [event(500, [sym('price_submitted'), str('BTC'), addr()])] },
    ]);
    const exporter = new OnchainEventExporter({ rpc, contractId: CONTRACT, pollIntervalMs: 1000, pageLimit: 1, maxPagesPerPoll: 1, startLedger: 400 });

    await exporter.pollOnce();

    expect(rpc.requests[0].startLedger).toBe(400);
    expect(await value('onchain_exporter_ledger_lag')).toBe(401);
  });

  it('counts failed polls and leaves the success timestamp untouched', async () => {
    const rpc = new FakeRpc([{ latestLedger: 0, events: undefined as unknown as RpcContractEvent[] }]);
    const exporter = new OnchainEventExporter({ rpc, contractId: CONTRACT, pollIntervalMs: 1000 });

    await expect(exporter.pollOnce()).rejects.toThrow('rpc down');

    expect(await value('onchain_exporter_poll_errors_total')).toBe(1);
    expect(await value('onchain_exporter_last_success_timestamp')).toBe(0);
  });
});
