import { PollAbortedError, PollDeadlineError } from './abort';

export interface PollLoopOptions<T> {
  intervalMs: number;
  deadlineMs: number;
  run: (signal: AbortSignal) => Promise<T>;
  onResult?: (result: T) => void;
  onError?: (err: unknown, aborted: boolean) => void;
  onOverrun?: (consecutiveOverruns: number) => void;
  onCycleComplete?: (elapsedMs: number, overran: boolean) => void;
  minDelayMs?: number;
  abortGraceMs?: number;
}

/**
 * Issue #575 — self-scheduling, single-flight poll loop.
 *
 * A cycle owns an AbortController that is aborted when the deadline passes.
 * The cycle is only considered finished once `run` has actually settled, so a
 * poll that overran its deadline can never run alongside the next one, and
 * anything `run` does after the abort must be fenced by checking the signal.
 */
export class PollLoop<T> {
  private readonly options: Required<Pick<PollLoopOptions<T>, 'minDelayMs' | 'abortGraceMs'>> & PollLoopOptions<T>;
  private inFlight: Promise<void> | null = null;
  private controller: AbortController | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private consecutiveOverruns = 0;

  constructor(options: PollLoopOptions<T>) {
    this.options = { minDelayMs: 1000, abortGraceMs: 1000, ...options };
  }

  get isPolling(): boolean {
    return this.inFlight !== null;
  }

  get overruns(): number {
    return this.consecutiveOverruns;
  }

  start(initialDelayMs = this.options.intervalMs): void {
    this.stopped = false;
    this.schedule(initialDelayMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  abortInFlight(reason: PollAbortedError = new PollAbortedError('Poll cycle aborted for shutdown', 'shutdown')): void {
    if (this.controller && !this.controller.signal.aborted) this.controller.abort(reason);
  }

  /**
   * Waits for the in-flight cycle's poll to settle, not just for its deadline.
   * If it has not settled within `timeoutMs`, it is aborted so whatever it does
   * next is fenced, and given `abortGraceMs` to unwind.
   */
  async waitForIdle(timeoutMs: number): Promise<boolean> {
    const current = this.inFlight;
    if (!current) return true;
    let timer: NodeJS.Timeout | undefined;
    const drained = await Promise.race([
      current.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (drained) return true;

    this.abortInFlight();
    let graceTimer: NodeJS.Timeout | undefined;
    await Promise.race([
      current,
      new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, this.options.abortGraceMs);
      }),
    ]);
    clearTimeout(graceTimer);
    return false;
  }

  async runCycle(): Promise<void> {
    if (this.stopped) return;

    if (this.inFlight) {
      this.consecutiveOverruns++;
      this.options.onOverrun?.(this.consecutiveOverruns);
      return;
    }

    const cycleStart = performance.now();
    const cycle = this.execute();
    this.inFlight = cycle;
    try {
      await cycle;
    } finally {
      this.inFlight = null;
      this.controller = null;
      const elapsedMs = performance.now() - cycleStart;
      const overran = elapsedMs > this.options.intervalMs;
      this.consecutiveOverruns = overran ? this.consecutiveOverruns + 1 : 0;
      this.options.onCycleComplete?.(elapsedMs, overran);
      if (!this.stopped) {
        this.schedule(Math.max(this.options.minDelayMs, this.options.intervalMs - elapsedMs));
      }
    }
  }

  private async execute(): Promise<void> {
    const controller = new AbortController();
    this.controller = controller;
    const { signal } = controller;
    const deadline = setTimeout(
      () => controller.abort(new PollDeadlineError(this.options.deadlineMs)),
      this.options.deadlineMs,
    );
    try {
      const result = await this.options.run(signal);
      if (signal.aborted) throw signal.reason;
      this.options.onResult?.(result);
    } catch (err) {
      this.options.onError?.(err, signal.aborted);
    } finally {
      clearTimeout(deadline);
    }
  }

  private schedule(delayMs: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runCycle();
    }, delayMs);
  }
}
