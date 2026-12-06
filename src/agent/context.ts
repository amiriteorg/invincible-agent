/**
 * Keeping the conversation inside the model's window. Tokens are estimated from characters, at a ratio calibrated
 * against what the provider reports for each request. Near the limit, old tool outputs are dropped first (they are
 * most of the bulk and can be re-run); if that isn't enough, the model summarizes the older turns and the history
 * becomes the request, the summary and the latest turns.
 */
import type { ChatMessage } from "../providers/types.ts";
import { formatInt, truncateMiddle } from "../util/text.ts";

export class TokenEstimator {
  /** Tokens per character; code and English run at about 3 to 4 characters a token. */
  private ratio = 0.3;

  tokens(chars: number): number {
    return Math.ceil(chars * this.ratio);
  }

  chars(tokens: number): number {
    return Math.floor(tokens / this.ratio);
  }

  /** A request of `chars` characters was `tokens` tokens. */
  observe(chars: number, tokens: number): void {
    if (chars < 2000 || tokens <= 0) return;
    const seen = tokens / chars;
    this.ratio = Math.min(0.7, Math.max(0.15, this.ratio * 0.5 + seen * 0.5));
  }
}

export function messageChars(m: ChatMessage): number {
  if (m.role === "assistant") {
    let n = m.content.length + 20;
    for (const c of m.toolCalls ?? []) n += c.name.length + c.arguments.length + 40;
    if (m.toolCalls?.length && m.reasoning) n += m.reasoning.length;
    for (const t of m.thinking ?? []) n += (t.thinking?.length ?? 0) + (t.data?.length ?? 0);
    return n;
  }
  return m.content.length + 20;
}

export const historyChars = (messages: readonly ChatMessage[]): number => messages.reduce((n, m) => n + messageChars(m), 0);

/**
 * Replaces the content of tool results older than the last `keep` with a note, where it is long. Returns how many
 * were dropped and the characters saved.
 */
export function pruneToolResults(messages: ChatMessage[], keep: number): { pruned: number; saved: number } {
  const toolIndexes = messages.flatMap((m, i) => (m.role === "tool" ? [i] : []));
  const old = toolIndexes.slice(0, Math.max(0, toolIndexes.length - keep));
  let pruned = 0;
  let saved = 0;
  for (const i of old) {
    const m = messages[i]!;
    if (m.role !== "tool" || m.content.length <= 600 || m.content.startsWith("[output removed")) continue;
    const note = `[output removed to save context: ${m.name} returned ${formatInt(m.content.length)} characters here; run it again if you need it]`;
    saved += m.content.length - note.length;
    messages[i] = { ...m, content: note };
    pruned++;
  }
  return { pruned, saved };
}

/** The history as text for the summarizer, each part cut short, the whole at most `maxChars`. */
export function renderTranscript(messages: readonly ChatMessage[], maxChars: number): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "user") parts.push(`USER:\n${truncateMiddle(m.content, 6000).text}`);
    else if (m.role === "assistant") {
      const lines: string[] = [];
      if (m.content.trim()) lines.push(`ASSISTANT:\n${truncateMiddle(m.content, 4000).text}`);
      for (const c of m.toolCalls ?? []) lines.push(`CALL ${c.name} ${truncateMiddle(c.arguments, 800).text}`);
      if (lines.length) parts.push(lines.join("\n"));
    } else {
      parts.push(`RESULT of ${m.name}${m.isError ? " (error)" : ""}:\n${truncateMiddle(m.content, 2000).text}`);
    }
  }
  return truncateMiddle(parts.join("\n\n"), maxChars).text;
}

/**
 * Where the latest turns to keep verbatim begin: an assistant message (so no tool result is cut from its call), with
 * at most `maxChars` from there to the end, and never the first message. -1 if even the last turn is larger.
 */
export function keepFrom(messages: readonly ChatMessage[], maxChars: number): number {
  let total = 0;
  let start = -1;
  for (let i = messages.length - 1; i >= 1; i--) {
    total += messageChars(messages[i]!);
    if (total > maxChars) break;
    if (messages[i]!.role === "assistant") start = i;
  }
  return start;
}

/** Leaked special tokens, by themselves. */
const SPECIAL_TOKENS = /<\|[^|>]{1,40}\|>|<｜[^｜>]{1,40}｜>|<\/?s>|\[\/?INST\]|<\/?think>/g;

/**
 * A reply that is no use as text: only leaked special tokens, mostly replacement characters, or the same short
 * stretch repeated over and over (a degenerate sampling loop).
 */
export function isGarbled(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (!t.replace(SPECIAL_TOKENS, "").trim()) return true;
  const bad = (t.match(/�/g) ?? []).length;
  if (bad > 20 && bad > t.length * 0.2) return true;
  if (t.length >= 1200) {
    const tail = t.slice(-1200);
    for (let period = 1; period <= 60; period++) {
      const unit = tail.slice(-period);
      if (unit.trim() && unit.repeat(Math.ceil(1200 / period)).slice(-1200) === tail) return true;
    }
  }
  return false;
}
