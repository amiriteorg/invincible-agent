/**
 * Retries for model calls: 429, 5xx, dropped and stalled connections back off exponentially with jitter. A
 * Retry-After is honored but capped (some providers ask for an hour; OpenCode and Codex have been seen to wait that
 * out), and the total time spent waiting is capped too; past either, the call fails with a clear error instead of
 * stalling the run.
 */
import { formatDuration } from "../util/text.ts";
import { ProviderError, type RetryInfo } from "./types.ts";

export interface RetryPolicy {
  /** Attempts in all, the first included. */
  maxAttempts: number;
  /** The first backoff; each next one doubles. */
  baseDelayMs: number;
  /** The longest single wait, whatever Retry-After says. */
  maxDelayMs: number;
  /** The most time spent waiting across all retries of one call. */
  maxTotalWaitMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 10, baseDelayMs: 2000, maxDelayMs: 60_000, maxTotalWaitMs: 600_000 };

/** While smart routing has another route to go to: one more try, soon, then that one. */
export const briefRetry = (policy: RetryPolicy): RetryPolicy => ({
  maxAttempts: Math.min(policy.maxAttempts, 2),
  baseDelayMs: Math.min(policy.baseDelayMs, 1000),
  maxDelayMs: Math.min(policy.maxDelayMs, 3000),
  maxTotalWaitMs: Math.min(policy.maxTotalWaitMs, 5000),
});

export class RetriesExhaustedError extends ProviderError {
  readonly last: ProviderError;

  constructor(message: string, last: ProviderError) {
    super(last.kind, message, { ...(last.status !== undefined ? { status: last.status } : {}), retryable: false });
    this.name = "RetriesExhaustedError";
    this.last = last;
  }
}

export interface RetryHooks {
  signal?: AbortSignal;
  /** When the run must end (epoch ms): no wait runs past it. */
  deadline?: number;
  onRetry?(info: RetryInfo): void;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  random?(): number;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProviderError("cancelled", "Cancelled.", { retryable: false }));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ProviderError("cancelled", "Cancelled.", { retryable: false }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** How long to wait before attempt `attempt + 1`: Retry-After (capped) if given, else exponential with jitter. */
export function backoff(policy: RetryPolicy, attempt: number, error: ProviderError, random: () => number): number {
  if (error.retryAfterMs !== undefined) return Math.min(policy.maxDelayMs, Math.max(0, error.retryAfterMs)) + Math.floor(random() * 250);
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  // "Equal jitter": half fixed, half random, so waits spread out but never collapse to nothing.
  return Math.round(exponential / 2 + (random() * exponential) / 2);
}

export async function withRetries<T>(call: (attempt: number) => Promise<T>, policy: RetryPolicy, hooks: RetryHooks = {}): Promise<T> {
  const wait = hooks.sleep ?? sleep;
  const random = hooks.random ?? Math.random;
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await call(attempt);
    } catch (error) {
      if (!(error instanceof ProviderError) || !error.retryable) throw error;
      if (hooks.signal?.aborted) throw new ProviderError("cancelled", "Cancelled.", { retryable: false });
      const asked =
        error.retryAfterMs !== undefined
          ? ` (the server asked to wait ${formatDuration(error.retryAfterMs)}${error.retryAfterMs > policy.maxDelayMs ? `, capped at ${formatDuration(policy.maxDelayMs)}` : ""})`
          : "";
      if (attempt >= policy.maxAttempts) {
        throw new RetriesExhaustedError(
          `Gave up after ${attempt} attempts over ${formatDuration(waited)} of waiting. Last error: ${error.message}${asked}`,
          error,
        );
      }
      const delay = backoff(policy, attempt, error, random);
      if (waited + delay > policy.maxTotalWaitMs) {
        throw new RetriesExhaustedError(
          `Gave up after ${attempt} attempts: waiting ${formatDuration(delay)} more would pass the retry budget of ${formatDuration(policy.maxTotalWaitMs)}. Last error: ${error.message}${asked}`,
          error,
        );
      }
      if (hooks.deadline !== undefined && Date.now() + delay > hooks.deadline) {
        throw new RetriesExhaustedError(
          `Gave up after ${attempt} attempts: the run's time is up before the next retry. Last error: ${error.message}${asked}`,
          error,
        );
      }
      hooks.onRetry?.({ attempt, waitMs: delay, reason: error.message, kind: error.kind, ...(error.status !== undefined ? { status: error.status } : {}) });
      await wait(delay, hooks.signal);
      waited += delay;
    }
  }
}
