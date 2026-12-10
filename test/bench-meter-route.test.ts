/**
 * The bench rig's route through the metering proxy (bench/invbench/model_route.py). Invincible-agent, started the way
 * the rig's adapter starts it (bench/invbench/agents/invincible.py), reaches its provider's upstream on the proxy with
 * the run's token, and nothing else.
 *
 * A fake proxy stands in for bench/meter/proxy.ts. It takes only the one request per kind of provider:
 * `POST /<upstream>/chat/completions`, or `/<upstream>/v1/messages`, with the token. It checks the model and
 * max_tokens as the proxy does, puts the key in the token's place, and forwards to the fake model. Like the proxy
 * (its BODY_FIELDS), it refuses any top-level field beyond those of Invincible-agent's golden requests, and any
 * `anthropic-beta` header.
 *
 * Each arm's first request carries the settings its own model's golden request pins: the model, max_tokens, stream
 * options and the family's normal reasoning settings from its profile (src/providers/profiles.ts). The rig passes no
 * reasoning flags of its own; the golden requests are for the study's models.
 *
 * Inside a task container, the base URL keeps the provider's own host (http://api.anthropic.com:8787/anthropic).
 * Here, with no such host, it is 127.0.0.1. So a second test checks that the proxy's URL keeps every host-based
 * choice the provider's own URL makes.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { resolveConfig } from "../src/config.ts";
import { createProvider } from "../src/providers/index.ts";
import { startFakeModel, type FakeModel } from "./helpers/fake-model.ts";
import { expectExit, runCli, testEnv } from "./helpers/run.ts";

/** A golden request's body: the first request Invincible-agent makes for that family's model. */
const goldenBody = (name: string): Record<string, unknown> =>
  (JSON.parse(readFileSync(new URL(`./golden/requests/${name}.json`, import.meta.url), "utf8")) as { body: Record<string, unknown> }).body;
/** The top-level fields of Invincible-agent's golden requests, per kind of provider: all the proxy lets through. */
const golden = (name: string): string[] => Object.keys(goldenBody(name));
const BODY_FIELDS = { openai: [...new Set([...golden("deepseek"), ...golden("gemini")])], anthropic: golden("anthropic") };

// A run's token as the proxy makes them (192 random bits), and the key the proxy holds in its place.
const TOKEN = `meter-${"ef".repeat(24)}`;
const KEY = "sk-provider-key-the-agent-never-holds-0123";

interface Seen {
  upstream: string;
  path: string;
  method: string;
  /** The headers that carried the token (the proxy takes a bearer token first, else x-api-key, as #65 does). */
  tokenIn: string[];
  /** Top-level fields the proxy would refuse: none beyond the golden requests'. */
  strayFields: string[];
  anthropicBeta: boolean;
  body: Record<string, unknown>;
  model: unknown;
  maxTokens: unknown;
}

interface FakeProxy {
  url: string;
  seen: Seen[];
  close(): Promise<void>;
}

