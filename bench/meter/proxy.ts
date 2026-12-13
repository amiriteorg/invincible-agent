/**
 * The metering proxy for paid eval runs on a shared host (Ultra). It holds the providers' keys and gives each run a
 * random token in their place; it forwards only the one request Invincible-agent makes to each kind of provider; and
 * it stops a run at its cap and every run at the day's cap (HTTP 402).
 *
 * Every request reserves its worst case before it is forwarded, in one synchronous step, so requests in parallel
 * can't overshoot a cap; after the reply, the reservation becomes the provider's own count, priced, or stays whole
 * when the reply's counts can't be read. A run closes only after its requests have ended. Under systemd
 * (invmeter.service) its keys come by LoadCredential, its control socket is reachable by root alone, and, hardened, it
 * runs only code, node and a config that are root's. Standard library only, with two of Invincible-agent's own files:
 * its price table and its credential check.
 *
 *   node bench/meter/proxy.ts --config /etc/invmeter/meter.json
 */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { subscriptionCredential } from "../../src/providers/credentials.ts";
import { inPeak, modelInfo, type Price } from "../../src/providers/models.ts";

export interface Upstream {
  /** The provider's base URL: the one allowed path is appended to it. */
  baseUrl: string;
  /** How the key is sent and the usage read: OpenAI-style (Bearer, `usage`) or Anthropic-style (x-api-key). */
  format: "openai" | "anthropic";
  /** The key: a file only its owner can read (mode 600 or 400)... */
  keyFile?: string;
  /** ...or, under systemd, the name of the credential LoadCredential gave (in $CREDENTIALS_DIRECTORY). */
  credential?: string;
  /** The model ids this upstream may be asked for, exactly. */
  models: string[];
  /** Record each reply's usage field names and numbers (never text): to check what a provider counts. */
  recordUsageShape?: boolean;
  /** Count completion_tokens_details.reasoning_tokens as output beside completion_tokens (until checked that a
   * provider already counts thinking there: the cautious way for the caps). */
  reasoningApart?: boolean;
  /** Output tokens a reply's thinking may add beyond max_tokens, reserved on top of it: for a provider whose
   * OpenAI-compatible endpoint doesn't say thinking stays inside max_tokens (Gemini: 65,536 until its usage shapes
   * settle it). */
  thinkingAllowance?: number;
  /** The most input tokens one image costs here: each image a request carries is reserved at that, on top of its
   * bytes (default 4,784, Anthropic's largest, IA's own figure in src/agent/context.ts). */
  imageTokens?: number;
}

export interface MeterConfig {
  /** Where requests come in: "host:port". */
  listen: string[];
  /** The control socket's path: made 0600, for the proxy's own user (and root). */
  control: string;
  /** Where the ledger and the request log go. */
  stateDir: string;
  /** The day's cap in USD (UTC days), over every upstream. */
  dayCapUsd: number;
  upstreams: Record<string, Upstream>;
  /** Prices by model id, over IA's own table (USD per 1M tokens). */
  prices?: Record<string, Price>;
  /** Requests forwarded at once, over every run (default 8). */
  maxInFlight?: number;
  /** Requests one run may have under way at once (default 4), so one run can't take every slot. */
  maxInFlightPerRun?: number;
  /** The largest request body (default 6 MB: one large image's base64 fits, with the rest of a request). */
  maxBodyBytes?: number;
  /** One deadline per request, start to end: its body coming in, the provider's reply, and that reply's delivery to the
   * client (default 15 minutes). Past it the request ends and its slot is free again. */
  upstreamTimeoutMs?: number;
  /** How long closing a run waits for its requests under way, before it ends them (default 30 s). */
  closeWaitMs?: number;
  /** Start only if node, the proxy's code and its config are root's and no one else can write them. */
  hardened?: boolean;
  /** The clock (tests only): the time each request is reserved at, and so the UTC day it counts on. */
  now?: () => Date;
  /** The deadlines' timer (tests only): starts a request's deadline, `ms` from now, and returns what cancels it. The
   * system's timer otherwise; a test passes its own and fires a deadline when it chooses, never by the wall clock. */
  deadlineTimer?: (fire: () => void, ms: number) => { cancel(): void };
}

/** The one request (a POST) IA makes to each kind of provider: nothing else is ever forwarded. */
const ALLOWED: Record<Upstream["format"], string> = { openai: "/chat/completions", anthropic: "/v1/messages" };

/**
 * The top-level fields of IA's own requests (test/golden/requests: each family's normal settings), per kind of
 * provider: no other field goes out, so none can raise a request's price past its worst case (a speed, a service tier,
 * fallbacks, a data region, a server feature). IA sends more only when told to by its flags (temperature, thinking,
 * other efforts), and those are refused here until the golden requests carry them. One does: DeepSeek's thinking switch
 * (INVINCIBLE_AGENT_THINKING), whose "enabled" is Flash's default and whose "disabled" only shortens the reply. DeepSeek's
 * reasoning effort, which a golden request carries too, has a rule of its own: EFFORT.
 */
export const BODY_FIELDS: Record<Upstream["format"], readonly string[]> = {
  openai: ["model", "messages", "stream", "stream_options", "tools", "max_tokens", "thinking"],
  anthropic: ["model", "max_tokens", "stream", "system", "messages", "tools", "output_config"],
};

/**
 * DeepSeek's reasoning effort (INVINCIBLE_AGENT_EFFORT, deepseek-effort-low.json), taken only from IA's own runs, only
 * on DeepSeek's Chat Completions upstream, and only at a level that can't raise the bill above DeepSeek's default (high):
 * none (thinking off), low, or high itself. max (longer reasoning), xhigh and any other value are refused by name.
 */
export const EFFORT = { upstream: "deepseek", levels: ["none", "low", "high"] } as const;

/** Inside those fields that are objects, the keys IA's golden requests use, and no others. */
export const NESTED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  stream_options: ["include_usage"],
  output_config: ["effort"],
  thinking: ["type"],
};

/** The harness a run's requests come from, set by root when it opens the run (POST /runs `client`). */
export type Client = "invincible-agent" | "claude-code" | "opencode";

/**
 * What a harness other than IA may send beyond IA's own requests, for comparison runs priced by the same meter. Each
 * entry was read off the harness's own requests (test/fixtures/meter-clients), and none can raise a request's cost past
 * its worst case: speed, service tiers, server tools and URL content stay refused for every client.
 * - `fields` and `nested`: more top-level fields, and the keys allowed inside them.
 * - `upstreams`: the only upstreams its runs may use: a profile is DeepSeek's alone, never another provider's.
 * - `betas`: anthropic-beta values passed on, each in Anthropic's API reference and none billed apart from the reply's
 *   counts. `dropped`: values the harness sends that the meter keeps from the provider, so they can't change what it
 *   bills. Any other value is refused.
 * - `edits`: the context_management edit types allowed, each with only its listed keys.
 * - `query`: the one query string allowed on the path.
 * - `maxTokens: "unbounded"`: a request without max_tokens gets the provider's default, which IA's table can't vouch
 *   for (DeepSeek's page gives Flash 384K output, the table 32K): it is reserved at the most any request may ask,
 *   MAX_TOKENS_ASKED.
 */
