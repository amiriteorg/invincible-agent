/**
 * A scripted model on a local port: each request gets the next turn of the script, streamed as OpenAI-style
 * (`/chat/completions`) or Anthropic-style (`/v1/messages`) server-sent events. No network beyond 127.0.0.1.
 */
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeCall {
  id?: string;
  name: string;
  /** A JSON string (sent as is, malformed or not) or an object. */
  arguments: string | Record<string, unknown>;
  /** More fields on the call's first delta (OpenAI streams), as Gemini sends a thought signature in `extra_content`. */
  extra?: Record<string, unknown>;
}

export interface FakeTurn {
  /** More fields on the reply's first delta (OpenAI streams), beside its role. */
  extra?: Record<string, unknown>;
  text?: string;
  reasoning?: string;
  toolCalls?: FakeCall[];
  /** The finish (OpenAI) or stop (Anthropic) reason; by default tool_calls/tool_use when there are calls, else stop/end_turn. */
  finish?: string;
  /**
   * null: an OpenAI stream that sends no usage. Reasoning is a part of output (OpenAI streams only); written, tokens
   * written to the cache (Anthropic only).
   */
  usage?: { input: number; output: number; cached?: number; reasoning?: number; written?: number } | null;
  /** An error response instead of a stream. */
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  /** End the stream after this many events, without a finish reason. */
  dropAfter?: number;
  /** Send tool-call arguments as JSON objects (some endpoints do). */
  argsAsObject?: boolean;
  /** Leave out the tool-call index in deltas (some endpoints do). */
  noIndex?: boolean;
  /** Split text and arguments into pieces of this many characters. */
  chunk?: number;
  /** One JSON body instead of a stream. */
  json?: boolean;
  delayMs?: number;
  /** Answer only once this settles: the test lets the reply go when it chooses, with no clock. */
  holdUntil?: Promise<unknown>;
}

export interface RecordedRequest {
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

export type Script = FakeTurn | ((request: RecordedRequest, index: number) => FakeTurn);

export interface FakeModel {
  /** The base URL to give the agent. */
  url: string;
  requests: RecordedRequest[];
  /** Checks inside scripted turns that failed. */
  errors: Error[];
  close(): Promise<void>;
}

const pieces = (text: string, size: number | undefined): string[] => {
  if (!text) return [];
  if (!size) return [text];
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
};

function openAIEvents(turn: FakeTurn, n: number): string[] {
  const id = `chatcmpl-${n}`;
  const chunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
    JSON.stringify({ id, object: "chat.completion.chunk", model: "fake", choices: [{ index: 0, delta, finish_reason: finish }] });
  const events = [chunk({ role: "assistant", ...turn.extra })];
  for (const p of pieces(turn.reasoning ?? "", turn.chunk)) events.push(chunk({ reasoning_content: p }));
  for (const p of pieces(turn.text ?? "", turn.chunk)) events.push(chunk({ content: p }));
  (turn.toolCalls ?? []).forEach((call, i) => {
    const callId = call.id ?? `call_${n}_${i}`;
    const index = turn.noIndex ? {} : { index: i };
    if (turn.argsAsObject && typeof call.arguments === "object") {
      events.push(chunk({ tool_calls: [{ ...index, id: callId, type: "function", function: { name: call.name, arguments: call.arguments }, ...call.extra }] }));
      return;
    }
    const args = typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments);
    events.push(chunk({ tool_calls: [{ ...index, id: callId, type: "function", function: { name: call.name, arguments: "" }, ...call.extra }] }));
    for (const p of pieces(args, turn.chunk))
      events.push(chunk({ tool_calls: [{ ...index, ...(turn.noIndex ? { id: callId } : {}), function: { arguments: p } }] }));
  });
  const finish = turn.finish ?? (turn.toolCalls?.length ? "tool_calls" : "stop");
  events.push(chunk({}, finish));
  if (turn.usage !== null) {
    const u = turn.usage ?? { input: 1000, output: 50 };
    const reasoning = u.reasoning ? { completion_tokens_details: { reasoning_tokens: u.reasoning } } : {};
    events.push(
      JSON.stringify({
        id,
        object: "chat.completion.chunk",
        choices: [],
        usage: { prompt_tokens: u.input, completion_tokens: u.output, prompt_tokens_details: { cached_tokens: u.cached ?? 0 }, ...reasoning },
      }),
    );
  }
  events.push("[DONE]");
  return events.map((e) => `data: ${e}\n\n`);
}