/** The metering proxy's listening side, cut down to what the rig relies on. */
async function startFakeProxy(upstreams: Record<string, { format: "openai" | "anthropic"; models: string[]; model: FakeModel }>): Promise<FakeProxy> {
  const seen: Seen[] = [];
  const refuse = (res: ServerResponse, status: number, message: string): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `meter: ${message}` } }));
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://meter");
      const slash = url.pathname.indexOf("/", 1);
      const name = slash === -1 ? url.pathname.slice(1) : url.pathname.slice(1, slash);
      const path = slash === -1 ? "" : url.pathname.slice(slash);
      const up = Object.hasOwn(upstreams, name) ? upstreams[name] : undefined;
      if (!up) return refuse(res, 404, "no such route");
      const allowed = up.format === "openai" ? "/chat/completions" : "/v1/messages";
      const auth = String(req.headers.authorization ?? "");
      const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      const apiKey = String(req.headers["x-api-key"] ?? "").trim();
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        // checked below
      }
      seen.push({
        upstream: name,
        path,
        method: req.method ?? "",
        tokenIn: [...(bearer === TOKEN ? ["authorization"] : []), ...(apiKey === TOKEN ? ["x-api-key"] : [])],
        model: body.model,
        maxTokens: body.max_tokens ?? body.max_completion_tokens,
        strayFields: Object.keys(body).filter((k) => !BODY_FIELDS[up.format].includes(k)),
        anthropicBeta: req.headers["anthropic-beta"] !== undefined,
        body,
      });
      if (req.method !== "POST" || path !== allowed || url.search !== "") return refuse(res, 404, "no such route");
      if ((bearer || apiKey) !== TOKEN) return refuse(res, 401, "not an open run's token");
      if (typeof body.model !== "string" || !up.models.includes(body.model)) return refuse(res, 400, "that model isn't one this upstream may use");
      if (Object.keys(body).some((k) => !BODY_FIELDS[up.format].includes(k))) return refuse(res, 400, "a field this proxy doesn't pass");
      if (req.headers["anthropic-beta"] !== undefined) return refuse(res, 400, "anthropic-beta isn't passed");
      const maxTokens = body.max_tokens ?? body.max_completion_tokens;
      if (!Number.isInteger(maxTokens) || (maxTokens as number) <= 0) return refuse(res, 400, "the request must give max_tokens, a whole number");
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (up.format === "anthropic") {
        headers["x-api-key"] = KEY;
        if (req.headers["anthropic-version"]) headers["anthropic-version"] = String(req.headers["anthropic-version"]);
      } else {
        headers.authorization = `Bearer ${KEY}`;
      }
      const reply = await fetch(`${up.model.url}${allowed}`, { method: "POST", headers, body: JSON.stringify(body) });
      res.writeHead(reply.status, { "content-type": reply.headers.get("content-type") ?? "application/json" });
      if (reply.body) for await (const chunk of reply.body) res.write(chunk);
      res.end();
    })().catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** The adapter's command line (bench/invbench/agents/invincible.py), with the task on stdin and the token's variable. */
const adapterArgs = (model: string, provider: "openai" | "anthropic", baseUrl: string): string[] => [
  "-p",
  "-",
  "--model",
  model,
  "--provider",
  provider,
  "--base-url",
  baseUrl,
  "--api-key-env",
  "MODEL_API_KEY",
  "--allow-outside",
  "--timeout",
  "600",
  "--json",
];