interface ClientProfile {
  format: Upstream["format"];
  upstreams: readonly string[];
  dropped?: readonly string[];
  edits?: Readonly<Record<string, readonly string[]>>;
  fields?: readonly string[];
  nested?: Readonly<Record<string, readonly string[]>>;
  betas?: readonly string[];
  query?: string;
  maxTokens?: "unbounded";
}

export const CLIENTS: Record<Exclude<Client, "invincible-agent">, ClientProfile> = {
  // Claude Code 2.1.x over an Anthropic-style endpoint (DeepSeek's), as its print mode sends it.
  "claude-code": {
    format: "anthropic",
    upstreams: ["deepseek-anthropic"],
    fields: ["metadata", "thinking", "context_management"],
    nested: {
      metadata: ["user_id"],
      thinking: ["type", "display", "budget_tokens"],
      context_management: ["edits"],
    },
    betas: [
      "interleaved-thinking-2025-05-14",
      "context-management-2025-06-27",
      "mid-conversation-tool-changes-2026-07-01",
      "advanced-tool-use-2025-11-20",
      "effort-2025-11-24",
    ],
    // Not in the API reference: what they switch on can't be shown to cost nothing, so they never reach the provider.
    dropped: ["claude-code-20250219", "thinking-token-count-2026-05-13"],
    // Clearing old thinking blocks only shortens the prompt; compaction (billed apart from the counts) is refused.
    edits: { clear_thinking_20251015: ["type", "keep"] },
    query: "?beta=true",
  },
  // OpenCode 2.4.x with its DeepSeek provider: its title request gives no max_tokens.
  opencode: { format: "openai", upstreams: ["deepseek"], maxTokens: "unbounded" },
};

/** The client's profile for this upstream, or none for IA; undefined when the client's runs may not use it. */
const profileOf = (client: Client, upstream: string): ClientProfile | null | undefined => {
  if (client === "invincible-agent") return null;
  const profile = CLIENTS[client];
  return profile.upstreams.includes(upstream) ? profile : undefined;
};

/** The first problem of a client's context_management edits, as a dotted field name, else null. */
function strayEdit(profile: ClientProfile | null, parsed: Record<string, unknown>): string | null {
  const cm = parsed.context_management as Record<string, unknown> | undefined;
  if (cm === undefined) return null;
  if (!Array.isArray(cm.edits)) return "context_management.edits";
  for (const edit of cm.edits) {
    const e = edit as Record<string, unknown> | null;
    const keys = e && typeof e === "object" && typeof e.type === "string" ? profile?.edits?.[e.type] : undefined;
    if (!keys) return "context_management.edits.type";
    const stray = Object.keys(e as object).find((k) => !keys.includes(k));
    if (stray !== undefined) return `context_management.edits.${stray}`;
  }
  return null;
}

/**
 * The first field (dotted when nested) a request carries that IA's own requests, or its client's, don't, else null. `more`:
 * fields taken by a rule of their own on this request (EFFORT).
 */
function strayField(
  format: Upstream["format"],
  parsed: Record<string, unknown>,
  profile: ClientProfile | null = null,
  more: readonly string[] = [],
): string | null {
  for (const [k, v] of Object.entries(parsed)) {
    if (!BODY_FIELDS[format].includes(k) && !profile?.fields?.includes(k) && !more.includes(k)) return k;
    const inner = profile?.nested?.[k] ?? NESTED_FIELDS[k];
    if (!inner) continue;
    if (!v || typeof v !== "object" || Array.isArray(v)) return k;
    const stray = Object.keys(v).find((n) => !inner.includes(n));
    if (stray !== undefined) return `${k}.${stray}`;
  }
  return null;
}

/** The most output tokens a request may ask for. */
const MAX_TOKENS_ASKED = 1_000_000;

/** The output a request may cost: the larger of max_tokens and max_completion_tokens; null unless each given is a count. */
export function maxTokensOf(o: Record<string, unknown>): number | null {
  const given = [o.max_tokens, o.max_completion_tokens].filter((v) => v !== undefined);
  if (!given.length || !given.every((v) => isCount(v) && v > 0 && v <= MAX_TOKENS_ASKED)) return null;
  return Math.max(...(given as number[]));
}

/** An anthropic-beta header's values, comma-separated and trimmed, or null when there is none. */
function betasOf(header: string | string[] | undefined): string[] | null {
  if (header === undefined) return null;
  return [header]
    .flat()
    .flatMap((h) => h.split(","))
    .map((b) => b.trim())
    .filter((b) => b !== "");
}

/** The content IA sends: these block types (Anthropic) and part types (OpenAI-style), each inline. */
const ANTHROPIC_BLOCKS = new Set(["text", "image", "tool_use", "tool_result", "thinking", "redacted_thinking"]);
const OPENAI_PARTS = new Set(["text", "image_url"]);

/**
 * A request's content: its first problem (a kind IA doesn't send, or content the provider would fetch itself, from a URL
 * or a file), and how many images it carries.
 */
function inspectContent(format: Upstream["format"], parsed: Record<string, unknown>): { problem: "urlContent" | "contentType" | null; images: number } {
  let images = 0;
  const blocks = (content: unknown): "urlContent" | "contentType" | null => {
    if (content === undefined || content === null || typeof content === "string") return null;
    if (!Array.isArray(content)) return "contentType";
    for (const b of content) {
      if (!b || typeof b !== "object") return "contentType";
      const o = b as Record<string, unknown>;
      if (format === "anthropic") {
        if (typeof o.type !== "string" || !ANTHROPIC_BLOCKS.has(o.type)) return "contentType";
        if (o.source !== undefined || o.type === "image") {
          const source = o.source as Record<string, unknown> | null | undefined;
          if (!source || typeof source !== "object" || source.type !== "base64") return "urlContent";
        }
        if (o.type === "image") images++;
        if (o.type === "tool_result") {
          const inner = blocks(o.content);
          if (inner) return inner;
        }
      } else {
        if (typeof o.type !== "string" || !OPENAI_PARTS.has(o.type)) return "contentType";
        if (o.type === "image_url") {
          const image = o.image_url as unknown;
          const url = typeof image === "string" ? image : (image as Record<string, unknown> | null)?.url;
          if (typeof url !== "string" || !url.startsWith("data:")) return "urlContent";
          images++;
        }
      }
    }
    return null;
  };
  if (!Array.isArray(parsed.messages)) return { problem: "contentType", images };
  for (const m of parsed.messages) {
    if (!m || typeof m !== "object") return { problem: "contentType", images };
    const problem = blocks((m as Record<string, unknown>).content);
    if (problem) return { problem, images };
  }
  return { problem: format === "anthropic" ? blocks(parsed.system) : null, images };
}
/** Tokens a provider may add to a prompt beyond its body (tool and system preambles), at most. */
const OVERHEAD_TOKENS = 4096;
/** How much of a provider's error reply goes back: its start, which IA reads (a context that's too long, a rate limit). */
const ERROR_BODY_BYTES = 16 * 1024;
/** An image's tokens at most, unless an upstream says otherwise: Anthropic's high-resolution tier (2576 px a side). */
const IMAGE_TOKENS = 4784;
/** The largest request body, unless the config says otherwise. */
const MAX_BODY_BYTES = 6 * 1024 * 1024;
const KEY_SHAPE = /^[\x21-\x7e]{16,512}$/;

