/**
 * A conversation one endpoint's model wrote, made ready for another's. What a provider sent for itself alone doesn't
 * travel: thinking blocks are signed by their endpoint, `reasoning_content` is a field others refuse, and extra fields
 * (Gemini's thought signatures) mean nothing elsewhere. The words, the tool calls and their results stay as they are.
 */
import type { ChatMessage, ChatToolCall } from "./types.ts";

/**
 * Gemini 3 and later answer 400 to a function call without its thought signature; for a call another model made,
 * Google's page on them gives this one to send in its place (aistudio.google.com/docs/thought-signatures, read
 * 2026-12-28). It goes where Gemini's own come on this API, on a turn's first call, the one it checks.
 */
const UNSIGNED = { extra_content: { google: { thought_signature: "skip_thought_signature_validator" } } };
const isGemini = (baseUrl: string): boolean => URL.canParse(baseUrl) && /(^|\.)googleapis\.com$/.test(new URL(baseUrl).hostname);

/** An endpoint as a history remembers it: its URL and the API it speaks. */
export const endpointOf = (provider: { name: string; baseUrl: string }): string => `${provider.name} ${provider.baseUrl}`;

export function handOver(messages: ChatMessage[], to: { baseUrl: string }): void {
  const gemini = isGemini(to.baseUrl);
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    const calls = m.toolCalls?.map(
      ({ id, name, arguments: args }, k): ChatToolCall => ({ id, name, arguments: args, ...(gemini && k === 0 ? { extra: UNSIGNED } : {}) }),
    );
    messages[i] = { role: "assistant", content: m.content, ...(calls ? { toolCalls: calls } : {}) };
  }
}