describe("the bench rig's route through the metering proxy", () => {
  for (const arm of [
    { upstream: "gemini", format: "openai" as const, model: "models/gemini-4-neon", golden: "gemini" },
    { upstream: "anthropic", format: "anthropic" as const, model: "claude-opus-5-5", golden: "anthropic" },
    { upstream: "deepseek", format: "openai" as const, model: "deepseek-flash", golden: "deepseek" },
  ]) {
    it(`${arm.model}: reaches /${arm.upstream}${arm.format === "openai" ? "/chat/completions" : "/v1/messages"} with the run's token, and the provider sees only the key`, async () => {
      const model = await startFakeModel(arm.format, [{ text: "Nothing to change: done." }]);
      const proxy = await startFakeProxy({
        deepseek: { format: "openai", models: ["deepseek-flash"], model },
        gemini: { format: "openai", models: ["models/gemini-4-neon", "gemini-4-neon"], model },
        anthropic: { format: "anthropic", models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"], model },
      });
      try {
        const run = await runCli(adapterArgs(arm.model, arm.format, `${proxy.url}/${arm.upstream}`), {
          env: testEnv({ MODEL_API_KEY: TOKEN }),
          input: "Check the files and say whether anything needs to change.",
        });
        expectExit(run, 0, model);
        assert.ok(proxy.seen.length >= 1, "the agent called the proxy");
        for (const s of proxy.seen) {
          assert.equal(s.method, "POST");
          assert.equal(s.upstream, arm.upstream);
          assert.equal(s.path, arm.format === "openai" ? "/chat/completions" : "/v1/messages");
          // Anthropic's style always carries x-api-key; off api.anthropic.com (here, 127.0.0.1) a bearer token too.
          assert.ok(s.tokenIn.includes(arm.format === "openai" ? "authorization" : "x-api-key"), `the token came in ${s.tokenIn.join(", ") || "no header"}`);
          assert.equal(s.model, arm.model);
          assert.ok(Number.isInteger(s.maxTokens) && (s.maxTokens as number) > 0, `max_tokens is a whole number: ${String(s.maxTokens)}`);
          assert.deepEqual(s.strayFields, [], "only the golden requests' fields");
          assert.equal(s.anthropicBeta, false, "no anthropic-beta header");
        }
        // The settings the golden request for this very model pins, reasoning included: everything but the
        // conversation itself (messages, system, tools).
        const want = goldenBody(arm.golden);
        assert.equal(want.model, arm.model, "the golden request is for the arm's own model");
        const settings = (b: Record<string, unknown>): Record<string, unknown> =>
          Object.fromEntries(Object.entries(b).filter(([k]) => !["messages", "system", "tools"].includes(k)));
        assert.deepEqual(settings(proxy.seen[0]!.body), settings(want), "the first request's settings are the golden request's");
        const first = model.requests[0]!;
        if (arm.format === "openai") assert.equal(first.headers.authorization, `Bearer ${KEY}`);
        else assert.equal(first.headers["x-api-key"], KEY);
        assert.doesNotMatch(run.stdout + run.stderr, new RegExp(TOKEN), "the token is never printed");
      } finally {
        await proxy.close();
        await model.close();
      }
    });
  }

  it("the proxy's URL keeps every choice the provider's own URL makes by host", () => {
    const pairs: [string, "openai" | "anthropic", string, string][] = [
      ["deepseek-flash", "openai", "https://api.deepseek.com", "http://api.deepseek.com:8787/deepseek"],
      ["models/gemini-4-neon", "openai", "https://generativelanguage.googleapis.com/v1beta/openai", "http://generativelanguage.googleapis.com:8787/gemini"],
      ["claude-opus-5-5", "anthropic", "https://api.anthropic.com", "http://api.anthropic.com:8787/anthropic"],
    ];
    const env = { MODEL_API_KEY: TOKEN };
    for (const [model, provider, direct, proxied] of pairs) {
      const values = { model, provider, "api-key-env": "MODEL_API_KEY" };
      const a = resolveConfig({ ...values, "base-url": direct }, env);
      const b = resolveConfig({ ...values, "base-url": proxied }, env);
      assert.equal(b.provider, a.provider, model);
      assert.equal(b.images, a.images, `${model}: images`);
      assert.deepEqual(b.profile, a.profile, `${model}: profile`);
      assert.deepEqual(b.reasoning, a.reasoning, `${model}: reasoning`);
      assert.equal(b.maxOutputTokens, a.maxOutputTokens, `${model}: output limit`);
      assert.equal(b.contextWindow, a.contextWindow, `${model}: window`);
      assert.deepEqual(b.price, a.price, `${model}: price`);
      if (provider === "anthropic") {
        // Anthropic's own host: thinking blocks bound, the key in x-api-key alone, eager tool input streaming.
        // What AnthropicProvider keeps to itself (private only to the compiler).
        type Inside = { bindsThinking: boolean; official: boolean; headers(): Record<string, string> };
        const pa = createProvider(a) as unknown as Inside;
        const pb = createProvider(b) as unknown as Inside;
        assert.equal(pb.bindsThinking, pa.bindsThinking, `${model}: thinking blocks`);
        assert.equal(pb.official, pa.official, `${model}: Anthropic's own API`);
        assert.deepEqual(pb.headers(), pa.headers(), `${model}: headers`);
        assert.equal(pb.official, true);
        assert.equal(pb.headers().authorization, undefined);
      }
    }
    // What a neutral name for the proxy would have lost: deepseek-flash's images.
    const neutral = resolveConfig(
      { model: "deepseek-flash", provider: "openai", "api-key-env": "MODEL_API_KEY", "base-url": "http://model-proxy:8787/deepseek" },
      env,
    );
    assert.equal(neutral.images, false);
    assert.equal(
      resolveConfig({ model: "deepseek-flash", provider: "openai", "api-key-env": "MODEL_API_KEY", "base-url": "http://api.deepseek.com:8787/deepseek" }, env)
        .images,
      true,
    );
  });
});