const utcDay = (at = new Date()): string => at.toISOString().slice(0, 10);
const utcMonth = (at = new Date()): string => at.toISOString().slice(0, 7);
/** A string as logged: at most 128 characters. */
const capped = (s: string): string => (s.length > 128 ? `${s.slice(0, 125)}...` : s);

/** A key from where it is kept, refused unless it is one line of printable characters and an API key. */
export function loadKey(where: string, raw: string): string {
  const key = raw.replace(/\r?\n$/, "");
  if (!KEY_SHAPE.test(key)) throw new Error(`${where} must hold one key: printable characters on one line, 16 to 512 of them`);
  const signIn = subscriptionCredential(key);
  if (signIn) throw new Error(`${where} ${signIn}`);
  return key;
}

function readKey(u: Upstream, name: string): string {
  let path: string;
  if (u.credential) {
    const dir = process.env.CREDENTIALS_DIRECTORY;
    if (!dir) throw new Error(`upstream ${name}: its credential needs $CREDENTIALS_DIRECTORY (systemd's LoadCredential)`);
    path = join(dir, u.credential);
  } else if (u.keyFile) {
    path = u.keyFile;
  } else {
    throw new Error(`upstream ${name} has neither a keyFile nor a credential`);
  }
  const mode = statSync(path).mode & 0o777;
  // systemd may hand a credential over with an ACL for the service's user, which reads as group bits (0440). That is
  // systemd's doing, in a folder only the service sees, so group bits pass there; others' bits never do.
  if (mode & (u.credential ? 0o007 : 0o077)) {
    throw new Error(
      `upstream ${name}'s key file can be read by others (mode ${mode.toString(8)}): it must be ${u.credential ? "readable by no one but the service" : "600 or 400"}`,
    );
  }
  return loadKey(`upstream ${name}'s key file`, readFileSync(path, "utf8"));
}

/** Refuses a path (and every folder above it) that isn't root's or that anyone else could write. */
function rootOnly(path: string, what: string): void {
  for (let p = resolve(path); ; p = dirname(p)) {
    const s = statSync(p);
    if (s.uid !== 0 || (s.mode & 0o022) !== 0) throw new Error(`${what} must be root's and writable by no one else: ${p} isn't`);
    if (p === dirname(p)) return;
  }
}

/**
 * A request's worst-case cost: each byte of its body a prompt token (a token is at least a byte), plus each image at its
 * most (imageTokens: a small image's base64 can be far fewer bytes than its tokens), at the dearest input rate (an
 * hour's cache write, for Anthropic), plus its max_tokens of output, at the hour's price.
 */
export function worstCaseUsd(price: Price, format: Upstream["format"], bodyBytes: number, maxTokens: number, at: Date, imageTokens = 0): number {
  const prompt = bodyBytes + imageTokens + OVERHEAD_TOKENS;
  const card = price.longPrompt && prompt > price.longPrompt.above ? price.longPrompt.price : price;
  const inputRate = Math.max(card.input, card.cacheWrite ?? 0, format === "anthropic" ? 2 * card.input : 0);
  const multiplier = inPeak(price, at) ? price.peak!.multiplier : 1;
  return ((prompt * inputRate + maxTokens * card.output) * multiplier) / 1e6;
}

export interface Usage {
  input: number;
  cacheRead: number;
  /** Cache writes that live five minutes (Anthropic: 1.25x input) and an hour (2x input). */
  write5m: number;
  write1h: number;
  output: number;
}

export function usageCostUsd(u: Usage, price: Price, at: Date): number {
  const prompt = u.input + u.cacheRead + u.write5m + u.write1h;
  const card = price.longPrompt && prompt > price.longPrompt.above ? price.longPrompt.price : price;
  const multiplier = inPeak(price, at) ? price.peak!.multiplier : 1;
  const cost =
    u.input * card.input +
    u.cacheRead * (card.cacheRead ?? card.input) +
    u.write5m * (card.cacheWrite ?? card.input) +
    u.write1h * 2 * card.input +
    u.output * card.output;
  return (cost * multiplier) / 1e6;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1e10;

/** The numbers in an object, by their dotted paths (names and numbers only: never text). */
function numbersIn(o: unknown, prefix = "", out: Record<string, number> = {}): Record<string, number> {
  if (o && typeof o === "object" && !Array.isArray(o)) {
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      const key = capped(prefix ? `${prefix}.${k}` : k);
      if (typeof v === "number") out[key] = v;
      else numbersIn(v, key, out);
    }
  }
  return out;
}

/** Reads the provider's own token counts out of a reply, streamed or not; an unreadable count makes the whole unreadable. */
export class UsageMeter {
  private readonly format: Upstream["format"];
  private readonly reasoningApart: boolean;
  /** The request asked for hour-long cache writes: unsplit writes are priced so. */
  private readonly hourWrites: boolean;
  private buffer = "";
  private whole = "";
  private readonly decoder = new TextDecoder();
  private usage: Usage | null = null;
  private bad = false;
  /** An Anthropic-style reply's output count came after its message_start: without it, its counts are partial. */
  private finalOutput = false;
  /** The last usage object as sent, for the shape record. */
  raw: unknown = null;
  /** A speed or service tier the reply reports other than the standard one (fast mode costs twice as much). */
  nonStandard: string | null = null;
  /** The stream's own end marker went by (OpenAI's [DONE], Anthropic's message_stop): its counts are whole. */
  ended = false;

  constructor(format: Upstream["format"], reasoningApart: boolean, hourWrites: boolean) {
    this.format = format;
    this.reasoningApart = reasoningApart;
    this.hourWrites = hourWrites;
  }

