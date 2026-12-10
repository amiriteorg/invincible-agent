/**
 * Anthropic Messages, streamed, with tools and prompt caching: Claude, and Anthropic-compatible endpoints such as
 * DeepSeek's /anthropic. Caching: breakpoints on the tools, the system prompt and the last two user turns, so each
 * request reads the previous one's prefix from the cache. The history is only ever appended to, and thinking blocks
 * go back exactly as they came (newer Claude models bind them to the conversation before them).
 */
import { adaptiveCall, joinUrl, mapFinish, tokenCount, withKeyRetry, type Adaptable, type ProviderConfig } from "./common.ts";
import { isContextOverflow, postStream, redact } from "./http.ts";
import { anthropicReasoning } from "./reasoning.ts";
import {
  ProviderError,
  type ChatMessage,
  type ModelRequest,
  type ModelResponse,
  type Provider,
  type StreamHandlers,
  type ThinkingBlock,
  type Usage,
} from "./types.ts";

type Block = Record<string, unknown> & { type: string };
interface AnthropicMessage {
  role: "user" | "assistant";
  content: Block[];
}

function objectOf(args: string): Record<string, unknown> {
  try {
    const value = JSON.parse(args) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // canonical arguments are always JSON; anything else goes back empty
  }
  return {};
}

export function toAnthropicMessages(messages: readonly ChatMessage[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  const push = (role: "user" | "assistant", blocks: Block[]): void => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === "user") {
      // A person's attached images come before the request's text, as Anthropic advises.
      const images = (m.images ?? []).map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } }) as Block);
      push("user", [...images, { type: "text", text: m.content.trim() ? m.content : "(empty)" }]);
    } else if (m.role === "tool") {
      const text = m.content || "(no output)";
      const content = m.images?.length
        ? [{ type: "text", text }, ...m.images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } }))]
        : text;
      push("user", [{ type: "tool_result", tool_use_id: m.toolCallId, content, ...(m.isError ? { is_error: true } : {}) }]);
    } else {
      const blocks: Block[] = (m.thinking ?? []).map((t) => ({ ...t }) as Block);
      if (m.content.trim()) blocks.push({ type: "text", text: m.content });
      for (const call of m.toolCalls ?? []) blocks.push({ type: "tool_use", id: call.id, name: call.name, input: objectOf(call.arguments) });
      if (!blocks.some((b) => b.type !== "thinking" && b.type !== "redacted_thinking")) blocks.push({ type: "text", text: "(no reply)" });
      push("assistant", blocks);
    }
  }
  // A user turn's tool results come first, its text after them.
  for (const m of out) {
    if (m.role === "user" && m.content.some((b) => b.type === "tool_result")) {
      m.content.sort((a, b) => Number(b.type === "tool_result") - Number(a.type === "tool_result"));
    }
  }
  return out;
}

/** Cache breakpoints on the last block of the last two user turns. */
function markCache(messages: AnthropicMessage[]): void {
  let marked = 0;
  for (let i = messages.length - 1; i >= 0 && marked < 2; i--) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    const last = m.content[m.content.length - 1];
    if (last) {
      last.cache_control = { type: "ephemeral" };
      marked++;
    }
  }
}

export function anthropicUsage(raw: unknown): Partial<Usage> | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const out: Partial<Usage> = {};
  const input = tokenCount(u.input_tokens);
  const read = tokenCount(u.cache_read_input_tokens);
  const write = tokenCount(u.cache_creation_input_tokens);
  const output = tokenCount(u.output_tokens);
  if (input !== null) out.inputTokens = input;
  if (read !== null) out.cacheReadTokens = read;
  if (write !== null) out.cacheWriteTokens = write;
  if (output !== null) out.outputTokens = output;
  return out;
}

interface OpenBlock {
  type: string;
  text: string;
  thinking: string;
  signature: string;
  data: string;
  id: string;
  name: string;
  json: string;
  input: unknown;
}

