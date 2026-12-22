import fs from 'fs';
import https from 'https';
import { EventEmitter } from 'events';
import { logger } from '../observability/logger';

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

export interface LeaseSpec {
  holderIdentity?: string | null;
  leaseDurationSeconds?: number;
  acquireTime?: string | null;
  renewTime?: string | null;
  leaseTransitions?: number;
}

export interface Lease {
  metadata: { name: string; namespace?: string; resourceVersion?: string };
  spec: LeaseSpec;
}

export interface LeaseClient {
  get(name: string): Promise<Lease | null>;
  create(lease: Lease): Promise<Lease>;
  update(lease: Lease): Promise<Lease>;
}

export interface LeaderElectorOptions {
  identity: string;
  leaseName: string;
  leaseDurationMs?: number;
  renewIntervalMs?: number;
  client: LeaseClient;
  now?: () => number;
}

export declare interface LeaderElector {
  on(event: 'elected', listener: (epoch: number) => void): this;
  on(event: 'deposed', listener: () => void): this;
}

/**
 * Kubernetes `Lease` based leader election (#1103). Only the holder of the
 * lease publishes on-chain. The lease's `leaseTransitions` counter is the
 * fencing epoch: it increases on every change of holder, so a deposed
 * leader's in-flight submissions carry a lower epoch and are rejected.
 */
export class LeaderElector extends EventEmitter {
  private leader = false;
  private epoch = 0;
  private timer: NodeJS.Timeout | null = null;
  private lastRenewMs = 0;
  private readonly leaseDurationMs: number;
  private readonly renewIntervalMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: LeaderElectorOptions) {
    super();
    this.leaseDurationMs = opts.leaseDurationMs ?? 15_000;
    this.renewIntervalMs = opts.renewIntervalMs ?? Math.floor(this.leaseDurationMs / 3);
    this.now = opts.now ?? Date.now;
  }

  isLeader(): boolean {
    if (this.leader && this.now() - this.lastRenewMs >= this.leaseDurationMs) this.setLeader(false);
    return this.leader;
  }

  getEpoch(): number {
    return this.epoch;
  }

  async start(): Promise<void> {
    await this.tick();
    this.timer = setInterval(() => { void this.tick(); }, this.renewIntervalMs);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!this.leader) return;
    try {
      const lease = await this.opts.client.get(this.opts.leaseName);
      if (lease && lease.spec.holderIdentity === this.opts.identity) {
        await this.opts.client.update({ ...lease, spec: { ...lease.spec, holderIdentity: null, renewTime: null } });
      }
    } catch (err) {
      logger.warn('Failed to release leader lease', { error: err instanceof Error ? err.message : String(err) });
    }
    this.setLeader(false);
  }

  async tick(): Promise<boolean> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const durationSeconds = Math.ceil(this.leaseDurationMs / 1000);
    try {
      const lease = await this.opts.client.get(this.opts.leaseName);
      if (!lease) {
        const created = await this.opts.client.create({
          metadata: { name: this.opts.leaseName },
          spec: { holderIdentity: this.opts.identity, leaseDurationSeconds: durationSeconds,
            acquireTime: nowIso, renewTime: nowIso, leaseTransitions: 0 },
        });
        this.acquired(created, nowMs);
        return true;
      }
      const spec = lease.spec;
      const holder = spec.holderIdentity ?? null;
      const renewMs = spec.renewTime ? Date.parse(spec.renewTime) : 0;
      const expired = !holder || nowMs - renewMs >= (spec.leaseDurationSeconds ?? durationSeconds) * 1000;
      if (holder === this.opts.identity) {
        const renewed = await this.opts.client.update({ ...lease,
          spec: { ...spec, renewTime: nowIso, leaseDurationSeconds: durationSeconds } });
        this.acquired(renewed, nowMs);
        return true;
      }
      if (expired) {
        const taken = await this.opts.client.update({ ...lease, spec: { ...spec,
          holderIdentity: this.opts.identity, leaseDurationSeconds: durationSeconds,
          acquireTime: nowIso, renewTime: nowIso, leaseTransitions: (spec.leaseTransitions ?? 0) + 1 } });
        this.acquired(taken, nowMs);
        return true;
      }
      this.setLeader(false);
      return false;
    } catch (err) {
      logger.warn('Leader election round failed', {
        lease: this.opts.leaseName, error: err instanceof Error ? err.message : String(err) });
      this.isLeader();
      return this.leader;
    }
  }

  private acquired(lease: Lease, nowMs: number): void {
    this.lastRenewMs = nowMs;
    const epoch = lease.spec.leaseTransitions ?? 0;
    const changed = !this.leader || epoch !== this.epoch;
    this.epoch = epoch;
    this.leader = true;
    if (changed) {
      logger.info('Acquired publisher leadership', { lease: this.opts.leaseName, epoch });
      this.emit('elected', epoch);
    }
  }

  private setLeader(value: boolean): void {
    if (this.leader === value) return;
    this.leader = value;
    if (!value) {
      logger.warn('Lost publisher leadership', { lease: this.opts.leaseName });
      this.emit('deposed');
    }
  }
}

export class InClusterLeaseClient implements LeaseClient {
  private readonly host = process.env.KUBERNETES_SERVICE_HOST ?? 'kubernetes.default.svc';
  private readonly port = process.env.KUBERNETES_SERVICE_PORT ?? '443';
  private readonly namespace: string;
  private readonly ca?: Buffer;

  constructor(namespace?: string) {
    this.namespace = namespace ?? process.env.POD_NAMESPACE ?? readOptional(`${SA_DIR}/namespace`)?.trim() ?? 'default';
    const ca = readOptional(`${SA_DIR}/ca.crt`);
    this.ca = ca ? Buffer.from(ca) : undefined;
  }

  get(name: string): Promise<Lease | null> {
    return this.request('GET', `/${encodeURIComponent(name)}`).then((r) => (r.status === 404 ? null : r.body as Lease));
  }

  create(lease: Lease): Promise<Lease> {
    return this.request('POST', '', lease).then((r) => r.body as Lease);
  }

  update(lease: Lease): Promise<Lease> {
    return this.request('PUT', `/${encodeURIComponent(lease.metadata.name)}`, lease).then((r) => r.body as Lease);
  }

  private request(method: string, suffix: string, body?: Lease): Promise<{ status: number; body: unknown }> {
    const token = readOptional(`${SA_DIR}/token`)?.trim();
    const payload = body ? JSON.stringify({ apiVersion: 'coordination.k8s.io/v1', kind: 'Lease', ...body }) : undefined;
    return new Promise((resolve, reject) => {
      const req = https.request({
        host: this.host, port: this.port, method, ca: this.ca, timeout: 5_000,
        path: `/apis/coordination.k8s.io/v1/namespaces/${this.namespace}/leases${suffix}`,
        headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) },
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          if (status === 404 && method === 'GET') return resolve({ status, body: null });
          if (status < 200 || status >= 300) return reject(new Error(`lease ${method} failed: HTTP ${status}`));
          try { resolve({ status, body: JSON.parse(data) }); } catch (err) { reject(err); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('lease request timed out')));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }
}

function readOptional(file: string): string | undefined {
  try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; }
}