  feed(chunk: Uint8Array): void {
    const text = this.decoder.decode(chunk, { stream: true });
    if (this.whole.length < 4 * 1024 * 1024) this.whole += text;
    this.buffer += text;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line.startsWith("data:")) this.read(line.slice(5).trim());
    }
    if (this.buffer.length > 1024 * 1024) this.buffer = this.buffer.slice(-64 * 1024);
  }

  private read(data: string): void {
    if (data === "[DONE]") this.ended = true;
    if (!data.startsWith("{")) return;
    try {
      this.take(JSON.parse(data) as Record<string, unknown>);
    } catch {
      // not JSON: no counts in it
    }
  }

  /** Notes a speed or tier the reply reports, unless it is one of the standard ones. */
  private standard(v: unknown, ok: readonly string[]): void {
    if (v !== undefined && v !== null && !ok.includes(String(v))) this.nonStandard ??= capped(String(v));
  }

  private take(o: Record<string, unknown>): void {
    if (o.type === "message_stop") this.ended = true;
    if (this.format === "anthropic") {
      const u = (o.type === "message_start" ? (o.message as Record<string, unknown> | undefined)?.usage : o.usage) as Record<string, unknown> | undefined;
      if (!u || typeof u !== "object") return;
      this.raw = u;
      if (o.type !== "message_start" && u.output_tokens !== undefined) this.finalOutput = true;
      this.standard(u.speed, ["standard"]);
      this.standard(u.service_tier, ["standard"]);
      const prior = this.usage ?? { input: 0, cacheRead: 0, write5m: 0, write1h: 0, output: 0 };
      const count = (v: unknown, fallback: number): number => {
        if (v === undefined) return fallback;
        if (!isCount(v)) {
          this.bad = true;
          return fallback;
        }
        return v;
      };
      const split = u.cache_creation as Record<string, unknown> | undefined;
      let write5m = prior.write5m;
      let write1h = prior.write1h;
      if (split && typeof split === "object") {
        write5m = count(split.ephemeral_5m_input_tokens, 0);
        write1h = count(split.ephemeral_1h_input_tokens, 0);
      } else if (u.cache_creation_input_tokens !== undefined) {
        const all = count(u.cache_creation_input_tokens, 0);
        [write5m, write1h] = this.hourWrites ? [0, all] : [all, 0];
      }
      this.usage = {
        input: count(u.input_tokens, prior.input),
        cacheRead: count(u.cache_read_input_tokens, prior.cacheRead),
        write5m,
        write1h,
        output: count(u.output_tokens, prior.output),
      };
      return;
    }
    // OpenAI-style replies may name their tier on any chunk.
    this.standard(o.service_tier, ["default", "standard"]);
    const u = o.usage as Record<string, unknown> | undefined;
    if (!u || typeof u !== "object") return;
    this.raw = u;
    const details = (u.prompt_tokens_details ?? {}) as Record<string, unknown>;
    const done = (u.completion_tokens_details ?? {}) as Record<string, unknown>;
    const cachedRaw = details.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0;
    const reasoningRaw = this.reasoningApart ? (done.reasoning_tokens ?? 0) : 0;
    if (!isCount(u.prompt_tokens) || !isCount(u.completion_tokens) || !isCount(cachedRaw) || !isCount(reasoningRaw)) {
      this.bad = true;
      return;
    }
    const cached = Math.min(u.prompt_tokens, cachedRaw);
    this.usage = { input: u.prompt_tokens - cached, cacheRead: cached, write5m: 0, write1h: 0, output: u.completion_tokens + reasoningRaw };
  }

  /** The counts, or null when the reply carried none or one that can't be read. */
  result(): Usage | null {
    if (!this.usage && !this.bad && this.whole.trimStart().startsWith("{")) {
      try {
        this.take(JSON.parse(this.whole) as Record<string, unknown>);
      } catch {
        // not one JSON body
      }
    }
    // A stream that ended before its final counts is charged its whole reservation, never its first counts.
    if (this.format === "anthropic" && this.usage && !this.finalOutput) return null;
    return this.bad ? null : this.usage;
  }
}

interface Run {
  run: string;
  token: string;
  capUsd: number;
  spentUsd: number;
  /** The worst cases of its requests under way. */
  reservedUsd: number;
  inFlight: number;
  requests: number;
  upstreams: string[] | null;
  open: boolean;
  drained: (() => void) | null;
  /** Ends each of its requests under way: what closing the run uses once its wait is over. */
  active: Set<() => void>;
  /** A reply came at a speed or tier other than the standard one: the run takes no more requests. */
  stopped: boolean;
  /** Its requests refused for a cap (402): its own cap's (its day cap's included), and the day's. */
  refused: { runCap: number; dayCap: number; busy: number; runBusy: number };
  /** Its own cap for each UTC day (POST /runs dayCapUsd), or null: then only its cap and the instance's day cap hold it. */
  dayCapUsd: number | null;
  /** The harness its requests come from (POST /runs client): what they may send beyond IA's own (CLIENTS). */
  client: Client;
  /** The UTC day it is counted on, and its spend and its requests' worst cases that day. A request counts on the day
   * it was reserved, when it settles too. */
  day: string;
  daySpentUsd: number;
  dayReservedUsd: number;
}

/** What a request that has reserved its worst case settles against. */
interface Held {
  /** Its ledger lines' id: the reservation's, and then its spend's. */
  id: string;
  worst: number;
  at: Date;
  /** The UTC day it was reserved on: its run's day it counts on. */
  day: string;
  price: Price;
  model: string;
}

interface Outcome {
  usage: Usage | null;
  status: number;
  meter: UsageMeter | null;
  /** The speed or tier the reply reported, when it wasn't the standard one. */
  nonStandard: string | null;
}

/** The proxy's own errors: fixed text, never an exception's or a provider's. */
const ERRORS = {
  noUpstream: [404, "meter: no such route"],
  notAllowed: [404, "meter: no such route"],
  token: [401, "meter: not an open run's token"],
  upstreamDenied: [403, "meter: this run may not use that upstream"],
  tooLarge: [413, "meter: the request is too large"],
  badBody: [400, "meter: the request isn't JSON"],
  model: [400, "meter: that model isn't one this upstream may use"],
  serverTools: [400, "meter: server-side tools aren't allowed"],
  beta: [400, "meter: beta headers aren't allowed"],
  n: [400, "meter: n above 1 isn't allowed"],
  speed: [400, "meter: speed isn't allowed: only the standard speed is metered"],
  urlContent: [400, "meter: content must be inline (base64), never a URL or a file"],
  contentType: [400, "meter: that kind of content isn't allowed"],
  stopped: [403, "meter: this run is stopped: a reply came at a speed or tier other than the standard one"],
  nonStandard: [502, "meter: the provider replied at a speed or tier other than the standard one; this run is stopped"],
  maxTokens: [400, "meter: the request must give max_tokens, a whole number"],
  noPrice: [400, "meter: that model has no price"],
  busy: [429, "meter: too many requests at once; try again"],
  runBusy: [429, "meter: this run has too many requests at once; try again"],
  dayCap: [402, "meter: the day's cap is reached"],
  runCap: [402, "meter: this run's cap is reached"],
  runDayCap: [402, "meter: this run's spend for today (UTC) is at its day cap; it can go on tomorrow"],
  unreachable: [502, "meter: the provider could not be reached"],
  timeout: [504, "meter: the provider didn't answer in time"],
  slowBody: [408, "meter: the request's body didn't arrive in time"],
  runClosed: [409, "meter: its run was closed while it was under way"],
  internal: [500, "meter: internal error"],
} as const;

function send(res: ServerResponse, status: number, message: string): void {
  if (res.destroyed) return;
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify({ error: { message } });
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}
const fail = (res: ServerResponse, e: keyof typeof ERRORS): void => send(res, ERRORS[e][0], ERRORS[e][1]);

/** A request's body, or null when it is larger than `limit` (read to its end either way). */
async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size <= limit) chunks.push(c as Buffer);
  }
  return size > limit ? null : Buffer.concat(chunks);
}

export class Meter {
  private readonly config: MeterConfig;
  private readonly keys = new Map<string, string>();
  private readonly runs = new Map<string, Run>();
  private spentToday = 0;
  /** The worst cases of every request under way. */
  private reservedToday = 0;
  private inFlight = 0;
  private day = utcDay();
  private readonly monthByUpstream = new Map<string, number>();
  private shapesLeft = 200;
  private servers: Server[] = [];
  private control: Server | null = null;
  readonly ledgerPath: string;
  readonly requestsPath: string;
  readonly shapesPath: string;