/** Hosts that bind thinking blocks to their prefix: Anthropic's API, and Claude on Bedrock, Vertex AI and Microsoft Foundry. */
export function bindsThinkingAt(host: string): boolean {
  return (
    host === "api.anthropic.com" ||
    /^bedrock-runtime(-fips)?\.[\w-]+\.amazonaws\.com$/.test(host) ||
    /(^|[.-])aiplatform\.googleapis\.com$/.test(host) ||
    /\.services\.ai\.azure\.com$/.test(host)
  );
}

export class AnthropicProvider implements Provider {
  readonly name = "anthropic" as const;
  readonly model: string;
  readonly baseUrl: string;
  private readonly config: ProviderConfig;
  private readonly state: Adaptable;
  private readonly official: boolean;
  readonly bindsThinking: boolean;

  constructor(config: ProviderConfig) {
    this.config = config;
    this.model = config.model;
    this.baseUrl = config.baseUrl;
    this.state = { maxTokens: config.maxOutputTokens, temperature: config.temperature, streamOptions: false };
    let host = "";
    try {
      host = new URL(config.baseUrl).hostname;
    } catch {
      // reported when the request is made
    }
    this.official = host === "api.anthropic.com";
    this.bindsThinking = bindsThinkingAt(host);
  }

  private url(): string {
    const base = this.baseUrl.replace(/\/+$/, "");
    if (/\/messages$/.test(base)) return base;
    return /\/v1$/.test(base) ? joinUrl(base, "messages") : joinUrl(base, "v1/messages");
  }

  private headers(key: string | undefined): Record<string, string> {
    const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
    if (key) {
      headers["x-api-key"] = key;
      // Anthropic-compatible endpoints elsewhere often want a bearer token instead.
      if (!this.official) headers.authorization = `Bearer ${key}`;
    }
    return headers;
  }