function openAIJson(turn: FakeTurn, n: number): string {
  const u = turn.usage ?? { input: 1000, output: 50 };
  return JSON.stringify({
    id: `chatcmpl-${n}`,
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: turn.text ?? null,
          ...(turn.toolCalls?.length
            ? {
                tool_calls: turn.toolCalls.map((c, i) => ({
                  id: c.id ?? `call_${n}_${i}`,
                  type: "function",
                  function: { name: c.name, arguments: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments) },
                })),
              }
            : {}),
        },
        finish_reason: turn.finish ?? (turn.toolCalls?.length ? "tool_calls" : "stop"),
      },
    ],
    usage: { prompt_tokens: u.input, completion_tokens: u.output },
  });
}

function anthropicEvents(turn: FakeTurn, n: number): string[] {
  const u = turn.usage ?? { input: 1000, output: 50 };
  const events: [string, Record<string, unknown>][] = [];
  events.push([
    "message_start",
    {
      type: "message_start",
      message: {
        id: `msg_${n}`,
        type: "message",
        role: "assistant",
        model: "fake",
        content: [],
        stop_reason: null,
        usage: { input_tokens: u.input, output_tokens: 1, cache_read_input_tokens: u.cached ?? 0, cache_creation_input_tokens: u.written ?? 0 },
      },
    },
  ]);
  let index = 0;
  if (turn.reasoning) {
    events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } }]);
    for (const p of pieces(turn.reasoning, turn.chunk))
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: p } }]);
    events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature: `sig-${n}` } }]);
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
    index++;
  }
  if (turn.text) {
    events.push(["content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }]);
    for (const p of pieces(turn.text, turn.chunk))
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: p } }]);
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
    index++;
  }
  for (const [i, call] of (turn.toolCalls ?? []).entries()) {
    events.push([
      "content_block_start",
      { type: "content_block_start", index, content_block: { type: "tool_use", id: call.id ?? `toolu_${n}_${i}`, name: call.name, input: {} } },
    ]);
    const args = typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments);
    for (const p of pieces(args, turn.chunk))
      events.push(["content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: p } }]);
    events.push(["content_block_stop", { type: "content_block_stop", index }]);
    index++;
  }
  events.push([
    "message_delta",
    { type: "message_delta", delta: { stop_reason: turn.finish ?? (turn.toolCalls?.length ? "tool_use" : "end_turn") }, usage: { output_tokens: u.output } },
  ]);
  events.push(["message_stop", { type: "message_stop" }]);
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function startFakeModel(style: "openai" | "anthropic", script: Script[]): Promise<FakeModel> {
  const requests: RecordedRequest[] = [];
  const errors: Error[] = [];
  let next = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (d: string) => (raw += d));
    req.on("end", async () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // recorded as empty
      }
      const recorded: RecordedRequest = { path: req.url ?? "", headers: req.headers, body };
      requests.push(recorded);
      const index = next++;
      const step = script[index];
      if (!step) {
        res.writeHead(500, { "content-type": "application/json", "x-should-retry": "false" });
        res.end(JSON.stringify({ error: { message: `fake model: the script has no turn ${index + 1}` } }));
        return;
      }
      let turn: FakeTurn;
      try {
        turn = typeof step === "function" ? step(recorded, index) : step;
      } catch (error) {
        // A failed check inside a scripted turn: reported to the test, and the agent gets an error it won't retry.
        errors.push(error as Error);
        res.writeHead(500, { "content-type": "application/json", "x-should-retry": "false" });
        res.end(JSON.stringify({ error: { message: `fake model: turn ${index + 1} failed its check: ${(error as Error).message}` } }));
        return;
      }
      if (turn.delayMs) await new Promise((r) => setTimeout(r, turn.delayMs));
      if (turn.holdUntil) await turn.holdUntil;
      if (turn.status) {
        res.writeHead(turn.status, { "content-type": "application/json", ...turn.headers });
        res.end(turn.body ?? JSON.stringify({ error: { message: `fake error ${turn.status}` } }));
        return;
      }
      if (turn.json) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(style === "openai" ? openAIJson(turn, index) : "{}");
        return;
      }
      const events = style === "openai" ? openAIEvents(turn, index) : anthropicEvents(turn, index);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...turn.headers });
      res.flushHeaders();
      const upTo = turn.dropAfter ?? events.length;
      for (const event of events.slice(0, upTo)) res.write(event);
      if (turn.dropAfter !== undefined) {
        // The connection drops in the middle of the stream, once what was written has gone out.
        setTimeout(() => res.socket?.destroy(), 30);
        return;
      }
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: style === "openai" ? `http://127.0.0.1:${port}/v1` : `http://127.0.0.1:${port}`,
    requests,
    errors,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The messages of a recorded OpenAI-style request. */
export const openAIMessages = (r: RecordedRequest): { role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }[] =>
  (r.body.messages ?? []) as { role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }[];

/** The last tool result an OpenAI-style request carries. */
export function lastToolResult(r: RecordedRequest): string {
  const tools = openAIMessages(r).filter((m) => m.role === "tool");
  return String(tools[tools.length - 1]?.content ?? "");
}