  constructor(config: MeterConfig, opts: { configPath?: string } = {}) {
    this.config = config;
    this.day = utcDay(this.now());
    if (config.hardened) {
      rootOnly(process.execPath, "node");
      for (const f of ["proxy.ts", "../../src/providers/models.ts", "../../src/providers/credentials.ts"])
        rootOnly(fileURLToPath(new URL(f, import.meta.url)), "the proxy's code");
      if (!opts.configPath) throw new Error("hardened, the proxy needs the path of its config");
      rootOnly(opts.configPath, "the config");
    }
    for (const [name, u] of Object.entries(config.upstreams)) {
      if (!Array.isArray(u.models) || !u.models.length) throw new Error(`upstream ${name} lists no models`);
      this.keys.set(name, readKey(u, name));
    }
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
    this.ledgerPath = join(config.stateDir, "ledger.jsonl");
    this.requestsPath = join(config.stateDir, "requests.jsonl");
    this.shapesPath = join(config.stateDir, "usage-shapes.jsonl");
    this.loadLedger();
  }

  /**
   * Today's spend and the month's per upstream, from the ledger: a restart keeps them; open runs end with it. A request's
   * reservation with no spend after it (the proxy stopped while it was under way) counts as spent in full.
   */
  private loadLedger(): void {
    if (!existsSync(this.ledgerPath)) return;
    const day = utcDay(this.now());
    const month = utcMonth(this.now());
    type Entry = { kind: string; id?: string; day: string; month: string; usd: number; upstream?: string };
    const count = (e: Entry): void => {
      if (e.day === day) this.spentToday += e.usd;
      if (e.month === month && e.upstream) this.monthByUpstream.set(e.upstream, (this.monthByUpstream.get(e.upstream) ?? 0) + e.usd);
    };
    const unsettled = new Map<string, Entry>();
    for (const line of readFileSync(this.ledgerPath, "utf8").split("\n")) {
      if (!line.startsWith("{")) continue;
      try {
        const e = JSON.parse(line) as Entry;
        if (!Number.isFinite(e.usd)) continue;
        if (e.kind === "reserve" && e.id) unsettled.set(e.id, e);
        else if (e.kind === "spend") {
          if (e.id) unsettled.delete(e.id);
          count(e);
        }
      } catch {
        // a torn line
      }
    }
    for (const e of unsettled.values()) count(e);
  }

  /** What time it is: the system's, or the config's clock in tests. */
  private now(): Date {
    // A function only: the config file is JSON, where a stray "now" would be a string.
    return typeof this.config.now === "function" ? this.config.now() : new Date();
  }

  /** Starts a request's deadline: the system's timer, or the config's in tests. */
  private startDeadline(fire: () => void, ms: number): { cancel(): void } {
    // A function only, as with now(): the config file is JSON.
    if (typeof this.config.deadlineTimer === "function") return this.config.deadlineTimer(fire, ms);
    const timer = setTimeout(fire, ms);
    return { cancel: () => clearTimeout(timer) };
  }

  private rollDay(at = this.now()): void {
    const day = utcDay(at);
    if (day !== this.day) {
      this.day = day;
      this.spentToday = 0;
    }
  }

  /** The day's spend, the requests under way at their worst, and what open runs could still reserve. */
  committed(): number {
    this.rollDay();
    let open = 0;
    for (const r of this.runs.values()) if (r.open) open += this.couldReserveToday(r);
    return this.spentToday + this.reservedToday + open;
  }

  /** What an open run could still reserve today: what is left of its cap, and no more than is left today of its day cap. */
  private couldReserveToday(r: Run): number {
    const left = Math.max(0, r.capUsd - r.spentUsd - r.reservedUsd);
    if (r.dayCapUsd === null) return left;
    const usedToday = r.day === this.day ? r.daySpentUsd + r.dayReservedUsd : 0;
    return Math.min(left, Math.max(0, r.dayCapUsd - usedToday));
  }

  status(): Record<string, unknown> {
    return {
      day: this.day,
      dayCapUsd: this.config.dayCapUsd,
      spentTodayUsd: this.spentToday,
      committedUsd: this.committed(),
      inFlight: this.inFlight,
      openRuns: [...this.runs.values()].filter((r) => r.open).length,
      monthToDateUsd: Object.fromEntries(this.monthByUpstream),
    };
  }

  /**
   * Opens a run with its cap, and, with dayCapUsd, a cap for each UTC day too: then it can stay open across days, and
   * what it could reserve today is the less of its cap and what its day cap leaves. Its day starts from what the ledger
   * shows its name spent today, so a run reopened (after a restart, say) stays within its day cap; a day spent in full
   * opens, and refuses until the next. The instance's day cap must hold what it could reserve today.
   */
  openRun(
    run: string,
    capUsd: number,
    upstreams: string[] | null,
    dayCapUsd: number | null = null,
    client: Client = "invincible-agent",
  ): { token: string } | { refused: string } {
    if (!(Number.isFinite(capUsd) && capUsd > 0)) return { refused: "a run needs a cap above 0" };
    if (dayCapUsd !== null && !(Number.isFinite(dayCapUsd) && dayCapUsd > 0)) return { refused: "a run's day cap must be above 0" };
    this.rollDay();
    const name = capped(run);
    const spentToday = dayCapUsd === null ? 0 : this.ledgerDaySpend(name);
    const today = dayCapUsd === null ? capUsd : Math.min(capUsd, Math.max(0, dayCapUsd - spentToday));
    if (this.committed() + today > this.config.dayCapUsd + 1e-12) return { refused: "the day's cap can't hold that run" };
    const token = `meter-${randomBytes(24).toString("hex")}`;
    this.runs.set(token, {
      run: name,
      token,
      capUsd,
      spentUsd: 0,
      reservedUsd: 0,
      inFlight: 0,
      requests: 0,
      upstreams,
      open: true,
      drained: null,
      active: new Set(),
      stopped: false,
      refused: { runCap: 0, dayCap: 0, busy: 0, runBusy: 0 },
      dayCapUsd,
      day: this.day,
      daySpentUsd: spentToday,
      dayReservedUsd: 0,
      client,
    });
    this.ledger({ kind: "open", run: name, usd: capUsd, ...(dayCapUsd === null ? {} : { dayUsd: dayCapUsd, daySpentUsd: spentToday }) });
    return { token };
  }

  /**
   * What the ledger shows a run's name spent today (UTC), counted as loadLedger counts the instance's day: each spend
   * line of today, and each reservation of today with no spend line (under way when the proxy stopped, or still under
   * way) at its worst.
   */
  private ledgerDaySpend(run: string): number {
    if (!existsSync(this.ledgerPath)) return 0;
    const unsettled = new Map<string, number>();
    let total = 0;
    for (const line of readFileSync(this.ledgerPath, "utf8").split("\n")) {
      if (!line.startsWith("{")) continue;
      let e: { kind?: string; id?: string; run?: string; day?: string; usd?: number };
      try {
        e = JSON.parse(line);
      } catch {
        continue; // a torn line
      }
      if (e.run !== run || !Number.isFinite(e.usd)) continue;
      if (e.kind === "reserve" && e.id) {
        if (e.day === this.day) unsettled.set(e.id, e.usd!);
      } else if (e.kind === "spend") {
        if (e.id) unsettled.delete(e.id);
        if (e.day === this.day) total += e.usd!;
      }
    }
    for (const usd of unsettled.values()) total += usd;
    return total;
  }

