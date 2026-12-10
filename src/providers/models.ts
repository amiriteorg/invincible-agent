/**
 * What is known of a model by its id: its context window, a sensible max_tokens, and its price. Matching is by
 * substring of the lower-cased id, so provider prefixes ("deepseek/deepseek-chat", "anthropic/claude-…") match too.
 * An unknown model gets a 128K window (compaction then starts early rather than late) and no price (its cost is
 * reported as unknown, never guessed). INVINCIBLE_AGENT_PRICE overrides the price; --context-window the window.
 */

export interface Price {
  /** USD per million input tokens not read from a cache. */
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Prices are this many times higher in peak hours (DeepSeek: weekdays 01:00-04:00 and 06:00-10:00 UTC). */
  peak?: { multiplier: number; hoursUtc: readonly (readonly [number, number])[]; weekdaysOnly: boolean };
  /**
   * A second rate card for a longer prompt, billed for the whole request (Claude Haiku 5.5: above 100K tokens). The
   * prompt is everything sent in: input, cache reads and cache writes.
   */
  longPrompt?: { above: number; price: Price };
}

/** DeepSeek's peak hours, when its prices double (its pricing page, read 2026-12-06; holidays not counted). */
const DEEPSEEK_PEAK = {
  multiplier: 2,
  hoursUtc: [
    [1, 4],
    [6, 10],
  ] as const,
  weekdaysOnly: true,
};

export function inPeak(price: Price, at: Date): boolean {
  const peak = price.peak;
  if (!peak) return false;
  const day = at.getUTCDay();
  if (peak.weekdaysOnly && (day === 0 || day === 6)) return false;
  const hour = at.getUTCHours() + at.getUTCMinutes() / 60;
  return peak.hoursUtc.some(([from, to]) => hour >= from && hour < to);
}

export interface ModelInfo {
  contextWindow: number;
  /** A max_tokens the endpoint should accept (lowered at run time if it doesn't). */
  maxOutputTokens: number;
  price: Price | null;
  /** Where the price came from. */
  priceSource: "table" | "env" | "none";
}

interface Row {
  match: RegExp;
  contextWindow: number;
  maxOutputTokens: number;
  price?: Price;
}

// Anthropic first-party prices (claude-api reference, cached 2026-11-03); cache writes are 1.25 times input.
const claude = (input: number, output: number, cacheRead: number): Price => ({ input, output, cacheRead, cacheWrite: input * 1.25 });

