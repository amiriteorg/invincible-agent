/**
 * OpenAI-compatible Chat Completions, streamed, with function calling: DeepSeek, Kimi, Qwen, GLM, OpenRouter,
 * OpenCode Zen, vLLM, llama.cpp, Ollama and the rest. It reads what such endpoints actually send: content as a string
 * or as parts, reasoning as `reasoning_content` or `reasoning`, tool-call deltas with or without an index, arguments
 * as a string or an object, usage on the last chunk, an error in the middle of a 200 stream, or one JSON body when
 * the endpoint ignored `stream: true`.
 */
import type { ToolSpec } from "../tools/registry.ts";
import { adaptiveCall, joinUrl, mapFinish, tokenCount, withKeyRetry, type Adaptable, type ProviderConfig } from "./common.ts";
import { isContextOverflow, postStream, redact } from "./http.ts";
import { openAIReasoning } from "./reasoning.ts";
import {
  ProviderError,
  type ChatMessage,
  type ModelRequest,
  type ModelResponse,
  type Provider,
  type StreamHandlers,
  type Usage,
  type ImageBlock,
} from "./types.ts";

type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
type OpenAIMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ContentPart[] }
  | {
      role: "assistant";
      content: string | null;
      reasoning_content?: string;
      tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
    }
  | { role: "tool"; tool_call_id: string; content: string | ContentPart[] };