  /**
   * Closes a run: no more of its requests start. It waits for those under way, for closeWaitMs at most, then ends any
   * still going (each keeps its reservation as its cost), and returns once they have settled.
   */
  async closeRun(token: string): Promise<Run | null> {
    const r = this.runs.get(token);
    if (!r || !r.open) return null;
    r.open = false;
    if (r.inFlight > 0) {
      const drained = new Promise<"drained">((resolve) => (r.drained = () => resolve("drained")));
      const within = async (ms: number): Promise<boolean> => {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), ms)));
        const first = await Promise.race([drained, late]);
        clearTimeout(timer);
        return first === "drained";
      };
      if (!(await within(this.config.closeWaitMs ?? 30_000))) {
        for (const end of r.active) end();
        // Ended, each settles at once; the bound only guards against one that somehow doesn't.
        await within(5_000);
      }
    }
    this.ledger({ kind: "close", run: r.run, usd: r.spentUsd });
    return r;
  }

  private ledger(e: Record<string, unknown>): void {
    const at = this.now();
    appendFileSync(this.ledgerPath, `${JSON.stringify({ t: at.toISOString(), day: utcDay(at), month: utcMonth(at), ...e })}\n`, { mode: 0o600 });
  }

  private log(path: string, e: Record<string, unknown>): void {
    appendFileSync(path, `${JSON.stringify({ t: new Date().toISOString(), ...e })}\n`, { mode: 0o600 });
  }

  private price(model: string): Price | null {
    return this.config.prices?.[model] ?? modelInfo(model, {}).price;
  }

  /** The run token a request carries, as its Bearer key or its x-api-key. */
  private tokenOf(req: IncomingMessage): string {
    const auth = String(req.headers.authorization ?? "");
    return auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : String(req.headers["x-api-key"] ?? "").trim();
  }

  /** A request on the listening side: POST /<upstream><its one path>, with an open run's token for its key. */
  async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://meter");
    } catch {
      return fail(res, "noUpstream");
    }
    const slash = url.pathname.indexOf("/", 1);
    const name = slash === -1 ? url.pathname.slice(1) : url.pathname.slice(1, slash);
    const upstream = Object.hasOwn(this.config.upstreams, name) ? this.config.upstreams[name] : undefined;
    if (!upstream) return fail(res, "noUpstream");
    const path = slash === -1 ? "" : url.pathname.slice(slash);
    if (req.method !== "POST" || path !== ALLOWED[upstream.format] || (req.url ?? "").includes("..")) return fail(res, "notAllowed");
    const run = this.runs.get(this.tokenOf(req));
    if (!run || !run.open) return fail(res, "token");
    if (run.stopped) return fail(res, "stopped");
    if (run.upstreams && !run.upstreams.includes(name)) return fail(res, "upstreamDenied");
    const profile = profileOf(run.client, name);
    if (profile === undefined) return fail(res, "upstreamDenied");
    if (url.search !== "" && url.search !== profile?.query) return fail(res, "notAllowed");
    // A beta header can switch on features the worst case doesn't cover; IA sends none, and a client only those named.
    const betas = betasOf(req.headers["anthropic-beta"]);
    if (betas !== null && (betas.length === 0 || !betas.every((b) => profile?.betas?.includes(b) || profile?.dropped?.includes(b)))) return fail(res, "beta");

    // The slot comes before the body is read, and one deadline runs from here to the reply's last byte. So a client
    // that sends or reads slowly, or a provider that hangs, holds a slot (and keeps its run from closing) no longer.
    // Counted on the run: a request refused for a full slot is a finding a run's record shows, never a silent cost.
    if (this.inFlight >= (this.config.maxInFlight ?? 8)) {
      run.refused.busy++;
      return fail(res, "busy");
    }
    if (run.inFlight >= (this.config.maxInFlightPerRun ?? 4)) {
      run.refused.runBusy++;
      return fail(res, "runBusy");
    }
    this.inFlight++;
    run.inFlight++;
    const abort = new AbortController();
    const at: { phase: "body" | "provider" | "reply" } = { phase: "body" };
    let held: Held | null = null;
    let outcome: Outcome = { usage: null, status: 0, meter: null, nonStandard: null };
    let released = false;
    // Settles the request (if it reserved) and frees its slot: once, when it ends, however it ends.
    const release = (): void => {
      if (released) return;
      released = true;
      deadline.cancel();
      run.active.delete(closing);
      if (held) this.settle(run, name, upstream, held, outcome);
      run.inFlight--;
      this.inFlight--;
      if (run.inFlight === 0 && run.drained) run.drained();
    };
    let ended = false;
    // The deadline, or the run's close: the provider call stops, the client gets a fixed answer if nothing was sent
    // yet (or its connection goes), and the reservation is the request's cost.
    const end = (why: "deadline" | "closed"): void => {
      if (ended) return;
      ended = true;
      abort.abort();
      if (at.phase === "reply" || res.headersSent || res.destroyed) {
        res.destroy();
      } else {
        const [status, message] = ERRORS[why === "closed" ? "runClosed" : at.phase === "body" ? "slowBody" : "timeout"];
        const text = JSON.stringify({ error: { message } });
        res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), connection: "close" });
        res.end(text, () => res.destroy());
        setTimeout(() => res.destroy(), 1000).unref();
      }
      release();
    };
    const closing = (): void => end("closed");
    run.active.add(closing);
    const deadline = this.startDeadline(() => end("deadline"), this.config.upstreamTimeoutMs ?? 15 * 60_000);
    try {
      let body: Buffer | null;
      try {
        body = await readBody(req, this.config.maxBodyBytes ?? MAX_BODY_BYTES);
      } catch {
        return; // the client went, or the request was ended
      }
      if (ended) return;
      if (body === null) return fail(res, "tooLarge");
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      } catch {
        return fail(res, "badBody");
      }
      const model = typeof parsed.model === "string" ? parsed.model : "";
      if (!upstream.models.includes(model)) return fail(res, "model");
      // What could raise the price past the worst case is refused by name first, then every field IA doesn't send.
      if (parsed.speed !== undefined) return fail(res, "speed");
      if (parsed.n !== undefined && parsed.n !== 1) return fail(res, "n");
      // DeepSeek's reasoning effort: from IA's own runs on DeepSeek's upstream, at a level that can't raise the bill.
      const effortTaken = profile === null && name === EFFORT.upstream;
      const effort = parsed.reasoning_effort;
      if (effortTaken && effort !== undefined && !(EFFORT.levels as readonly unknown[]).includes(effort)) {
        const given = capped(String(effort).replace(/[^\w.-]/g, "?"));
        return send(
          res,
          400,
          `meter: reasoning_effort "${given}" isn't allowed: only none, low or high, which can't raise the bill above DeepSeek's default (high)`,
        );
      }
      const stray = strayField(upstream.format, parsed, profile, effortTaken ? ["reasoning_effort"] : []) ?? strayEdit(profile, parsed);
      if (stray !== null) return send(res, 400, `meter: the request field "${capped(stray.replace(/[^\w.-]/g, "?"))}" isn't allowed`);
      const tools = Array.isArray(parsed.tools) ? (parsed.tools as Record<string, unknown>[]) : [];
      const serverTools =
        upstream.format === "anthropic"
          ? tools.some((t) => t && t.type !== undefined && t.type !== "custom") || parsed.mcp_servers !== undefined || parsed.container !== undefined
          : tools.some((t) => !t || t.type !== "function");
      if (serverTools) return fail(res, "serverTools");
      const { problem, images } = inspectContent(upstream.format, parsed);
      if (problem) return fail(res, problem);
      const given = [parsed.max_tokens, parsed.max_completion_tokens].some((v) => v !== undefined);
      const maxTokens = !given && profile?.maxTokens === "unbounded" ? MAX_TOKENS_ASKED : maxTokensOf(parsed);
      if (maxTokens === null) return fail(res, "maxTokens");
      // A thinking budget a client gives may run past max_tokens (interleaved thinking): it is reserved on top.
      const thinking = parsed.thinking as Record<string, unknown> | undefined;
      if (thinking?.budget_tokens !== undefined && !(isCount(thinking.budget_tokens) && thinking.budget_tokens > 0))
        return send(res, 400, 'meter: the request field "thinking.budget_tokens" must be a whole number above 0');
      const budget = profile && thinking ? Number(thinking.budget_tokens ?? 0) : 0;
      const price = this.price(model);
      if (!price) return fail(res, "noPrice");

      // Reserve the worst case, all in one synchronous step: no request can slip between the check and the reservation.
      const now = this.now();
      const worst = worstCaseUsd(
        price,
        upstream.format,
        body.length,
        maxTokens + budget + (upstream.thinkingAllowance ?? 0),
        now,
        images * (upstream.imageTokens ?? IMAGE_TOKENS),
      );
      this.rollDay(now);
      if (!run.open) return fail(res, "token");
      if (run.stopped) return fail(res, "stopped");
      if (this.spentToday + this.reservedToday + worst > this.config.dayCapUsd + 1e-12) {
        run.refused.dayCap++;
        return fail(res, "dayCap");
      }
      if (run.spentUsd + run.reservedUsd + worst > run.capUsd + 1e-12) {
        run.refused.runCap++;
        return fail(res, "runCap");
      }
      // A run with a day cap of its own: counted on the UTC day each request is reserved on.
      const day = utcDay(now);
      if (run.dayCapUsd !== null) {
        if (run.day !== day) {
          run.day = day;
          run.daySpentUsd = 0;
          run.dayReservedUsd = 0;
        }
        if (run.daySpentUsd + run.dayReservedUsd + worst > run.dayCapUsd + 1e-12) {
          run.refused.runCap++;
          return fail(res, "runDayCap");
        }
        run.dayReservedUsd += worst;
      }
      run.reservedUsd += worst;
      run.requests++;
      this.reservedToday += worst;
      held = { id: randomBytes(8).toString("hex"), worst, at: now, day, price, model };
      // In the ledger before the request goes out: should the proxy stop mid-request, a restart counts it as spent.
      this.ledger({ kind: "reserve", id: held.id, run: run.run, upstream: name, model: capped(model), usd: worst });
      at.phase = "provider";
      outcome = await this.relay(req, res, upstream, name, body, parsed, abort, at);
    } finally {
      release();
    }
  }

  /**
   * The reply's own counts, priced; the whole reservation when they can't be read, or none came. A reply at a speed or
   * tier other than the standard one costs at least twice its counts (fast mode's price, on every model that has it)
   * and at least the reservation, and stops its run.
   */
  private settle(run: Run, name: string, upstream: Upstream, held: Held, outcome: Outcome): void {
    const { usage, status, meter, nonStandard } = outcome;
    let cost = usage ? usageCostUsd(usage, held.price, held.at) : held.worst;
    if (nonStandard) {
      cost = Math.max(held.worst, 2 * cost);
      run.stopped = true;
    }
    run.reservedUsd -= held.worst;
    this.reservedToday -= held.worst;
    // On the day it was reserved on: one reserved before midnight doesn't count on the next day.
    if (run.dayCapUsd !== null && held.day === run.day) {
      run.dayReservedUsd -= held.worst;
      run.daySpentUsd += cost;
    }
    run.spentUsd += cost;
    this.spentToday += cost;
    this.monthByUpstream.set(name, (this.monthByUpstream.get(name) ?? 0) + cost);
    this.ledger({ kind: "spend", id: held.id, run: run.run, upstream: name, model: capped(held.model), usd: cost });
    this.log(this.requestsPath, {
      run: run.run,
      upstream: name,
      host: capped(new URL(upstream.baseUrl).host),
      model: capped(held.model),
      status,
      ...(usage ?? {}),
      usageKnown: usage !== null,
      costUsd: cost,
      reservedUsd: held.worst,
      ...(nonStandard ? { nonStandard } : {}),
    });
    if (upstream.recordUsageShape && meter?.raw && this.shapesLeft-- > 0)
      this.log(this.shapesPath, { upstream: name, model: capped(held.model), status, usage: numbersIn(meter.raw) });
  }

  /** Forwards the request and streams the reply back, reading its counts; the proxy's own errors are fixed text. */
  private async relay(
    req: IncomingMessage,
    res: ServerResponse,
    upstream: Upstream,
    name: string,
    body: Buffer,
    parsed: Record<string, unknown>,
    abort: AbortController,
    at: { phase: "body" | "provider" | "reply" },
  ): Promise<Outcome> {
    const headers: Record<string, string> = { "content-type": "application/json", accept: String(req.headers.accept ?? "text/event-stream, application/json") };
    if (typeof req.headers["anthropic-version"] === "string") headers["anthropic-version"] = req.headers["anthropic-version"];
    // Only a client's named betas get this far (forward); those it passes on go as sent, the dropped ones never.
    const client = this.runs.get(this.tokenOf(req))?.client ?? "invincible-agent";
    const profile = profileOf(client, name);
    const betas = (betasOf(req.headers["anthropic-beta"]) ?? []).filter((b) => profile?.betas?.includes(b));
    if (betas.length > 0) headers["anthropic-beta"] = betas.join(",");
    const key = this.keys.get(name)!;
    if (upstream.format === "anthropic") headers["x-api-key"] = key;
    else headers.authorization = `Bearer ${key}`;
    // The client's end: once it has gone, or the request has been ended, a wait for it to read more ends too.
    const gone = new Promise<void>((resolve) => {
      if (res.destroyed) resolve();
      else res.once("close", () => resolve());
    });
    const clientGone = (): void => abort.abort();
    res.on("close", clientGone);
    try {
      let reply: Response;
      try {
        reply = await fetch(`${upstream.baseUrl.replace(/\/+$/, "")}${ALLOWED[upstream.format]}`, {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: abort.signal,
        });
      } catch {
        fail(res, abort.signal.aborted ? "timeout" : "unreachable");
        return { usage: null, status: abort.signal.aborted ? 504 : 502, meter: null, nonStandard: null };
      }
      if (res.destroyed) return { usage: null, status: reply.status, meter: null, nonStandard: null };
      // The reply's head goes out with its first chunk, once that chunk has been read: a reply at another speed or tier
      // can still be answered with fixed text then.
      const head = (): void => {
        if (res.headersSent) return;
        at.phase = "reply";
        res.writeHead(reply.status, { "content-type": reply.headers.get("content-type") ?? "application/json" });
      };
      const meter = new UsageMeter(upstream.format, upstream.reasoningApart === true, JSON.stringify(parsed).includes('"ttl":"1h"'));
      let complete = false;
      let errorBytes = 0;
      try {
        let broke = false;
        if (reply.body) {
          for await (const read of reply.body) {
            let chunk = read as Uint8Array;
            // An error reply goes back capped; the rest of it is never read. Its text goes into no record either way.
            if (!reply.ok) {
              const room = ERROR_BODY_BYTES - errorBytes;
              if (room <= 0) {
                abort.abort();
                broke = true;
                break;
              }
              if (chunk.length > room) chunk = chunk.subarray(0, room);
              errorBytes += chunk.length;
            }
            meter.feed(chunk);
            // A reply at another speed or tier goes no further: the provider stops, and the client gets fixed text, or
            // loses its connection if part of the reply had gone.
            if (meter.nonStandard) {
              abort.abort();
              if (res.headersSent) res.destroy();
              else fail(res, "nonStandard");
              broke = true;
              break;
            }
            if (res.destroyed) {
              broke = true;
              break;
            }
            head();
            if (!res.write(chunk)) await Promise.race([once(res, "drain"), gone]);
          }
        }
        complete = !broke;
      } catch {
        // the stream broke, or the deadline or the client ended it: the reservation stands
      }
      head();
      res.end();
      // A client that left after the stream's end marker (OpenCode's stops at [DONE]) leaves whole counts behind: priced so.
      const usage = !reply.ok
        ? { input: 0, cacheRead: 0, write5m: 0, write1h: 0, output: 0 }
        : complete || meter.nonStandard || meter.ended
          ? meter.result()
          : null;
      return { usage, status: reply.status, meter, nonStandard: meter.nonStandard };
    } finally {
      res.off("close", clientGone);
    }
  }

  /**
   * The open runs, by name, with their cap, spend, reservations, requests under way and in all, whether a reply's speed
   * or tier stopped them, and their cap refusals. Never a token. A run that has closed isn't listed.
   */
  openRuns(): Record<string, unknown>[] {
    return [...this.runs.values()]
      .filter((r) => r.open)
      .map((r) => ({
        run: r.run,
        capUsd: r.capUsd,
        spentUsd: r.spentUsd,
        reservedUsd: r.reservedUsd,
        inFlight: r.inFlight,
        requests: r.requests,
        stopped: r.stopped,
        refused: { ...r.refused },
        client: r.client,
      }));
  }

  /** The control socket (root only): POST /runs {run, capUsd, upstreams?, dayCapUsd?, client?}, DELETE /runs/<token>, GET /runs, GET /status. */
  private async controlRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const json = (status: number, o: unknown): void => {
      const text = JSON.stringify(o);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    const path = new URL(req.url ?? "/", "http://control").pathname;
    if (req.method === "GET" && path === "/status") return json(200, this.status());
    if (req.method === "GET" && path === "/runs") return json(200, { runs: this.openRuns() });
    if (req.method === "POST" && path === "/runs") {
      const body = await readBody(req, 64 * 1024);
      let o: { run?: unknown; capUsd?: unknown; upstreams?: unknown; dayCapUsd?: unknown; client?: unknown };
      try {
        o = JSON.parse(body?.toString("utf8") || "{}") as typeof o;
      } catch {
        return json(400, { error: "the body must be JSON" });
      }
      const upstreams = Array.isArray(o.upstreams) ? o.upstreams.map(String) : null;
      if (upstreams?.some((u) => !Object.hasOwn(this.config.upstreams, u))) return json(400, { error: "an unknown upstream" });
      const client = o.client === undefined ? "invincible-agent" : o.client;
      if (client !== "invincible-agent" && !(typeof client === "string" && Object.hasOwn(CLIENTS, client)))
        return json(400, { error: `client: one of invincible-agent, ${Object.keys(CLIENTS).join(", ")}` });
      const opened = this.openRun(String(o.run ?? ""), Number(o.capUsd), upstreams, o.dayCapUsd === undefined ? null : Number(o.dayCapUsd), client as Client);
      return "token" in opened ? json(200, { token: opened.token }) : json(402, { error: opened.refused });
    }
    if (req.method === "DELETE" && path.startsWith("/runs/")) {
      const r = await this.closeRun(decodeURIComponent(path.slice(6)));
      return r
        ? json(200, { run: r.run, spentUsd: r.spentUsd, requests: r.requests, refused: { ...r.refused } })
        : json(404, { error: "no open run with that token" });
    }
    json(404, { error: "unknown" });
  }

  async start(): Promise<{ addresses: string[] }> {
    const addresses: string[] = [];
    for (const l of this.config.listen) {
      const i = l.lastIndexOf(":");
      const host = l.slice(0, i);
      const port = Number(l.slice(i + 1));
      const server = createServer((req, res) => {
        this.forward(req, res).catch(() => fail(res, "internal"));
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      const a = server.address();
      addresses.push(typeof a === "object" && a ? `${host}:${a.port}` : l);
      this.servers.push(server);
    }
    if (existsSync(this.config.control)) rmSync(this.config.control);
    const control = createServer((req, res) => {
      this.controlRequest(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      control.once("error", reject);
      control.listen(this.config.control, resolve);
    });
    chmodSync(this.config.control, 0o600);
    this.control = control;
    return { addresses };
  }

  async stop(): Promise<void> {
    for (const s of [...this.servers, ...(this.control ? [this.control] : [])]) {
      s.closeAllConnections();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
}

/** Runs systemd-notify; if it can't run or fails, one stderr line says so, so a start that times out says why. */
export function systemdNotify(args: string[], command = "systemd-notify", log: (line: string) => void = (line) => void process.stderr.write(line)): void {
  const r = spawnSync(command, args, { stdio: "ignore" });
  if (r.status === 0 && !r.error) return;
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  log(`meter: systemd-notify ${args.join(" ")} failed (status ${r.status ?? "none"}, error ${code ?? "none"}): systemd won't see the meter as started\n`);
}

/**
 * Starts the meter, then tells systemd it is ready (Type=notify) once every listener and the control socket answer:
 * systemctl start and restart return only then. `systemd-notify` runs as a child, so the unit has NotifyAccess=all; its
 * --pid names this process. Outside systemd (no NOTIFY_SOCKET) nothing is sent.
 */
export async function startAndNotify(
  meter: Meter,
  env: NodeJS.ProcessEnv = process.env,
  notify: (args: string[]) => void = systemdNotify,
): Promise<{ addresses: string[] }> {
  const started = await meter.start();
  if (env.NOTIFY_SOCKET) notify(["--ready", `--pid=${process.pid}`]);
  return started;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const i = process.argv.indexOf("--config");
  const path = i === -1 ? undefined : process.argv[i + 1];
  if (!path) {
    process.stderr.write("usage: node bench/meter/proxy.ts --config meter.json\n");
    process.exit(2);
  }
  let meter: Meter;
  let config: MeterConfig;
  try {
    config = JSON.parse(readFileSync(path, "utf8")) as MeterConfig;
    meter = new Meter(config, { configPath: path });
  } catch (e) {
    process.stderr.write(`meter: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
  startAndNotify(meter).then(
    ({ addresses }) => process.stderr.write(`meter: listening on ${addresses.join(", ")}; control at ${config.control}\n`),
    (e: unknown) => {
      process.stderr.write(`meter: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
  const stop = (): void => {
    meter.stop().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