  private body(request: ModelRequest, maxTokens: number): Record<string, unknown> {
    const messages = toAnthropicMessages(request.messages);
    markCache(messages);
    const tools = request.tools.map((t, i, all) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(this.official ? { eager_input_streaming: true } : {}),
      ...(i === all.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
    }));
    return {
      model: this.model,
      max_tokens: maxTokens,
      stream: true,
      system: [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }],
      messages,
      ...(tools.length ? { tools } : {}),
      ...(this.state.temperature !== undefined ? { temperature: this.state.temperature } : {}),
      ...(this.config.reasoning ? anthropicReasoning(this.config.reasoning, this.model, maxTokens) : {}),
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
    const blocks = new Map<number, OpenBlock>();
    const order: number[] = [];
    let stop: string | null = null;
    let done = false;
    const usage: Usage = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 };
    let sawUsage = false;
    const addUsage = (raw: unknown): void => {
      const u = anthropicUsage(raw);
      if (!u) return;
      sawUsage = true;
      // message_delta carries running totals: the latest value of each wins.
      if (u.inputTokens !== undefined) usage.inputTokens = u.inputTokens;
      if (u.cacheReadTokens !== undefined) usage.cacheReadTokens = u.cacheReadTokens;
      if (u.cacheWriteTokens !== undefined) usage.cacheWriteTokens = u.cacheWriteTokens;
      if (u.outputTokens !== undefined) usage.outputTokens = u.outputTokens;
    };
    const open = (index: number, block: Record<string, unknown>): void => {
      const b: OpenBlock = {
        type: String(block.type ?? "text"),
        text: typeof block.text === "string" ? block.text : "",
        thinking: typeof block.thinking === "string" ? block.thinking : "",
        signature: typeof block.signature === "string" ? block.signature : "",
        data: typeof block.data === "string" ? block.data : "",
        id: typeof block.id === "string" ? block.id : "",
        name: typeof block.name === "string" ? block.name : "",
        json: "",
        input: block.input,
      };
      if (!blocks.has(index)) order.push(index);
      blocks.set(index, b);
      if (b.text) handlers.onText?.(b.text);
      if (b.thinking) handlers.onReasoning?.(b.thinking);
    };
    const errorOf = (raw: unknown): ProviderError => {
      const e = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const type = String(e.type ?? "");
      const message = redact(String(e.message ?? type ?? "stream error"), secrets);
      if (type === "overloaded_error" || type === "api_error") return new ProviderError("server", `Stream error (${type}): ${message}`);
      if (type === "rate_limit_error") return new ProviderError("rate_limit", `Stream error (${type}): ${message}`);
      if (type === "authentication_error" || type === "permission_error") return new ProviderError("auth", `Stream error (${type}): ${message}`);
      if (type === "invalid_request_error") {
        return new ProviderError(isContextOverflow(message) ? "context_overflow" : "bad_request", `Stream error (${type}): ${message}`, { body: message });
      }
      return new ProviderError("server", `Stream error: ${message}`);
    };
    const handle = (evt: Record<string, unknown>): void => {
      switch (evt.type) {
        case "message_start":
          addUsage((evt.message as Record<string, unknown> | undefined)?.usage);
          break;
        case "content_block_start":
          open(Number(evt.index ?? order.length), (evt.content_block ?? {}) as Record<string, unknown>);
          break;
        case "content_block_delta": {
          const index = Number(evt.index ?? order[order.length - 1] ?? 0);
          if (!blocks.has(index)) open(index, { type: "text" });
          const b = blocks.get(index)!;
          const d = (evt.delta ?? {}) as Record<string, unknown>;
          if (d.type === "text_delta" && typeof d.text === "string") {
            b.text += d.text;
            handlers.onText?.(d.text);
          } else if (d.type === "input_json_delta" && typeof d.partial_json === "string") b.json += d.partial_json;
          else if (d.type === "thinking_delta" && typeof d.thinking === "string") {
            b.thinking += d.thinking;
            handlers.onReasoning?.(d.thinking);
          } else if (d.type === "signature_delta" && typeof d.signature === "string") b.signature += d.signature;
          break;
        }
        case "message_delta":
          stop = String(((evt.delta ?? {}) as Record<string, unknown>).stop_reason ?? stop ?? "") || stop;
          addUsage(evt.usage);
          break;
        case "message_stop":
          done = true;
          break;
        case "error":
          throw errorOf(evt.error);
        default:
          break;
      }
    };
    const result = await postStream(
      this.url(),
      {
        headers: this.headers(key),
        body: this.body(request, maxTokens),
        ...(request.signal ? { signal: request.signal } : {}),
        idleTimeoutMs: this.config.idleTimeoutMs,
        secrets,
      },
      (event) => {
        let evt: Record<string, unknown>;
        try {
          evt = JSON.parse(event.data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (!evt.type && event.event) evt.type = event.event;
        handle(evt);
      },
    );
    if (result.json !== undefined) {
      // One JSON message (an endpoint that didn't stream).
      const msg = result.json as Record<string, unknown>;
      if (msg.type === "error") throw errorOf(msg.error);
      const content = Array.isArray(msg.content) ? (msg.content as Record<string, unknown>[]) : [];
      content.forEach((block, i) => {
        open(i, block);
        if (block.type === "tool_use") blocks.get(i)!.json = JSON.stringify(block.input ?? {});
      });
      stop = typeof msg.stop_reason === "string" ? msg.stop_reason : null;
      addUsage(msg.usage);
      done = true;
    }
    if (!done && stop === null) {
      throw new ProviderError("stream", "The response stopped before it was finished (no stop reason).");
    }
    let text = "";
    let reasoning = "";
    const thinking: ThinkingBlock[] = [];
    const toolCalls: ModelResponse["toolCalls"] = [];
    for (const index of order) {
      const b = blocks.get(index)!;
      if (b.type === "text") text += b.text;
      else if (b.type === "thinking") {
        reasoning += b.thinking;
        thinking.push({ type: "thinking", thinking: b.thinking, ...(b.signature ? { signature: b.signature } : {}) });
      } else if (b.type === "redacted_thinking") thinking.push({ type: "redacted_thinking", data: b.data });
      else if (b.type === "tool_use") {
        const args = b.json || (b.input && typeof b.input === "object" && Object.keys(b.input).length ? JSON.stringify(b.input) : "{}");
        toolCalls.push({ id: b.id || `toolu_${index}`, name: b.name, arguments: args });
      }
    }
    return {
      text,
      reasoning,
      thinking,
      toolCalls,
      finishReason: mapFinish(stop, toolCalls.length > 0),
      rawFinishReason: stop,
      usage: sawUsage ? usage : null,
    };
  }
}
