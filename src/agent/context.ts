/**
 * Keeping the conversation inside the model's window. Tokens are estimated from characters, at a ratio calibrated
 * against what the provider reports for each request. Near the limit, old tool outputs are dropped first (they are
 * most of the bulk and can be re-run); if that isn't enough, the model summarizes the older turns and the history
 * becomes the request, the summary and the latest turns.
 */
import type { ChatMessage, ImageBlock } from "../providers/types.ts";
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

/** Anthropic's high-resolution tier (Claude 4.7 and later): the longest side an image keeps, and the most it costs. */
const IMAGE_EDGE = 2576;
const IMAGE_TOKENS_MAX = 4784;

/**
 * The tokens an image costs: ⌈w/28⌉ × ⌈h/28⌉ once scaled down to fit 2576 px, at most 4784 (Anthropic's vision page,
 * high-resolution tier). Older Claude models cost less, and DeepSeek publishes no formula: over-counting only makes
 * compaction come early.
 */
export function imageTokens(width: number, height: number): number {
  const scale = Math.min(1, IMAGE_EDGE / Math.max(width, height, 1));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  return Math.min(IMAGE_TOKENS_MAX, Math.ceil(w / 28) * Math.ceil(h / 28));
}

/** An image's share of the window, in characters at the starting ratio: its tokens, never its base64. */
export const imageChars = (image: ImageBlock): number => Math.ceil(imageTokens(image.width, image.height) / 0.3);

const DROPPED_IMAGE = "[the image was dropped from the conversation to save context; read the file again to see it]";

/** In place of an image when the conversation goes to a model that isn't shown any. */
export const UNSEEN_IMAGE = "[an image was here; you can't be shown images]";

/**
 * Drops from the history the images of all but the latest `keep`, and of any past `maxBytes` of base64 in all, newest
 * kept first, with a note in their place: every request resends them, and APIs limit a request's size (128 MB on
 * Anthropic's, less on Bedrock, unknown on DeepSeek's). Returns how many were dropped.
 *
 * Nothing goes while no more than `holdUpTo` are held, within `maxBytes`: a drop edits the history, and every request
 * after it pays again for all that follows the edit, so images go in batches, down to `keep` at once.
 */
export function dropOldImages(messages: ChatMessage[], keep: number, maxBytes = Infinity, holdUpTo = keep, inPlace = DROPPED_IMAGE): number {
  let held = 0;
  let heldBytes = 0;
  for (const m of messages) {
    if ((m.role !== "tool" && m.role !== "user") || !m.images?.length) continue;
    held += m.images.length;
    heldBytes += m.images.reduce((n, image) => n + image.data.length, 0);
  }
  if (held <= holdUpTo && heldBytes <= maxBytes) return 0;
  let seen = 0;
  let bytes = 0;
  let dropped = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if ((m.role !== "tool" && m.role !== "user") || !m.images?.length) continue;
    const size = m.images.reduce((n, image) => n + image.data.length, 0);
    if (seen + m.images.length <= keep && bytes + size <= maxBytes) {
      seen += m.images.length;
      bytes += size;
      continue;
    }
    const { images, ...rest } = m;
    dropped += images.length;
    messages[i] = { ...rest, content: `${m.content}\n${inPlace}` };
  }
  return dropped;
}

export function messageChars(m: ChatMessage): number {
  if (m.role === "assistant") {
    let n = m.content.length + 20;
    for (const c of m.toolCalls ?? []) n += c.name.length + c.arguments.length + 40;
    if (m.toolCalls?.length && m.reasoning) n += m.reasoning.length;
    for (const t of m.thinking ?? []) n += (t.thinking?.length ?? 0) + (t.data?.length ?? 0);
    return n;
  }
  return m.content.length + 20 + (m.role === "tool" || m.role === "user" ? (m.images ?? []).reduce((n, image) => n + imageChars(image), 0) : 0);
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
    if (m.role === "tool" && m.images?.length) {
      const { images, ...rest } = m;
      saved += images.reduce((n, image) => n + imageChars(image), 0);
      messages[i] = { ...rest, content: `${m.content}\n${DROPPED_IMAGE}` };
      pruned++;
      continue;
    }
    if (m.role !== "tool" || m.content.length <= 600 || m.content.startsWith("[output removed")) continue;
    const note = `[output removed to save context: ${m.name} returned ${formatInt(m.content.length)} characters here; run it again if you need it]`;
    saved += m.content.length - note.length;
    messages[i] = { ...m, content: note };
    pruned++;
  }
  return { pruned, saved };
}

/** How the message an earlier compaction left (its requests and its summary) begins. */
export const COMPACTED = "[The conversation so far was compacted";

/**
 * How long a request (a user message: the task, a follow-up) may be and still be kept whole when the history is
 * compacted, in the summarizer's transcript and among the requests the compacted history quotes. A longer one is cut
 * in the middle.
 */
export const REQUEST_KEPT_CHARS = 16_000;

/**
 * The history as text for the summarizer, each part cut short, the whole at most `maxChars`. An earlier compaction's
 * message isn't cut on its own: its summary is the only record of what came before it. When the whole is over
 * `maxChars`, that message (the first, where compaction puts it) is kept whole if it fits, and the turns after it are
 * cut to what is left.
 */
export function renderTranscript(messages: readonly ChatMessage[], maxChars: number): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      const text = m.content.startsWith(COMPACTED) ? m.content : truncateMiddle(m.content, REQUEST_KEPT_CHARS).text;
      parts.push(`USER:\n${text}${m.images?.length ? `\n[${m.images.length === 1 ? "1 image attached" : `${m.images.length} images attached`}]` : ""}`);
    } else if (m.role === "assistant") {
      const lines: string[] = [];
      if (m.content.trim()) lines.push(`ASSISTANT:\n${truncateMiddle(m.content, 4000).text}`);
      for (const c of m.toolCalls ?? []) lines.push(`CALL ${c.name} ${truncateMiddle(c.arguments, 800).text}`);
      if (lines.length) parts.push(lines.join("\n"));
    } else {
      const images = m.images?.length ? `\n[${m.images.length === 1 ? "1 image" : `${m.images.length} images`}]` : "";
      parts.push(`RESULT of ${m.name}${m.isError ? " (error)" : ""}:\n${truncateMiddle(m.content, 2000).text}${images}`);
    }
  }
  const first = messages[0];
  if (first?.role === "user" && first.content.startsWith(COMPACTED) && parts.length > 1) {
    const left = maxChars - parts[0]!.length - 2;
    if (left > 0) return `${parts[0]}\n\n${truncateMiddle(parts.slice(1).join("\n\n"), left).text}`;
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