const TABLE: Row[] = [
  { match: /claude-fable-5-2|claude-mythos-5-2/, contextWindow: 1_000_000, maxOutputTokens: 64_000, price: claude(8, 40, 0.2) },
  {
    match: /claude-fable-5-1|claude-mythos-5-1|claude-fable-5\b|claude-mythos-5\b/,
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    price: claude(10, 50, 0.25),
  },
  { match: /claude-opus-5-5/, contextWindow: 1_000_000, maxOutputTokens: 64_000, price: claude(4, 20, 0.2) },
  { match: /claude-opus-5\b|claude-opus-4-[678]/, contextWindow: 1_000_000, maxOutputTokens: 64_000, price: claude(5, 25, 0.5) },
  { match: /claude-sonnet-5-5/, contextWindow: 1_000_000, maxOutputTokens: 64_000, price: claude(2, 10, 0.1) },
  { match: /claude-sonnet-5\b/, contextWindow: 1_000_000, maxOutputTokens: 64_000, price: claude(2, 10, 0.2) },
  { match: /claude-sonnet-4-6/, contextWindow: 1_000_000, maxOutputTokens: 64_000, price: claude(3, 15, 0.3) },
  // Two rate cards, by prompt length (its migration notes): $0.10 / $0.50 up to 100K tokens, $0.50 / $2.50 above;
  // cache reads 0.1x and writes 1.25x the card's input.
  {
    match: /claude-haiku-5-5/,
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    price: { ...claude(0.1, 0.5, 0.01), longPrompt: { above: 100_000, price: claude(0.5, 2.5, 0.05) } },
  },
  { match: /claude-haiku-4-5/, contextWindow: 200_000, maxOutputTokens: 64_000, price: claude(1, 5, 0.1) },
  { match: /claude/, contextWindow: 200_000, maxOutputTokens: 32_000 },
  // DeepSeek (its pricing page, read 2026-12-06): off-peak prices, doubled in peak hours; 1M context, 384K output.
  {
    match: /deepseek-(?:v4-)?flash/,
    contextWindow: 1_000_000,
    maxOutputTokens: 32_000,
    price: { input: 0.15, output: 0.6, cacheRead: 0.003, peak: DEEPSEEK_PEAK },
  },
  { match: /deepseek-v4-pro/, contextWindow: 1_000_000, maxOutputTokens: 32_000, price: { input: 0.66, output: 1.98, cacheRead: 0.022, peak: DEEPSEEK_PEAK } },
  // Older DeepSeek names (V3.x): 128K context; deepseek-chat wrote at most 8K. Their prices are no longer listed.
  { match: /deepseek-chat/, contextWindow: 128_000, maxOutputTokens: 8_192 },
  { match: /deepseek-reasoner/, contextWindow: 128_000, maxOutputTokens: 64_000 },
  { match: /deepseek/, contextWindow: 128_000, maxOutputTokens: 32_000 },
  // Gemini 4 Neon (Google's Gemini API pricing and models pages, read 2026-12-08): the standard paid tier, thinking billed
  // as output, implicit caching only; a 1M context, 64K out ("64K / 1M" with long decode). Not on the free tier.
  { match: /gemini-4-neon/, contextWindow: 1_000_000, maxOutputTokens: 64_000, price: { input: 3, output: 15, cacheRead: 0.15 } },
  { match: /kimi-k2|moonshot.*k2/, contextWindow: 256_000, maxOutputTokens: 32_000, price: { input: 0.6, output: 2.5, cacheRead: 0.15 } },
  { match: /kimi|moonshot/, contextWindow: 128_000, maxOutputTokens: 32_000 },
  { match: /qwen3?-coder/, contextWindow: 256_000, maxOutputTokens: 32_000 },
  { match: /qwen/, contextWindow: 128_000, maxOutputTokens: 32_000 },
  { match: /glm-4\.[5-9]-?air|glm-4\.5\b/, contextWindow: 128_000, maxOutputTokens: 32_000 },
  { match: /glm-4\.6/, contextWindow: 200_000, maxOutputTokens: 32_000, price: { input: 0.6, output: 2.2, cacheRead: 0.11 } },
  { match: /glm/, contextWindow: 200_000, maxOutputTokens: 32_000 },
  { match: /gpt-oss/, contextWindow: 128_000, maxOutputTokens: 32_000 },
];

/** INVINCIBLE_AGENT_PRICE="input,output[,cache_read[,cache_write]]" in USD per million tokens. */
export function priceFromEnv(value: string | undefined): Price | null {
  if (!value?.trim()) return null;
  const parts = value.split(",").map((p) => Number(p.trim()));
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  const [input, output, cacheRead, cacheWrite] = parts as [number, number, number?, number?];
  return { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}) };
}

export function modelInfo(model: string, env: NodeJS.ProcessEnv = process.env): ModelInfo {
  const id = model.toLowerCase();
  const row = TABLE.find((r) => r.match.test(id));
  const envPrice = priceFromEnv(env.INVINCIBLE_AGENT_PRICE);
  const price = envPrice ?? row?.price ?? null;
  return {
    contextWindow: row?.contextWindow ?? 128_000,
    maxOutputTokens: row?.maxOutputTokens ?? 32_000,
    price,
    priceSource: envPrice ? "env" : row?.price ? "table" : "none",
  };
}

/** What a call cost, in USD, or null when the price isn't known. `at`: when it was made (some prices change by the hour). */
export function costOf(
  usage: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number },
  price: Price | null,
  at: Date = new Date(),
): number | null {
  if (!price) return null;
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const card = price.longPrompt && prompt > price.longPrompt.above ? price.longPrompt.price : price;
  const perToken = (inPeak(price, at) ? price.peak!.multiplier : 1) / 1_000_000;
  return (
    usage.inputTokens * card.input * perToken +
    usage.cacheReadTokens * (card.cacheRead ?? card.input) * perToken +
    usage.cacheWriteTokens * (card.cacheWrite ?? card.input) * perToken +
    usage.outputTokens * card.output * perToken
  );
}
