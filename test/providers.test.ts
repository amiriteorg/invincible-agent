/**
 * The two providers against the scripted model, one call at a time: what they send, and what they make of what comes
 * back.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AnthropicProvider, toAnthropicMessages } from "../src/providers/anthropic.ts";
import type { ProviderConfig } from "../src/providers/common.ts";
import { lowerMaxTokens, fittingMaxTokens, redact, retryAfterMs } from "../src/providers/http.ts";
import { costOf, modelInfo, priceFromEnv } from "../src/providers/models.ts";
import { OpenAIProvider, openAIUsage, toOpenAIMessages } from "../src/providers/openai.ts";
import { ProviderError, type ChatMessage, type ModelRequest } from "../src/providers/types.ts";
import { startFakeModel, type FakeTurn, type RecordedRequest } from "./helpers/fake-model.ts";

const config = (url: string, extra: Partial<ProviderConfig> = {}): ProviderConfig => ({
  model: "fake",
  baseUrl: url,
  apiKey: "sk-provider-test-key-123456",
  maxOutputTokens: 4096,
  retry: { maxAttempts: 3, baseDelayMs: 5, maxDelayMs: 20, maxTotalWaitMs: 1000 },
  idleTimeoutMs: 5000,
  ...extra,
});
const request = (messages: ChatMessage[] = [{ role: "user", content: "hi" }]): ModelRequest => ({
  system: "sys",
  messages,
  tools: [{ name: "bash", description: "run", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }],
});

describe("OpenAI-compatible provider", () => {
  it("streams text, reasoning and tool calls, and reads usage", async () => {
    const model = await startFakeModel("openai", [
      {
        reasoning: "think",
        text: "Hello there",
        toolCalls: [
          { id: "c1", name: "bash", arguments: { command: "ls" } },
          { name: "bash", arguments: '{"command": "pwd"}' },
        ],
        chunk: 2,
        usage: { input: 500, output: 20, cached: 400 },
      },
    ]);
    try {
      const deltas: string[] = [];
      const thoughts: string[] = [];
      const r = await new OpenAIProvider(config(model.url)).complete(request(), { onText: (d) => deltas.push(d), onReasoning: (d) => thoughts.push(d) });
      assert.equal(r.text, "Hello there");
      assert.equal(deltas.join(""), "Hello there");
      assert.ok(deltas.length > 1, "streamed in pieces");
      assert.equal(r.reasoning, "think");
      assert.equal(r.reasoningField, "reasoning_content");
      assert.deepEqual(r.toolCalls, [
        { id: "c1", name: "bash", arguments: '{"command":"ls"}' },
        { id: "call_0_1", name: "bash", arguments: '{"command": "pwd"}' },
      ]);
      assert.equal(r.finishReason, "tool_calls");
      assert.deepEqual(r.usage, { inputTokens: 100, cacheReadTokens: 400, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0 });
      const body = model.requests[0]!.body;
      assert.equal(model.requests[0]!.path, "/v1/chat/completions");
      assert.equal(body.stream, true);
      assert.deepEqual(body.stream_options, { include_usage: true });
      assert.equal(body.max_tokens, 4096);
      assert.equal("temperature" in body, false);
    } finally {
      await model.close();
    }
  });

  it("sends DeepSeek's thinking toggle and reasoning_effort when asked, and neither when not", async () => {
    const model = await startFakeModel("openai", [{ text: "a" }, { text: "b" }]);
    try {
      await new OpenAIProvider(config(model.url)).complete(request());
      await new OpenAIProvider(config(model.url, { reasoning: { thinking: "off", effort: "high", budgetTokens: null } })).complete(request());
      const [plain, set] = model.requests.map((q) => q.body);
      assert.equal("thinking" in plain!, false);
      assert.equal("reasoning_effort" in plain!, false);
      assert.deepEqual(set!.thinking, { type: "disabled" });
      assert.equal(set!.reasoning_effort, "high");
    } finally {
      await model.close();
    }
  });

  it("reads deltas without an index, and arguments sent as objects", async () => {
    const model = await startFakeModel("openai", [
      {
        noIndex: true,
        chunk: 3,
        toolCalls: [
          { id: "a", name: "bash", arguments: { command: "one" } },
          { id: "b", name: "bash", arguments: { command: "two" } },
        ],
      },
      { argsAsObject: true, toolCalls: [{ id: "o", name: "bash", arguments: { command: "obj" } }] },
    ]);
    try {
      const p = new OpenAIProvider(config(model.url));
      const r1 = await p.complete(request());
      assert.deepEqual(
        r1.toolCalls.map((c) => [c.id, c.arguments]),
        [
          ["a", '{"command":"one"}'],
          ["b", '{"command":"two"}'],
        ],
      );
      const r2 = await p.complete(request());
      assert.deepEqual(r2.toolCalls[0]!.arguments, { command: "obj" });
    } finally {
      await model.close();
    }
  });

  it("takes a plain JSON reply from an endpoint that doesn't stream", async () => {
    const model = await startFakeModel("openai", [{ json: true, text: "not streamed", toolCalls: [{ name: "bash", arguments: { command: "x" } }] }]);
    try {
      const r = await new OpenAIProvider(config(model.url)).complete(request());
      assert.equal(r.text, "not streamed");
      assert.equal(r.toolCalls.length, 1);
    } finally {
      await model.close();
    }
  });

  it("adapts to an endpoint that refuses stream_options, a temperature, or a max_tokens", async () => {
    const model = await startFakeModel("openai", [
      { status: 400, body: '{"error":{"message":"Unrecognized request argument: stream_options"}}' },
      { status: 400, body: '{"error":{"message":"temperature is not supported for this model"}}' },
      { status: 400, body: '{"error":{"message":"max_tokens: 4096 > 2048, which is the maximum allowed"}}' },
      { text: "fine" },
    ]);
    try {
      const notices: string[] = [];
      const r = await new OpenAIProvider(config(model.url, { temperature: 0.2 })).complete(request(), { onNotice: (k) => notices.push(k) });
      assert.equal(r.text, "fine");
      assert.deepEqual(notices, ["request_adapted", "request_adapted", "max_tokens_reduced"]);
      const last = model.requests[3]!.body;
      assert.equal("stream_options" in last, false);
      assert.equal("temperature" in last, false);
      assert.equal(last.max_tokens, 2048);
    } finally {
      await model.close();
    }
  });

  it("says a prompt is too long as a context overflow, and fits max_tokens into a vLLM window", async () => {
    const model = await startFakeModel("openai", [
      {
        status: 400,
        body: '{"error":{"message":"This model\'s maximum context length is 32768 tokens. However, you requested 34000 tokens (30000 in the messages, 4000 in the completion)."}}',
      },
      (req) => {
        assert.equal(req.body.max_tokens, 2704);
        return { text: "fits" };
      },
      { status: 400, body: '{"error":{"message":"Prompt is too long: 250000 tokens > 200000 maximum"}}' },
    ]);
    try {
      const p = new OpenAIProvider(config(model.url));
      assert.equal((await p.complete(request())).text, "fits");
      await assert.rejects(p.complete(request()), (e: unknown) => e instanceof ProviderError && e.kind === "context_overflow" && !e.retryable);
    } finally {
      await model.close();
    }
  });

  it("reads a context overflow sent inside a 200 stream as one", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"error":{"code":400,"message":"This endpoint\'s maximum context length is 131072 tokens. Please reduce the length of the messages."}}\n\n',
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      await assert.rejects(new OpenAIProvider(config(url)).complete(request()), (e: unknown) => e instanceof ProviderError && e.kind === "context_overflow");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("keeps parallel calls apart when a server gives them all index 0", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.end(
        chunk({ tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "read", arguments: '{"path":"x"}' } }] }) +
          chunk({ tool_calls: [{ index: 0, id: "b", type: "function", function: { name: "read", arguments: '{"path":"y"}' } }] }) +
          chunk({}, "tool_calls") +
          "data: [DONE]\n\n",
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const r = await new OpenAIProvider(config(url)).complete(request());
      assert.deepEqual(
        r.toolCalls.map((c) => [c.id, c.arguments]),
        [
          ["a", '{"path":"x"}'],
          ["b", '{"path":"y"}'],
        ],
      );
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("never shows the key in an error", async () => {
    const model = await startFakeModel("openai", [{ status: 401, body: '{"error":{"message":"Incorrect API key provided: sk-provider-test-key-123456"}}' }]);
    try {
      await assert.rejects(
        new OpenAIProvider(config(model.url)).complete(request()),
        (e: unknown) =>
          e instanceof ProviderError && e.kind === "auth" && !e.message.includes("sk-provider-test-key-123456") && e.message.includes("[redacted]"),
      );
    } finally {
      await model.close();
    }
  });

  it("gives up on a stalled stream and retries it", async () => {
    let calls = 0;
    const server = createServer((_req, res) => {
      calls++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      if (calls === 1) {
        res.write('data: {"choices":[{"index":0,"delta":{"content":"par"}}]}\n\n');
        return; // and then nothing
      }
      res.end('data: {"choices":[{"index":0,"delta":{"content":"whole"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const kinds: string[] = [];
      const r = await new OpenAIProvider(config(url, { idleTimeoutMs: 300 })).complete(request(), { onRetry: (i) => kinds.push(i.kind) });
      assert.equal(r.text, "whole");
      assert.deepEqual(kinds, ["timeout"]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("sends history the way Chat Completions wants it", () => {
    const messages = toOpenAIMessages("sys", [
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "",
        reasoning: "r",
        reasoningField: "reasoning_content",
        toolCalls: [{ id: "c1", name: "bash", arguments: '{"command":"ls"}' }],
      },
      { role: "tool", toolCallId: "c1", name: "bash", content: "" },
      { role: "assistant", content: "done", reasoning: "r2", reasoningField: "reasoning_content" },
    ]);
    assert.deepEqual(messages, [
      { role: "system", content: "sys" },
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: null,
        reasoning_content: "r",
        tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "(no output)" },
      // Its reasoning too, though it called no tool: DeepSeek's docs want it back on every turn when tools are sent.
      { role: "assistant", content: "done", reasoning_content: "r2" },
    ]);
  });

  it("sends the images a person attached to a request as image parts before its text", () => {
    const image = { mediaType: "image/png" as const, data: "iVBORw0K", width: 2, height: 2 };
    const messages = toOpenAIMessages("sys", [{ role: "user", content: "what's in it?", images: [image] }]);
    assert.deepEqual(messages[1], {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0K" } },
        { type: "text", text: "what's in it?" },
      ],
    });
    assert.deepEqual(
      toOpenAIMessages("sys", [{ role: "user", content: "plain" }])[1],
      { role: "user", content: "plain" },
      "a request without images: plain text, as before",
    );
  });

  it("sends a tool result's images as image parts after its text", () => {
    const image = { mediaType: "image/png" as const, data: "iVBORw0K", width: 2, height: 2 };
    const messages = toOpenAIMessages("sys", [
      { role: "user", content: "look" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", arguments: '{"path":"a.png"}' }] },
      { role: "tool", toolCallId: "c1", name: "read", content: "a.png: a 2×2 PNG image", images: [image] },
    ]);
    assert.deepEqual(messages[3], {
      role: "tool",
      tool_call_id: "c1",
      content: [
        { type: "text", text: "a.png: a 2×2 PNG image" },
        { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0K" } },
      ],
    });
  });

  it("reads usage in its several dialects", () => {
    assert.deepEqual(openAIUsage({ prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 60 }), {
      inputTokens: 40,
      cacheReadTokens: 60,
      cacheWriteTokens: 0,
      outputTokens: 10,
      reasoningTokens: 0,
    });
    assert.deepEqual(openAIUsage({ prompt_tokens: 100, completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 4 }, cost: 0.0012 }), {
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 10,
      reasoningTokens: 4,
      costUsd: 0.0012,
    });
    assert.equal(openAIUsage({}), null);
  });
});

describe("Anthropic provider", () => {
  it("streams thinking, text and tool use, and reads usage", async () => {
    const model = await startFakeModel("anthropic", [
      {
        reasoning: "hmm",
        text: "Doing it",
        toolCalls: [{ id: "t1", name: "bash", arguments: { command: "ls" } }],
        chunk: 2,
        usage: { input: 50, output: 9, cached: 900 },
      },
    ]);
    try {
      const r = await new AnthropicProvider(config(model.url)).complete(request());
      assert.equal(r.text, "Doing it");
      assert.equal(r.reasoning, "hmm");
      assert.deepEqual(r.thinking, [{ type: "thinking", thinking: "hmm", signature: "sig-0" }]);
      assert.deepEqual(r.toolCalls, [{ id: "t1", name: "bash", arguments: '{"command":"ls"}' }]);
      assert.equal(r.finishReason, "tool_calls");
      assert.deepEqual(r.usage, { inputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 9, reasoningTokens: 0 });
      const req = model.requests[0]!;
      assert.equal(req.path, "/v1/messages");
      assert.equal(req.headers["x-api-key"], "sk-provider-test-key-123456");
      assert.equal(req.headers.authorization, "Bearer sk-provider-test-key-123456", "a compatible endpoint also gets a bearer token");
      const tools = req.body.tools as { name: string; cache_control?: unknown; input_schema: unknown }[];
      assert.ok(tools.at(-1)!.cache_control);
      assert.equal(req.body.max_tokens, 4096);
    } finally {
      await model.close();
    }
  });

  it("sends thinking and effort the way each model takes them, and neither when not asked", async () => {
    const model = await startFakeModel("anthropic", [{ text: "a" }, { text: "b" }, { text: "c" }, { text: "d" }]);
    try {
      const ask = (model_: string, reasoning?: { thinking: "on" | "off" | null; effort: "max" | null; budgetTokens: number | null }) =>
        new AnthropicProvider(config(model.url, { model: model_, ...(reasoning ? { reasoning } : {}) })).complete(request());
      await ask("claude-opus-5-5");
      await ask("claude-haiku-4-5", { thinking: null, effort: null, budgetTokens: 2048 });
      await ask("claude-opus-5-5", { thinking: null, effort: "max", budgetTokens: null });
      await ask("claude-sonnet-5-5", { thinking: "off", effort: null, budgetTokens: null });
      const [plain, budget, effort, off] = model.requests.map((q) => q.body);
      assert.equal("thinking" in plain!, false);
      assert.equal("output_config" in plain!, false);
      assert.deepEqual(budget!.thinking, { type: "enabled", budget_tokens: 2048 });
      assert.deepEqual(effort!.output_config, { effort: "max" });
      assert.equal("thinking" in effort!, false);
      assert.deepEqual(off!.thinking, { type: "between_tools" });
    } finally {
      await model.close();
    }
  });

  it("keeps the base URL's /anthropic path (DeepSeek's endpoint)", async () => {
    const model = await startFakeModel("anthropic", [{ text: "ok" }]);
    try {
      await new AnthropicProvider(config(`${model.url}/anthropic`)).complete(request());
      assert.equal(model.requests[0]!.path, "/anthropic/v1/messages");
    } finally {
      await model.close();
    }
  });

  it("sends history in alternating turns, tool results first, thinking unchanged", () => {
    const out = toAnthropicMessages([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "",
        thinking: [{ type: "thinking", thinking: "t", signature: "s" }],
        toolCalls: [
          { id: "a", name: "bash", arguments: '{"command":"ls"}' },
          { id: "b", name: "bash", arguments: "{}" },
        ],
      },
      { role: "tool", toolCallId: "a", name: "bash", content: "x", isError: true },
      { role: "tool", toolCallId: "b", name: "bash", content: "y" },
      { role: "user", content: "[nudge]" },
    ]);
    assert.equal(out.length, 3);
    assert.deepEqual(out[1]!.content, [
      { type: "thinking", thinking: "t", signature: "s" },
      { type: "tool_use", id: "a", name: "bash", input: { command: "ls" } },
      { type: "tool_use", id: "b", name: "bash", input: {} },
    ]);
    assert.deepEqual(
      out[2]!.content.map((b) => b.type),
      ["tool_result", "tool_result", "text"],
    );
    assert.equal(out[2]!.content[0]!.is_error, true);
  });

  it("says whether its endpoint binds thinking blocks to what comes before them", () => {
    // Anthropic's API and the clouds that host Claude refuse a block sent back after an edited prefix; DeepSeek's
    // endpoint needs them back and checks no prefix; an unknown host keeps them (a refusal shows, a silent drop doesn't).
    const at = (baseUrl: string) => new AnthropicProvider(config(baseUrl)).bindsThinking;
    assert.equal(at("https://api.anthropic.com"), true);
    assert.equal(at("https://bedrock-runtime.us-east-1.amazonaws.com"), true);
    assert.equal(at("https://us-east5-aiplatform.googleapis.com/v1/projects/p/locations/us-east5/publishers/anthropic/models/m:streamRawPredict"), true);
    assert.equal(at("https://my-resource.services.ai.azure.com/anthropic"), true);
    assert.equal(at("https://api.deepseek.com/anthropic"), false);
    assert.equal(at("https://llm.example.com/v1"), false);
    assert.equal(new OpenAIProvider(config("https://api.deepseek.com")).bindsThinking, false, "Chat Completions sends no thinking blocks");
  });

  it("sends the images a person attached to a request as image blocks before its text", () => {
    const out = toAnthropicMessages([{ role: "user", content: "what's in it?", images: [{ mediaType: "image/jpeg", data: "/9j/4AAQ", width: 2, height: 2 }] }]);
    assert.deepEqual(out[0]!.content, [
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQ" } },
      { type: "text", text: "what's in it?" },
    ]);
  });

  it("sends a tool result's images as image blocks inside it, after its text", () => {
    const out = toAnthropicMessages([
      { role: "user", content: "look" },
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "read", arguments: '{"path":"a.jpg"}' }] },
      {
        role: "tool",
        toolCallId: "a",
        name: "read",
        content: "a.jpg: a 2×2 JPEG image",
        images: [{ mediaType: "image/jpeg", data: "/9j/4AAQ", width: 2, height: 2 }],
      },
    ]);
    assert.deepEqual(out[2]!.content, [
      {
        type: "tool_result",
        tool_use_id: "a",
        content: [
          { type: "text", text: "a.jpg: a 2×2 JPEG image" },
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQ" } },
        ],
      },
    ]);
  });

  it("reads a prompt too long, sent inside the stream, as a context overflow", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'event: error\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}\n\n',
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await assert.rejects(new AnthropicProvider(config(url)).complete(request()), (e: unknown) => e instanceof ProviderError && e.kind === "context_overflow");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("retries an overloaded error sent inside the stream", async () => {
    let calls = 0;
    const server = createServer((_req, res) => {
      calls++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (calls === 1) {
        res.end('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n');
        return;
      }
      res.end(
        [
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"back"}}',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
          'event: message_stop\ndata: {"type":"message_stop"}',
          "",
        ].join("\n\n"),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const kinds: string[] = [];
      const r = await new AnthropicProvider(config(url)).complete(request(), { onRetry: (i) => kinds.push(i.kind) });
      assert.equal(r.text, "back");
      assert.deepEqual(kinds, ["server"]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("a key kept in a file (apiKeyFile)", () => {
  const make = (style: "openai" | "anthropic", c: ProviderConfig) => (style === "openai" ? new OpenAIProvider(c) : new AnthropicProvider(c));
  const keySent = (style: "openai" | "anthropic", headers: Record<string, unknown>) => (style === "openai" ? headers.authorization : headers["x-api-key"]);

  for (const style of ["openai", "anthropic"] as const) {
    it(`${style}: is read at each request, so a key changed in the file is sent from the next request on`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "ia-key-file-"));
      const file = join(dir, "token");
      writeFileSync(file, "first-key-0123456789\n");
      const model = await startFakeModel(style, [{ text: "one" }, { text: "two" }]);
      try {
        const p = make(style, config(model.url, { apiKey: undefined, apiKeyFile: file }));
        await p.complete(request());
        writeFileSync(file, "  second-key-0123456789 \n");
        await p.complete(request());
        const bearer = style === "openai" ? "Bearer " : "";
        assert.deepEqual(
          model.requests.map((r) => keySent(style, r.headers)),
          [`${bearer}first-key-0123456789`, `${bearer}second-key-0123456789`],
        );
      } finally {
        await model.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("is read again for a retry: a request that failed while the key changed is retried with the new key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-key-file-"));
    const file = join(dir, "token");
    writeFileSync(file, "first-key-0123456789\n");
    const model = await startFakeModel("openai", [
      () => {
        // The metering proxy restarts: this request fails, and its new token is in the file by the retry.
        writeFileSync(file, "second-key-0123456789\n");
        return { status: 503 };
      },
      { text: "back" },
    ]);
    try {
      const r = await new OpenAIProvider(config(model.url, { apiKey: undefined, apiKeyFile: file })).complete(request());
      assert.equal(r.text, "back");
      assert.deepEqual(
        model.requests.map((q) => q.headers.authorization),
        ["Bearer first-key-0123456789", "Bearer second-key-0123456789"],
      );
    } finally {
      await model.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const style of ["openai", "anthropic"] as const) {
    it(`${style}: sends a request refused for its key (401, 403) once more, when the key file holds another key by then`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "ia-key-file-"));
      const file = join(dir, "token");
      writeFileSync(file, "first-key-0123456789\n");
      const sent = (r: RecordedRequest) => String(keySent(style, r.headers)).replace(/^Bearer /, "");
      // The endpoint knows only the new key: the proxy restarted, and its token reached the file after this request left.
      const refuses =
        (status: number) =>
        (r: RecordedRequest): FakeTurn => {
          if (sent(r) === "second-key-0123456789") return { text: "in" };
          writeFileSync(file, "second-key-0123456789\n");
          return { status, body: "unknown token" };
        };
      const model = await startFakeModel(style, [refuses(401), refuses(401), refuses(403), refuses(403)]);
      try {
        const retries: string[] = [];
        const p = make(style, config(model.url, { apiKey: undefined, apiKeyFile: file }));
        assert.equal((await p.complete(request(), { onRetry: (i) => retries.push(`${i.kind} ${i.status}`) })).text, "in");
        writeFileSync(file, "first-key-0123456789\n");
        assert.equal((await p.complete(request(), { onRetry: (i) => retries.push(`${i.kind} ${i.status}`) })).text, "in", "a 403 too");
        assert.deepEqual(model.requests.map(sent), ["first-key-0123456789", "second-key-0123456789", "first-key-0123456789", "second-key-0123456789"]);
        assert.deepEqual(retries, ["auth 401", "auth 403"], "each said, as a retry");
      } finally {
        await model.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("doesn't send a refused request again while the key file holds the key it was sent with, and sends it again once at most", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-key-file-"));
    const file = join(dir, "token");
    writeFileSync(file, "first-key-0123456789\n");
    let n = 0;
    // Every key refused; the second time, the file changes again before the refusal.
    const model = await startFakeModel(
      "openai",
      Array.from({ length: 4 }, () => () => {
        n++;
        if (n >= 2) writeFileSync(file, `key-${n}-0123456789\n`);
        return { status: 401, body: "unknown token" };
      }),
    );
    try {
      const p = new OpenAIProvider(config(model.url, { apiKey: undefined, apiKeyFile: file }));
      await assert.rejects(p.complete(request()), (e: unknown) => e instanceof ProviderError && e.status === 401);
      assert.equal(model.requests.length, 1, "the file's key unchanged: not sent again");
      await assert.rejects(p.complete(request()), (e: unknown) => e instanceof ProviderError && e.status === 401);
      assert.equal(model.requests.length, 3, "changed: sent again once, not again after a second refusal");
      assert.deepEqual(
        model.requests.map((r) => r.headers.authorization),
        ["Bearer first-key-0123456789", "Bearer first-key-0123456789", "Bearer key-2-0123456789"],
      );
    } finally {
      await model.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never sends a key given by a variable again, refused or not", async () => {
    const model = await startFakeModel("openai", [{ status: 401, body: "no" }, { text: "unreached" }]);
    try {
      await assert.rejects(new OpenAIProvider(config(model.url)).complete(request()), (e: unknown) => e instanceof ProviderError && e.status === 401);
      assert.equal(model.requests.length, 1);
    } finally {
      await model.close();
    }
  });

  it("fails a request whose key file can't be read, naming the file and never a key, and sends nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-key-file-"));
    const file = join(dir, "token");
    writeFileSync(file, "first-key-0123456789\n");
    const model = await startFakeModel("openai", [{ text: "one" }, { text: "two" }]);
    try {
      const p = new OpenAIProvider(config(model.url, { apiKey: undefined, apiKeyFile: file }));
      await p.complete(request());
      const fails = async (why: RegExp): Promise<void> => {
        await assert.rejects(p.complete(request()), (e: unknown) => {
          assert.ok(e instanceof ProviderError, String(e));
          assert.equal(e.kind, "auth");
          assert.equal(e.retryable, false);
          assert.ok(e.message.startsWith(`The API key file ${file} `), e.message);
          assert.match(e.message, why);
          assert.ok(!e.message.includes("first-key"), "the key read before isn't in it");
          return true;
        });
      };
      rmSync(file);
      await fails(/doesn't exist/);
      writeFileSync(file, " \n");
      await fails(/is empty/);
      rmSync(file);
      mkdirSync(file);
      await fails(/can't be read \(EISDIR\)/);
      assert.equal(model.requests.length, 1, "no request goes without its key");
    } finally {
      await model.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a sign-in token found in the file, as it does in a variable, without showing it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-key-file-"));
    const file = join(dir, "token");
    // Put together at run time, as the other fake credentials are: no token-shaped literal in the file.
    writeFileSync(file, `${["sk-ant-", "oat01-", "placeholder-in-a-key-file"].join("")}\n`);
    try {
      await assert.rejects(new AnthropicProvider(config("http://127.0.0.1:9", { apiKey: undefined, apiKeyFile: file })).complete(request()), (e: unknown) => {
        assert.ok(e instanceof ProviderError && e.kind === "auth", String(e));
        assert.match(e.message, /is a Claude sign-in token/);
        assert.ok(e.message.includes(file) && !e.message.includes("placeholder-in-a-key-file"), e.message);
        return true;
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("HTTP helpers and model info", () => {
  it("reads Retry-After in seconds, as a date, or in milliseconds", () => {
    assert.equal(retryAfterMs(new Headers({ "retry-after": "7" })), 7000);
    assert.equal(retryAfterMs(new Headers({ "retry-after-ms": "250" })), 250);
    const date = retryAfterMs(new Headers({ "retry-after": new Date(Date.now() + 10_000).toUTCString() }))!;
    assert.ok(date > 8000 && date <= 10_000);
    assert.equal(retryAfterMs(new Headers({})), undefined);
  });

  it("finds a lower max_tokens in a refusal", () => {
    assert.equal(lowerMaxTokens("Invalid max_tokens value, the valid range of max_tokens is [1, 8192]", 32000), 8192);
    assert.equal(lowerMaxTokens("max_tokens is too large", 32000), 16000);
    assert.equal(lowerMaxTokens("model not found", 32000), null);
    assert.equal(
      fittingMaxTokens("maximum context length is 131072 tokens. However, you requested 140000 tokens (120000 in the messages, 20000 in the completion)"),
      11008,
    );
  });

  it("redacts keys", () => {
    assert.equal(redact("bad key sk-abcdef0123456789xyz", []), "bad key sk-abcdef…[redacted]");
    assert.equal(redact("token=hunter2hunter2", ["hunter2hunter2"]), "token=[redacted]");
  });

  it("knows windows and prices of known models, and says when it doesn't", () => {
    assert.equal(modelInfo("deepseek-chat", {}).contextWindow, 128_000);
    assert.equal(modelInfo("moonshotai/kimi-k2-0905", {}).contextWindow, 256_000);
    assert.equal(modelInfo("claude-opus-5-5", {}).price?.input, 4);
    const unknown = modelInfo("some-new-model", {});
    assert.equal(unknown.price, null);
    assert.equal(unknown.priceSource, "none");
    assert.equal(unknown.contextWindow, 128_000);
    assert.deepEqual(priceFromEnv("0.5,2,0.05"), { input: 0.5, output: 2, cacheRead: 0.05 });
    assert.equal(modelInfo("some-new-model", { INVINCIBLE_AGENT_PRICE: "1,2" }).priceSource, "env");
    assert.equal(priceFromEnv("x"), null);
    const cost = costOf(
      { inputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0, outputTokens: 500_000 },
      { input: 0.28, output: 0.42, cacheRead: 0.028 },
    );
    assert.ok(Math.abs(cost! - (0.28 + 0.028 + 0.21)) < 1e-9);
    // DeepSeek's prices double in its peak hours, on weekdays.
    const flash = modelInfo("deepseek-flash", {});
    assert.equal(flash.contextWindow, 1_000_000);
    const usage = { inputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    assert.equal(costOf(usage, flash.price, new Date("2026-12-07T02:30:00Z")), 0.3, "Monday 02:30 UTC: peak");
    assert.equal(costOf(usage, flash.price, new Date("2026-12-07T05:00:00Z")), 0.15, "Monday 05:00 UTC: off-peak");
    assert.equal(costOf(usage, flash.price, new Date("2026-12-06T02:30:00Z")), 0.15, "Sunday: off-peak");
  });

  it("bills a longer Claude Haiku 5.5 prompt on its second rate card, the whole request", () => {
    const haiku = modelInfo("claude-haiku-5-5", {}).price;
    const near = (cost: number | null, expected: number, what: string): void =>
      assert.ok(cost !== null && Math.abs(cost - expected) < 1e-12, `${what}: ${cost} for ${expected}`);
    const call = (inputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, outputTokens: number) => ({
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
    });
    near(costOf(call(100_000, 0, 0, 1_000), haiku), (100_000 * 0.1 + 1_000 * 0.5) / 1e6, "100K prompt tokens: $0.10 / $0.50");
    near(costOf(call(100_001, 0, 0, 1_000), haiku), (100_001 * 0.5 + 1_000 * 2.5) / 1e6, "one more: $0.50 / $2.50 for all of it");
    // The prompt is everything sent in, cache reads and writes too, billed at that card's 0.1x and 1.25x of input.
    near(costOf(call(1_000, 95_000, 5_000, 0), haiku), (1_000 * 0.5 + 95_000 * 0.05 + 5_000 * 0.625) / 1e6, "101K with the cache");
    near(costOf(call(1_000, 95_000, 0, 0), haiku), (1_000 * 0.1 + 95_000 * 0.01) / 1e6, "96K with the cache");
    near(costOf(call(200_000, 0, 0, 0), modelInfo("claude-opus-5-5", {}).price), (200_000 * 4) / 1e6, "a model with one card");
  });

  it("knows Gemini 4 Neon: a 1M window, 64K out, and Google's standard paid price (thinking billed as output)", () => {
    for (const id of ["gemini-4-neon", "models/gemini-4-neon"]) {
      const neon = modelInfo(id, {});
      assert.equal(neon.contextWindow, 1_000_000, id);
      assert.equal(neon.maxOutputTokens, 64_000, id);
      assert.equal(neon.priceSource, "table", id);
      assert.deepEqual(neon.price, { input: 3, output: 15, cacheRead: 0.15 }, id);
    }
    const cost = costOf({ inputTokens: 100_000, cacheReadTokens: 900_000, cacheWriteTokens: 0, outputTokens: 20_000 }, modelInfo("gemini-4-neon", {}).price);
    assert.ok(Math.abs(cost! - (100_000 * 3 + 900_000 * 0.15 + 20_000 * 15) / 1e6) < 1e-12, String(cost));
  });
});
