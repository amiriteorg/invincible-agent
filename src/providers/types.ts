import type { ToolSpec } from "../tools/registry.ts";

export interface ChatToolCall {
  id: string;
  name: string;
  /** JSON text (the canonical form once the call was read). */
  arguments: string;
  /**
   * Fields the provider sent with the call beyond its id, name and arguments, sent back with it unchanged: Gemini's
   * thought signature (`extra_content`), which Gemini 4 requires back. `function` holds those inside the call's function.
   */
  extra?: Record<string, unknown>;
}

/** An Anthropic thinking block, kept exactly as it came so it can be sent back. */
export interface ThinkingBlock {
  type: "thinking" | "redacted_thinking";
  thinking?: string;
  signature?: string;
  data?: string;
}

export type ChatMessage =
  | { role: "user"; content: string; images?: ImageBlock[] }
  | {
      role: "assistant";
      content: string;
      toolCalls?: ChatToolCall[];
      /** Reasoning the model returned (DeepSeek, Kimi, Qwen): sent back with tool calls when it came as `reasoning_content`. */
      reasoning?: string;
      reasoningField?: "reasoning_content" | "reasoning";
      /** Thinking blocks (Anthropic Messages): sent back unchanged. */
      thinking?: ThinkingBlock[];
      /** Fields the provider sent with the reply beyond its content, reasoning and calls (Chat Completions): sent back unchanged. */
      extra?: Record<string, unknown>;
    }
  | { role: "tool"; toolCallId: string; name: string; content: string; isError?: boolean; images?: ImageBlock[] };

/**
 * An image a tool showed (the read tool, for a model that takes images), sent after the result's text, or one the
 * person attached to a request (ACP), sent before its text.
 */
export interface ImageBlock {
  mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  /** The file, base64. */
  data: string;
  width: number;
  height: number;
}

export interface Usage {
  /** Input tokens not read from a cache. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  /** What the provider itself said the call cost (OpenRouter), in USD. */
  costUsd?: number;
}

export const emptyUsage = (): Usage => ({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 });

export function addUsage(a: Usage, b: Usage): Usage {
  const cost = a.costUsd !== undefined || b.costUsd !== undefined ? (a.costUsd ?? 0) + (b.costUsd ?? 0) : undefined;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningTokens: a.reasoningTokens + b.reasoningTokens,
    ...(cost !== undefined ? { costUsd: cost } : {}),
  };
}

/** All the input tokens of a call, cached or not: the size of the prompt. */
export const promptTokens = (u: Usage): number => u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;

export type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "refusal" | "context_overflow" | "unknown";

export interface ModelResponse {
  text: string;
  reasoning: string;
  thinking: ThinkingBlock[];
  toolCalls: { id: string; name: string; arguments: string | Record<string, unknown>; extra?: Record<string, unknown> }[];
  finishReason: FinishReason;
  /** The provider's own word for how it ended. */
  rawFinishReason: string | null;
  usage: Usage | null;
  /** The provider sent reasoning in the field `reasoning_content` (so it takes it back there). */
  reasoningField?: "reasoning_content" | "reasoning";
  /** Fields the reply carried beyond its content, reasoning and calls (see ChatMessage's `extra`). */
  extra?: Record<string, unknown>;
}

export interface ModelRequest {
  system: string;
  messages: readonly ChatMessage[];
  tools: readonly ToolSpec[];
  signal?: AbortSignal;
  /** When the run must end (epoch ms): retries don't wait past it. */
  deadline?: number;
  /** Another model is there to go on with: retried once, soon, and no more. */
  brief?: boolean;
}

export interface StreamHandlers {
  onText?(delta: string): void;
  onReasoning?(delta: string): void;
  /** A retry is about to wait `waitMs` after `reason`. */
  onRetry?(info: RetryInfo): void;
  /** The provider lowered max_tokens after the endpoint refused the larger value. */
  onNotice?(kind: string, message: string): void;
}

export interface RetryInfo {
  attempt: number;
  waitMs: number;
  reason: string;
  kind: ErrorKind;
  status?: number;
}

export interface Provider {
  readonly name: "openai" | "anthropic";
  readonly model: string;
  readonly baseUrl: string;
  /**
   * The endpoint binds a thinking block to the system prompt, the tools and every message before it, and refuses one
   * sent back after an edited prefix (Anthropic's API, and the clouds that host Claude): the session drops them when
   * it edits the history. Elsewhere they are kept: DeepSeek's Anthropic endpoint needs them back and checks no prefix,
   * and on an unknown host a refusal shows where a silent drop wouldn't.
   */
  readonly bindsThinking: boolean;
  complete(request: ModelRequest, handlers?: StreamHandlers): Promise<ModelResponse>;
}

export type ErrorKind = "rate_limit" | "server" | "network" | "stream" | "timeout" | "auth" | "bad_request" | "context_overflow" | "not_found" | "cancelled";

export class ProviderError extends Error {
  readonly kind: ErrorKind;
  readonly status: number | undefined;
  readonly retryable: boolean;
  /** How long the provider asked us to wait (Retry-After), uncapped. */
  readonly retryAfterMs: number | undefined;
  readonly body: string | undefined;

  constructor(kind: ErrorKind, message: string, options: { status?: number; retryable?: boolean; retryAfterMs?: number; body?: string } = {}) {
    super(message);
    this.name = "ProviderError";
    this.kind = kind;
    this.status = options.status;
    this.retryable = options.retryable ?? (kind === "rate_limit" || kind === "server" || kind === "network" || kind === "stream" || kind === "timeout");
    this.retryAfterMs = options.retryAfterMs;
    this.body = options.body;
  }
}