const imagePart = (image: ImageBlock): ContentPart => ({ type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.data}` } });

/**
 * The reasoning an assistant turn is sent back with: on every turn that came with reasoning_content, tool calls or
 * not. DeepSeek's docs require it whenever a request carries tools, and ignore it otherwise; a turn without it would
 * be a 400 the day they enforce that.
 */
export const replayedReasoning = (m: ChatMessage): string | null =>
  m.role === "assistant" && m.reasoning && m.reasoningField === "reasoning_content" ? m.reasoning : null;

/** How much reasoning a request sends back, in characters: it is paid for as input. */
export const replayedReasoningChars = (messages: readonly ChatMessage[]): number => messages.reduce((n, m) => n + (replayedReasoning(m)?.length ?? 0), 0);

export function toOpenAIMessages(system: string, messages: readonly ChatMessage[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = [{ role: "system", content: system }];
  for (const m of messages) {
    // A person's attached images come before the request's text.
    if (m.role === "user") out.push({ role: "user", content: m.images?.length ? [...m.images.map(imagePart), { type: "text", text: m.content }] : m.content });
    else if (m.role === "tool") {
      const text = m.content || "(no output)";
      // Images go in the tool message itself, as parts after its text (DeepSeek and OpenAI take them there).
      const content = m.images?.length ? [{ type: "text" as const, text }, ...m.images.map(imagePart)] : text;
      out.push({ role: "tool", tool_call_id: m.toolCallId, content });
    } else {
      const calls = m.toolCalls ?? [];
      const reasoning = replayedReasoning(m);
      out.push({
        ...m.extra,
        role: "assistant",
        content: m.content || (calls.length ? null : ""),
        ...(reasoning !== null ? { reasoning_content: reasoning } : {}),
        ...(calls.length
          ? {
              tool_calls: calls.map((c) => {
                const { function: inFunction, ...beside } = c.extra ?? {};
                return {
                  ...beside,
                  id: c.id,
                  type: "function" as const,
                  function: { ...(isObject(inFunction) ? inFunction : {}), name: c.name, arguments: c.arguments },
                };
              }),
            }
          : {}),
      });
    }
  }
  return out;
}

export function openAIUsage(raw: unknown): Usage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const prompt = tokenCount(u.prompt_tokens) ?? tokenCount(u.input_tokens);
  const completion = tokenCount(u.completion_tokens) ?? tokenCount(u.output_tokens);
  if (prompt === null || completion === null) return null;
  const details = (u.prompt_tokens_details ?? u.input_tokens_details) as Record<string, unknown> | null | undefined;
  const cached = Math.min(prompt, tokenCount(details?.cached_tokens) ?? tokenCount(u.prompt_cache_hit_tokens) ?? 0);
  const out = (u.completion_tokens_details ?? u.output_tokens_details) as Record<string, unknown> | null | undefined;
  const reasoning = Math.min(completion, tokenCount(out?.reasoning_tokens) ?? 0);
  return {
    inputTokens: prompt - cached,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    outputTokens: completion,
    reasoningTokens: reasoning,
    ...(typeof u.cost === "number" && Number.isFinite(u.cost) ? { costUsd: u.cost } : {}),
  };
}

/** The text of `content`: the string itself, or its text parts in order. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string")
      out += (part as { text: string }).text;
  }
  return out;
}

interface CallSlot {
  id: string;
  name: string;
  args: string;
  object: Record<string, unknown> | null;
  /** Fields beyond id, type and function (and inside function, beyond name and arguments), kept to send back. */
  extra: Record<string, unknown> | null;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Merges a delta's extra fields into what came before: objects field by field, anything else replaced. */
function mergeExtra(into: Record<string, unknown> | null, from: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(into ?? {}) };
  for (const [k, v] of Object.entries(from)) {
    if (v === null || v === undefined) continue;
    out[k] = isObject(v) && isObject(out[k]) ? mergeExtra(out[k] as Record<string, unknown>, v) : v;
  }
  return out;
}

/** The fields of a reply's delta that IA reads or that are OpenAI's own; anything else is sent back unchanged. */
const KNOWN_DELTA = new Set(["role", "content", "reasoning_content", "reasoning", "tool_calls", "refusal", "function_call", "audio", "annotations"]);
const KNOWN_CALL = new Set(["index", "id", "type", "function"]);
const KNOWN_FUNCTION = new Set(["name", "arguments"]);

/** The fields of `o` not in `known`, if any. */
function extraOf(o: Record<string, unknown>, known: ReadonlySet<string>): Record<string, unknown> | null {
  const out = Object.entries(o).filter(([k, v]) => !known.has(k) && v !== null && v !== undefined);
  return out.length ? Object.fromEntries(out) : null;
}

export class OpenAIProvider implements Provider {
  readonly name = "openai" as const;
  readonly model: string;
  readonly baseUrl: string;
  /** Chat Completions sends no thinking blocks; the reasoning it sends back (reasoning_content) is never dropped. */
  readonly bindsThinking = false;
  private readonly config: ProviderConfig;
  private readonly state: Adaptable;
  private ids = 0;

  constructor(config: ProviderConfig) {
    this.config = config;
    this.model = config.model;
    this.baseUrl = config.baseUrl;
    this.state = { maxTokens: config.maxOutputTokens, temperature: config.temperature, streamOptions: true };
  }

  private url(): string {
    const base = this.baseUrl.replace(/\/+$/, "");
    return /\/chat\/completions$/.test(base) ? base : joinUrl(base, "chat/completions");
  }

  private body(request: ModelRequest, maxTokens: number): Record<string, unknown> {
    return {
      model: this.model,
      messages: toOpenAIMessages(request.system, request.messages),
      stream: true,
      ...(this.state.streamOptions ? { stream_options: { include_usage: true } } : {}),
      ...(request.tools.length
        ? {
            tools: request.tools.map((t: ToolSpec) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
          }
        : {}),
      max_tokens: maxTokens,
      ...(this.state.temperature !== undefined ? { temperature: this.state.temperature } : {}),
      ...(this.config.reasoning ? openAIReasoning(this.config.reasoning) : {}),
    };
  }

  complete(request: ModelRequest, handlers: StreamHandlers = {}): Promise<ModelResponse> {
    return adaptiveCall(this.state, request, handlers, this.config.retry, (maxTokens) => this.once(request, handlers, maxTokens));
  }

  private once(request: ModelRequest, handlers: StreamHandlers, maxTokens: number): Promise<ModelResponse> {
    return withKeyRetry(this.config, handlers, (key) => this.attempt(request, handlers, maxTokens, key));
  }

  private async attempt(request: ModelRequest, handlers: StreamHandlers, maxTokens: number, key: string | undefined): Promise<ModelResponse> {
    const secrets = key ? [key] : [];
    let text = "";
    let reasoning = "";
    let reasoningField: "reasoning_content" | "reasoning" | undefined;
    let finish: string | null = null;
    let usage: Usage | null = null;
    let extra: Record<string, unknown> | null = null;
    let done = false;
    const slots: CallSlot[] = [];
    const byIndex = new Map<number, CallSlot>();
    const slotFor = (part: { index?: unknown; id?: unknown }): CallSlot => {
      if (typeof part.index === "number") {
        let slot = byIndex.get(part.index);
        // A new id at a known index is a new call (some servers give every call index 0).
        if (!slot || (typeof part.id === "string" && part.id && slot.id && part.id !== slot.id)) {
          slot = { id: "", name: "", args: "", object: null, extra: null };
          byIndex.set(part.index, slot);
          slots.push(slot);
        }
        return slot;
      }
      // No index: a new id starts a new call; otherwise it continues the last one.
      const last = slots[slots.length - 1];
      if (last && (!part.id || part.id === last.id)) return last;
      const slot: CallSlot = { id: "", name: "", args: "", object: null, extra: null };
      slots.push(slot);
      return slot;
    };
    const readChoice = (choice: Record<string, unknown>): void => {
      const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>;
      const replyExtra = extraOf(delta, KNOWN_DELTA);
      if (replyExtra) extra = mergeExtra(extra, replyExtra);
      const said = textOf(delta.content);
      if (said) {
        text += said;
        handlers.onText?.(said);
      }
      for (const field of ["reasoning_content", "reasoning"] as const) {
        const r = delta[field];
        if (typeof r === "string" && r) {
          reasoning += r;
          reasoningField ??= field;
          handlers.onReasoning?.(r);
        }
      }
      const calls = delta.tool_calls;
      if (Array.isArray(calls)) {
        for (const part of calls as Record<string, unknown>[]) {
          const slot = slotFor(part);
          if (typeof part.id === "string" && part.id && !slot.id) slot.id = part.id;
          const fn = (part.function ?? {}) as Record<string, unknown>;
          const callExtra = extraOf(part, KNOWN_CALL);
          if (callExtra) slot.extra = mergeExtra(slot.extra, callExtra);
          const fnExtra = isObject(fn) ? extraOf(fn, KNOWN_FUNCTION) : null;
          if (fnExtra) slot.extra = mergeExtra(slot.extra, { function: fnExtra });
          if (typeof fn.name === "string" && fn.name && !slot.name) slot.name = fn.name;
          const args = fn.arguments;
          if (typeof args === "string") slot.args += args;
          else if (args && typeof args === "object") slot.object = { ...(slot.object ?? {}), ...(args as Record<string, unknown>) };
        }
      }
      if (typeof choice.finish_reason === "string" && choice.finish_reason) finish = choice.finish_reason;
    };
    const streamError = (raw: unknown): ProviderError => {
      const e = (raw && typeof raw === "object" ? raw : { message: String(raw) }) as Record<string, unknown>;
      const code = Number(e.code ?? e.status);
      const message = redact(String(e.message ?? JSON.stringify(raw)), secrets);
      if (code === 429 || /rate.?limit|too many requests/i.test(message)) return new ProviderError("rate_limit", `Stream error: ${message}`);
      if (isContextOverflow(message))
        return new ProviderError("context_overflow", `Stream error: ${message}`, { body: message, ...(code ? { status: code } : {}) });
      if (code >= 400 && code < 500 && code !== 408) return new ProviderError("bad_request", `Stream error: ${message}`, { status: code, body: message });
      return new ProviderError("server", `Stream error: ${message}`);
    };

    const result = await postStream(
      this.url(),
      {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        body: this.body(request, maxTokens),
        ...(request.signal ? { signal: request.signal } : {}),
        idleTimeoutMs: this.config.idleTimeoutMs,
        secrets,
      },
      (event) => {
        if (event.data === "[DONE]") {
          done = true;
          return;
        }
        let chunk: Record<string, unknown>;
        try {
          chunk = JSON.parse(event.data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (chunk.error) throw streamError(chunk.error);
        const u = openAIUsage(chunk.usage);
        if (u) usage = u;
        const choices = chunk.choices;
        if (Array.isArray(choices) && choices[0] && typeof choices[0] === "object") readChoice(choices[0] as Record<string, unknown>);
      },
    );
    if (result.json !== undefined) {
      const body = result.json as Record<string, unknown>;
      if (body.error) throw streamError(body.error);
      usage = openAIUsage(body.usage) ?? usage;
      const choices = body.choices;
      if (Array.isArray(choices) && choices[0] && typeof choices[0] === "object") readChoice(choices[0] as Record<string, unknown>);
      done = true;
    }
    if (finish === null && !done) {
      throw new ProviderError(
        "stream",
        `The response stopped before it was finished (no finish reason, ${text.length} characters of text, ${slots.length} tool calls).`,
      );
    }
    const toolCalls = slots
      .filter((s) => s.name || s.args || s.object)
      .map((s) => ({
        id: s.id || `call_${++this.ids}`,
        name: s.name,
        arguments: s.object && !s.args ? s.object : s.args,
        ...(s.extra ? { extra: s.extra } : {}),
      }));
    // Two calls with one id (some servers): each gets its own.
    const seen = new Set<string>();
    for (const call of toolCalls) {
      if (seen.has(call.id)) call.id = `${call.id}_${++this.ids}`;
      seen.add(call.id);
    }
    return {
      text,
      reasoning,
      thinking: [],
      toolCalls,
      finishReason: mapFinish(finish, toolCalls.length > 0),
      rawFinishReason: finish,
      usage,
      ...(reasoningField ? { reasoningField } : {}),
      ...(extra ? { extra } : {}),
    };
  }
}
