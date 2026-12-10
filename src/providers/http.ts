/**
 * POSTing a streaming request and reading its server-sent events, with the failures sorted into what a retry can fix
 * (429, 5xx, a dropped or stalled connection) and what it can't (a bad key, a bad request, a prompt too long). The
 * key is never part of an error message: every secret is redacted from what a server sends back.
 */
import { NAME, VERSION } from "../version.ts";
import { ProviderError, type ErrorKind } from "./types.ts";

export interface SseEvent {
  event: string;
  data: string;
}

export interface PostOptions {
  headers: Record<string, string>;
  body: unknown;
  signal?: AbortSignal;
  /** Give up on a response that sends nothing for this long (headers or body). */
  idleTimeoutMs: number;
  /** Strings never to show in an error (the API key). */
  secrets: readonly string[];
}

export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 6) out = out.split(secret).join("[redacted]");
  return out.replace(/(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{10,}/g, "$1…[redacted]");
}

/** Retry-After (seconds or an HTTP date) or retry-after-ms, in milliseconds. */
export function retryAfterMs(headers: Headers): number | undefined {
  const ms = headers.get("retry-after-ms");
  if (ms && Number.isFinite(Number(ms))) return Math.max(0, Number(ms));
  const value = headers.get("retry-after")?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

export const CONTEXT_OVERFLOW =
  /context[ _-]?(?:length|window|limit)|maximum context|too many (?:input )?tokens|prompt is too long|input is too long|reduce the length|context_length_exceeded|too long for the model|exceeds the model'?s (?:maximum|context)|input tokens exceed|request too large/i;

/** A refusal that says the prompt is too long for the model (and not that max_tokens is too high). */
export const isContextOverflow = (message: string): boolean =>
  CONTEXT_OVERFLOW.test(message) && !/max_tokens|max_completion_tokens|max_output_tokens/i.test(message);

function classify(status: number): ErrorKind {
  if (status === 429) return "rate_limit";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 408) return "timeout";
  if (status === 413) return "context_overflow";
  if (status === 409 || status >= 500) return "server";
  return "bad_request";
}

const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
]);

function networkError(error: unknown, secrets: readonly string[]): ProviderError {
  const e = error as { message?: string; cause?: { code?: string; message?: string } };
  const code = e.cause?.code;
  const detail = [e.message, e.cause?.message].filter(Boolean).join(": ");
  if (!code && /invalid url|unsupported protocol|failed to parse url/i.test(detail)) {
    return new ProviderError("bad_request", `The base URL is not usable: ${redact(detail, secrets)}`, { retryable: false });
  }
  // Every connection failure is worth another try within the retry caps; the known ones are said by name.
  const known = code && NETWORK_CODES.has(code) ? ` (${code})` : code ? ` (${code}, unexpected)` : "";
  return new ProviderError("network", `Network error${known}: ${redact(detail || String(error), secrets)}`, { retryable: true });
}

export interface StreamResult {
  /** The response was one JSON body rather than a stream (an endpoint that ignored stream: true). */
  json: unknown;
}

/**
 * POSTs `body` as JSON and calls `onEvent` for each server-sent event. A JSON response (no stream) is handed back
 * whole instead. Throws ProviderError.
 */
