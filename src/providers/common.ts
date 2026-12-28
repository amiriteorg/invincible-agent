import { readKeyFile } from "./credentials.ts";
import { fittingMaxTokens, lowerMaxTokens } from "./http.ts";
import type { Reasoning } from "./reasoning.ts";
import { briefRetry, withRetries, type RetryPolicy } from "./retry.ts";
import { ProviderError, type FinishReason, type ModelRequest, type StreamHandlers } from "./types.ts";

export interface ProviderConfig {
  model: string;
  baseUrl: string;
  apiKey?: string;
  /** A file whose contents (trimmed) are the key, read at each request; it comes before `apiKey`. */
  apiKeyFile?: string;
  /** max_tokens to ask for; lowered for the session if the endpoint refuses it. */
  maxOutputTokens: number;
  temperature?: number;
  /** Thinking, effort and a thinking budget, sent as each API takes them; none when unset. */
  reasoning?: Reasoning;
  retry: RetryPolicy;
  /** Give up on a response that sends nothing for this long. */
  idleTimeoutMs: number;
}

/**
 * The key for one request: what the key file holds now, when there is one, else `apiKey`. A key file that gives no key
 * fails the request, naming the file and never what it holds: the request isn't sent.
 */
export function requestKey(config: Pick<ProviderConfig, "apiKey" | "apiKeyFile">): string | undefined {
  if (config.apiKeyFile === undefined) return config.apiKey;
  const read = readKeyFile(config.apiKeyFile);
  if ("error" in read) throw new ProviderError("auth", read.error);
  return read.key;
}

/**
 * One request, sent with its key (`requestKey`'s). Refused for its key (401, 403) while the key file now holds another,
 * it is sent once more with that one, and the retry is reported: a key changed under a live session (a metering proxy's
 * new token) costs no failed turn. Once only: a second refusal stands. A key given otherwise is never sent again.
 */
export async function withKeyRetry<T>(
  config: Pick<ProviderConfig, "apiKey" | "apiKeyFile">,
  handlers: StreamHandlers,
  send: (key: string | undefined) => Promise<T>,
): Promise<T> {
  const key = requestKey(config);
  try {
    return await send(key);
  } catch (error) {
    if (config.apiKeyFile === undefined || !(error instanceof ProviderError) || (error.status !== 401 && error.status !== 403)) throw error;
    const now = readKeyFile(config.apiKeyFile);
    if (!("key" in now) || now.key === key) throw error;
    handlers.onRetry?.({
      attempt: 1,
      waitMs: 0,
      reason: `${error.message} (the key file holds another key now: sent again with it)`,
      kind: error.kind,
      status: error.status,
    });
    return send(now.key);
  }
}

/** What a provider may change about its requests after a refusal, for the rest of the session. */
export interface Adaptable {
  maxTokens: number;
  temperature: number | undefined;
  /** OpenAI-compatible: ask for usage in the stream (stream_options). */
  streamOptions: boolean;
}

/**
 * A model call with its retries, and with the request adapted when an endpoint refuses part of it: a max_tokens above
 * its limit (lowered to what it says it allows), stream_options or temperature it doesn't take (dropped).
 */
export async function adaptiveCall<T>(
  state: Adaptable,
  request: ModelRequest,
  handlers: StreamHandlers,
  retry: RetryPolicy,
  once: (maxTokens: number) => Promise<T>,
): Promise<T> {
  let perRequest: number | null = null;
  for (let adaptations = 0; ; adaptations++) {
    try {
      return await withRetries(() => once(perRequest ?? state.maxTokens), request.brief ? briefRetry(retry) : retry, {
        ...(request.signal ? { signal: request.signal } : {}),
        ...(request.deadline !== undefined ? { deadline: request.deadline } : {}),
        ...(handlers.onRetry ? { onRetry: (info) => handlers.onRetry!(info) } : {}),
      });
    } catch (error) {
      if (!(error instanceof ProviderError) || adaptations >= 5 || (error.kind !== "bad_request" && error.kind !== "context_overflow")) throw error;
      const body = error.body ?? error.message;
      const current = perRequest ?? state.maxTokens;
      if (state.streamOptions && /stream_options|include_usage/i.test(body)) {
        state.streamOptions = false;
        handlers.onNotice?.("request_adapted", "The endpoint doesn't take stream_options: asking without it (usage may be unknown).");
        continue;
      }
      if (state.temperature !== undefined && /temperature/i.test(body)) {
        state.temperature = undefined;
        handlers.onNotice?.("request_adapted", "The endpoint refused the temperature: asking without it.");
        continue;
      }
      const fit = fittingMaxTokens(body);
      if (fit !== null && fit < current) {
        perRequest = fit;
        handlers.onNotice?.(
          "max_tokens_reduced",
          `The prompt and max_tokens didn't fit the model's window: asking for at most ${fit} output tokens this time.`,
        );
        continue;
      }
      const lower = lowerMaxTokens(body, current);
      if (lower !== null) {
        state.maxTokens = lower;
        perRequest = null;
        handlers.onNotice?.("max_tokens_reduced", `The endpoint refused max_tokens ${current}: using ${lower}.`);
        continue;
      }
      throw error;
    }
  }
}

/** A provider's word for how a reply ended, as one of ours. */
export function mapFinish(raw: string | null | undefined, hasCalls: boolean): FinishReason {
  switch (raw) {
    case "stop":
    case "eos":
    case "end_turn":
    case "stop_sequence":
      return hasCalls ? "tool_calls" : "stop";
    case "tool_calls":
    case "function_call":
    case "tool_use":
      return "tool_calls";
    case "length":
    case "max_tokens":
    case "model_length":
    case "pause_turn":
      return "length";
    case "content_filter":
    case "safety":
      return "content_filter";
    case "refusal":
      return "refusal";
    case "model_context_window_exceeded":
      return "context_overflow";
    case null:
    case undefined:
      return hasCalls ? "tool_calls" : "stop";
    default:
      return hasCalls ? "tool_calls" : "unknown";
  }
}

export const tokenCount = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? Math.floor(x) : null);

/** Joins a base URL and a path without doubling or losing a slash. */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}
