import type { SourceUptimeWindow } from '../infrastructure/types';

export const DEFAULT_UPTIME_WINDOW_SIZE = 100;
export const DEFAULT_UPTIME_WINDOW_MS = 15 * 60_000;

function positiveIntFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export interface UptimeWindowOptions {
  size?: number;
  durationMs?: number;
  now?: () => number;
}

interface Sample {
  at: number;
  ok: boolean;
}

export class UptimeWindow {
  readonly size: number;
  readonly durationMs: number;
  private readonly now: () => number;
  private samples: Sample[] = [];

  constructor(options: UptimeWindowOptions = {}) {
    this.size = options.size ?? positiveIntFromEnv('SOURCE_UPTIME_WINDOW_SIZE', DEFAULT_UPTIME_WINDOW_SIZE);
    this.durationMs = options.durationMs ?? positiveIntFromEnv('SOURCE_UPTIME_WINDOW_MS', DEFAULT_UPTIME_WINDOW_MS);
    this.now = options.now ?? Date.now;
  }

  record(ok: boolean): void {
    this.samples.push({ at: this.now(), ok });
    if (this.samples.length > this.size) this.samples.splice(0, this.samples.length - this.size);
  }

  uptimePercent(): number {
    const live = this.live();
    if (live.length === 0) return 100;
    const failures = live.reduce((n, s) => n + (s.ok ? 0 : 1), 0);
    return Math.round(((live.length - failures) / live.length) * 100);
  }

  describe(): SourceUptimeWindow {
    const live = this.live();
    return {
      size: this.size,
      durationMs: this.durationMs,
      samples: live.length,
      failures: live.reduce((n, s) => n + (s.ok ? 0 : 1), 0),
    };
  }

  private live(): Sample[] {
    const cutoff = this.now() - this.durationMs;
    if (this.samples.length > 0 && this.samples[0].at < cutoff) {
      this.samples = this.samples.filter((s) => s.at >= cutoff);
    }
    return this.samples;
  }
}
