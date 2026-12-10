import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { backoff, RetriesExhaustedError, withRetries, type RetryPolicy } from "../src/providers/retry.ts";
import { ProviderError, type RetryInfo } from "../src/providers/types.ts";

const policy: RetryPolicy = { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 60_000, maxTotalWaitMs: 300_000 };

/** A fake clock: sleeps return at once and are recorded. */
function clock() {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms), random: () => 0.5 };
}

describe("retries", () => {
  it("backs off exponentially with jitter, capped per wait", () => {
    const e = new ProviderError("server", "503");
    const r = () => 1;
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((n) => backoff(policy, n, e, r)),
      [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000],
    );
    const low = () => 0;
    assert.equal(backoff(policy, 3, e, low), 2000, "half fixed, half random");
  });

  it("honors Retry-After, but caps it", () => {
    const r = () => 0;
    assert.equal(backoff(policy, 1, new ProviderError("rate_limit", "429", { retryAfterMs: 5000 }), r), 5000);
    assert.equal(backoff(policy, 1, new ProviderError("rate_limit", "429", { retryAfterMs: 3_600_000 }), r), 60_000);
  });

  it("retries what can be retried until it works", async () => {
    const c = clock();
    const seen: RetryInfo[] = [];
    let n = 0;
    const out = await withRetries(
      async () => {
        n++;
        if (n === 1) throw new ProviderError("rate_limit", "HTTP 429", { status: 429, retryAfterMs: 2000 });
        if (n === 2) throw new ProviderError("network", "ECONNRESET");
        return "ok";
      },
      policy,
      { sleep: c.sleep, random: c.random, onRetry: (i) => seen.push(i) },
    );
    assert.equal(out, "ok");
    assert.equal(n, 3);
    assert.deepEqual(
      seen.map((s) => [s.attempt, s.kind, s.status]),
      [
        [1, "rate_limit", 429],
        [2, "network", undefined],
      ],
    );
    assert.equal(c.waits[0]! >= 2000 && c.waits[0]! < 2250, true);
  });

  it("never retries what can't be fixed by waiting", async () => {
    let n = 0;
    await assert.rejects(
      withRetries(async () => {
        n++;
        throw new ProviderError("auth", "HTTP 401", { status: 401 });
      }, policy),
      /HTTP 401/,
    );
    assert.equal(n, 1);
    await assert.rejects(
      withRetries(async () => Promise.reject(new TypeError("a bug")), policy),
      TypeError,
    );
  });

  it("gives up after the last attempt, saying why", async () => {
    const c = clock();
    await assert.rejects(
      withRetries(async () => Promise.reject(new ProviderError("server", "HTTP 503")), policy, { sleep: c.sleep, random: c.random }),
      (e: unknown) => e instanceof RetriesExhaustedError && /Gave up after 5 attempts/.test(e.message) && /HTTP 503/.test(e.message),
    );
    assert.equal(c.waits.length, 4);
  });

  it("gives up when waiting would pass the total budget, rather than stall", async () => {
    const c = clock();
    const tight: RetryPolicy = { ...policy, maxTotalWaitMs: 90_000 };
    await assert.rejects(
      withRetries(async () => Promise.reject(new ProviderError("rate_limit", "HTTP 429", { retryAfterMs: 3_600_000 })), tight, {
        sleep: c.sleep,
        random: () => 0,
      }),
      (e: unknown) => e instanceof RetriesExhaustedError && /retry budget of 1 min 30 s/.test(e.message) && /asked to wait 60 min/.test(e.message),
    );
    assert.deepEqual(c.waits, [60_000]);
  });

  it("doesn't wait past the run's deadline", async () => {
    const c = clock();
    await assert.rejects(
      withRetries(async () => Promise.reject(new ProviderError("server", "HTTP 500")), policy, {
        sleep: c.sleep,
        random: c.random,
        deadline: Date.now() + 100,
      }),
      /the run's time is up/,
    );
    assert.equal(c.waits.length, 0);
  });

  it("stops waiting when cancelled", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const run = withRetries(
      async () => Promise.reject(new ProviderError("server", "HTTP 500")),
      { ...policy, baseDelayMs: 30_000 },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(run, (e: unknown) => e instanceof ProviderError && e.kind === "cancelled");
    assert.ok(Date.now() - started < 2000);
  });
});