export async function postStream(url: string, options: PostOptions, onEvent: (event: SseEvent) => void): Promise<StreamResult> {
  const controller = new AbortController();
  const external = options.signal;
  const onAbort = (): void => controller.abort();
  external?.addEventListener("abort", onAbort, { once: true });
  if (external?.aborted) controller.abort();
  let idleFired = false;
  let timer: NodeJS.Timeout | undefined;
  const arm = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      idleFired = true;
      controller.abort();
    }, options.idleTimeoutMs);
  };
  const stalled = (where: string): ProviderError =>
    new ProviderError("timeout", `The model's response stalled: nothing arrived for ${Math.round(options.idleTimeoutMs / 1000)} s ${where}.`, {
      retryable: true,
    });
  const cancelled = (): ProviderError => new ProviderError("cancelled", "Cancelled.", { retryable: false });
  arm();
  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream, application/json", "user-agent": `${NAME}/${VERSION}`, ...options.headers },
        body: JSON.stringify(options.body),
        signal: controller.signal,
      });
    } catch (error) {
      if (external?.aborted) throw cancelled();
      if (idleFired) throw stalled("before the response began");
      throw networkError(error, options.secrets);
    }
    if (!response.ok) {
      let text = "";
      try {
        text = (await response.text()).slice(0, 4000);
      } catch {
        // the body is lost; the status says enough
      }
      const body = redact(text, options.secrets);
      const status = response.status;
      let kind = classify(status);
      if ((kind === "bad_request" || kind === "context_overflow") && isContextOverflow(body)) kind = "context_overflow";
      const shouldRetry = response.headers.get("x-should-retry");
      const retryAfter = retryAfterMs(response.headers);
      const retryable = shouldRetry === "true" ? true : shouldRetry === "false" ? false : undefined;
      throw new ProviderError(kind, `HTTP ${status}${response.statusText ? ` ${response.statusText}` : ""}: ${body.trim().slice(0, 1500) || "(no body)"}`, {
        status,
        body,
        ...(retryable !== undefined ? { retryable } : {}),
        ...(retryAfter !== undefined ? { retryAfterMs: retryAfter } : {}),
      });
    }
    const type = response.headers.get("content-type") ?? "";
    if (!response.body) throw new ProviderError("stream", "The response had no body.", { retryable: true });
    if (type.includes("application/json") && !type.includes("event-stream")) {
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        if (external?.aborted) throw cancelled();
        if (idleFired) throw stalled("while the response was arriving");
        throw new ProviderError("stream", `The response broke off: ${redact((error as Error).message, options.secrets)}`, { retryable: true });
      }
      try {
        return { json: JSON.parse(text) };
      } catch {
        throw new ProviderError("stream", `The response wasn't JSON: ${redact(text.slice(0, 300), options.secrets)}`, { retryable: true });
      }
    }
    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "message";
    let dataLines: string[] = [];
    const dispatch = (data: string): void => onEvent({ event: eventName, data });
    const line = (raw: string): void => {
      const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (text === "") {
        if (dataLines.length) dispatch(dataLines.join("\n"));
        dataLines = [];
        eventName = "message";
        return;
      }
      if (text.startsWith(":")) return;
      const colon = text.indexOf(":");
      const field = colon === -1 ? text : text.slice(0, colon);
      let value = colon === -1 ? "" : text.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") eventName = value;
      else if (field === "data") {
        // Some servers put no blank line between events: a complete event's data goes at once.
        if (!dataLines.length && (value === "[DONE]" || (value.startsWith("{") && value.endsWith("}")))) dispatch(value);
        else dataLines.push(value);
      }
    };
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        arm();
        buffer += decoder.decode(chunk, { stream: true });
        let at: number;
        while ((at = buffer.indexOf("\n")) !== -1) {
          line(buffer.slice(0, at));
          buffer = buffer.slice(at + 1);
        }
      }
    } catch (error) {
      if (external?.aborted) throw cancelled();
      if (idleFired) throw stalled("in the middle of the response");
      if (error instanceof ProviderError) throw error;
      throw new ProviderError("stream", `The response broke off: ${redact((error as Error).message ?? String(error), options.secrets)}`, { retryable: true });
    }
    buffer += decoder.decode();
    if (buffer) line(buffer);
    if (dataLines.length) dispatch(dataLines.join("\n"));
    return { json: undefined };
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onAbort);
  }
}

/**
 * A lower max_tokens for an endpoint that refused ours: the largest number below it in the refusal ("the valid range
 * of max_tokens is [1, 8192]"), else half. Null if the refusal isn't about max_tokens.
 */
export function lowerMaxTokens(body: string, requested: number): number | null {
  if (!/max_tokens|max_completion_tokens|max_output_tokens|maximum (?:number of )?output tokens|output token limit/i.test(body)) return null;
  const numbers = (body.match(/\d{3,7}/g) ?? []).map(Number).filter((n) => n >= 256 && n < requested);
  const next = numbers.length ? Math.max(...numbers) : Math.floor(requested / 2);
  return next >= 256 && next < requested ? next : null;
}

/**
 * vLLM-style refusals of prompt + max_tokens over the window ("maximum context length is 131072 tokens. However, you
 * requested 142000 tokens (110000 in the messages, 32000 in the completion)"): the max_tokens that would fit.
 */
export function fittingMaxTokens(body: string): number | null {
  const window = /maximum context length is (\d+)/i.exec(body);
  const prompt = /(\d+) (?:tokens )?(?:in|from) the (?:messages|input|prompt)/i.exec(body) ?? /prompt (?:contains|has|is) (?:at least )?(\d+)/i.exec(body);
  if (!window || !prompt) return null;
  const fit = Number(window[1]) - Number(prompt[1]) - 64;
  return fit >= 1024 ? fit : null;
}
