export class PollAbortedError extends Error {
  readonly name: string = 'PollAbortedError';
  readonly reason: 'deadline' | 'shutdown';

  constructor(message: string, reason: 'deadline' | 'shutdown') {
    super(message);
    this.reason = reason;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class PollDeadlineError extends PollAbortedError {
  readonly name: string = 'PollDeadlineError';

  constructor(deadlineMs: number) {
    super(`Poll cycle exceeded deadline of ${deadlineMs}ms`, 'deadline');
  }
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted && (err === signal.reason || err instanceof PollAbortedError)) return true;
  if (err instanceof PollAbortedError) return true;
  const e = err as { name?: string; code?: string } | null;
  return e?.name === 'AbortError' || e?.name === 'CanceledError' || e?.code === 'ERR_CANCELED';
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new PollAbortedError('Operation aborted', 'deadline');
}

/**
 * Settles with `promise`, or rejects with the signal's reason as soon as the
 * signal aborts. The underlying operation is not cancelled by this wrapper, so
 * callers must also pass the signal to it; this guarantees the caller stops
 * waiting even when the operation ignores the signal.
 */
export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return abortable(
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => clearTimeout(timer), { once: true });
    }),
    signal,
  );
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}
