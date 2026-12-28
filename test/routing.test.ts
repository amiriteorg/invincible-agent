/**
 * A list of models, each with its own endpoint and key (INVINCIBLE_AGENT_ROUTES): choosing one, and smart routing
 * (--model auto), which moves a run when a route can't serve or the work is stuck, and at no other time.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { failureOf, Router, TroubleWatch, type Need, type Route } from "../src/agent/router.ts";
import { choicesOf, keptChoice, keysOf, resolveConfig, UsageError } from "../src/config.ts";
import { handOver } from "../src/providers/handover.ts";
import { ProviderError, type ChatMessage } from "../src/providers/types.ts";
import { readRoutes } from "../src/routes.ts";
import { startFakeModel, type FakeModel, type Script } from "./helpers/fake-model.ts";
import { expectExit, runCli, tempDir, testEnv, type CliRun } from "./helpers/run.ts";

const KEYS = { KEY_A: "placeholder-key-of-the-first", KEY_B: "placeholder-key-of-the-second" };
const DEEPSEEK = { model: "deepseek-flash", baseUrl: "https://api.deepseek.com", keyEnv: "KEY_A", name: "DeepSeek" };
const CLAUDE = { model: "claude-sonnet-5-5", baseUrl: "https://api.anthropic.com", keyEnv: "KEY_B", name: "Anthropic" };

describe("the list of routes", () => {
  it("gives each route its id, its endpoint's name and its API, in order", () => {
    assert.deepEqual(readRoutes(JSON.stringify([{ model: "m", baseUrl: "http://localhost:11434/v1" }, CLAUDE])), [
      { id: "m", name: "localhost:11434", model: "m", baseUrl: "http://localhost:11434/v1" },
      { id: "claude-sonnet-5-5", ...CLAUDE },
    ]);
  });

  it("says what is wrong with one, and never a value a key could have been put in", () => {
    const secret = "placeholder-secret-in-the-wrong-place";
    const wrong: [unknown, RegExp][] = [
      [[], /with a route in it/],
      [[{ baseUrl: "https://a.example" }], /route 1: "model"/],
      [[{ model: "m", baseUrl: "ftp://a.example" }], /route 1: "baseUrl"/],
      [[{ model: "m", baseUrl: `https://user:${secret}@a.example` }], /no key or password in it/],
      [[DEEPSEEK, { ...CLAUDE, keyEnv: `${secret}!` }], /route 2: "keyEnv" must be the name of the variable/],
      [[{ ...DEEPSEEK, apiKey: secret }], /doesn't know \(apiKey\)\. A key goes in a variable/],
      [[DEEPSEEK, DEEPSEEK], /two routes with the id "deepseek-flash"/],
      [[{ ...DEEPSEEK, id: "auto" }], /leaves the model to smart routing/],
    ];
    for (const [routes, message] of wrong) {
      assert.throws(
        () => readRoutes(JSON.stringify(routes)),
        (error: Error) => message.test(error.message) && !error.message.includes(secret),
        String(message),
      );
    }
    assert.throws(() => readRoutes(`[{"model": ${secret}`), /^Error: INVINCIBLE_AGENT_ROUTES isn't valid JSON\.$/);
  });

  it("becomes one configuration a route, with smart routing the start unless --model names one", () => {
    const env = { ...KEYS, INVINCIBLE_AGENT_ROUTES: JSON.stringify([DEEPSEEK, { ...CLAUDE, price: "3,15" }]) };
    const config = resolveConfig({}, env);
    assert.equal(config.choice, "auto");
    assert.deepEqual(
      config.routes.map(({ id, config: c }) => [id, c.provider, c.baseUrl, c.apiKey, c.priceSource]),
      [
        ["deepseek-flash", "openai", "https://api.deepseek.com", KEYS.KEY_A, "table"],
        ["claude-sonnet-5-5", "anthropic", "https://api.anthropic.com", KEYS.KEY_B, "env"],
      ],
    );
    assert.deepEqual(keysOf(config).sort(), [KEYS.KEY_A, KEYS.KEY_A, KEYS.KEY_B].sort());
    for (const name of ["KEY_A", "KEY_B"]) assert.ok(config.hiddenEnv.includes(name), `${name} is kept from commands`);
    assert.deepEqual(
      choicesOf(config).map(({ value, name }) => [value, name]),
      [
        ["auto", "Smart routing"],
        ["deepseek-flash", "deepseek-flash"],
        ["claude-sonnet-5-5", "claude-sonnet-5-5"],
      ],
    );
    const named = resolveConfig({ model: "claude-sonnet-5-5" }, env);
    assert.deepEqual([named.choice, named.model, named.apiKey], ["claude-sonnet-5-5", "claude-sonnet-5-5", KEYS.KEY_B]);
    assert.throws(() => resolveConfig({ model: "gpt" }, env), /--model must be auto or one of the routes \(deepseek-flash, claude-sonnet-5-5\)/);
    const stale = resolveConfig({}, { ...env, INVINCIBLE_AGENT_MODEL: "gone" });
    assert.equal(stale.choice, "auto", "a setting that outlived its route doesn't stop the agent");
    assert.match(stale.warnings.join("\n"), /names "gone", which isn't auto or one of the routes/);
    // One endpoint named on the command line is used alone.
    const alone = resolveConfig({ model: "m", "base-url": "http://127.0.0.1:1" }, env);
    assert.deepEqual([alone.routes.length, alone.choice, alone.model], [0, null, "m"]);
  });

  it("leaves out a route whose key isn't there, and says so; with none left it is a usage error", () => {
    const env = { KEY_A: KEYS.KEY_A, INVINCIBLE_AGENT_ROUTES: JSON.stringify([DEEPSEEK, CLAUDE]) };
    const config = resolveConfig({}, env);
    assert.deepEqual([config.choice, config.routes.length], ["deepseek-flash", 1]);
    assert.match(config.warnings.join("\n"), /claude-sonnet-5-5 is left out: The environment variable KEY_B/);
    assert.deepEqual(
      choicesOf(config).map(({ value }) => value),
      ["deepseek-flash", "auto"],
      "a client's session on smart routing goes on when one model is left",
    );
    assert.throws(() => resolveConfig({}, { INVINCIBLE_AGENT_ROUTES: env.INVINCIBLE_AGENT_ROUTES }), UsageError);
  });

  it("tells two keys for one model apart, and finds a kept session's model among the routes", () => {
    const routes = [DEEPSEEK, { ...DEEPSEEK, id: "deepseek-work", name: "DeepSeek, work", keyEnv: "KEY_B" }];
    const config = resolveConfig({}, { ...KEYS, INVINCIBLE_AGENT_ROUTES: JSON.stringify(routes) });
    assert.deepEqual(
      choicesOf(config).map(({ name }) => name),
      ["Smart routing", "deepseek-flash (DeepSeek)", "deepseek-flash (DeepSeek, work)"],
    );
    assert.equal(keptChoice(config, "deepseek-work"), "deepseek-work");
    const renamed = resolveConfig({}, { ...KEYS, INVINCIBLE_AGENT_ROUTES: JSON.stringify([{ ...DEEPSEEK, id: "ds" }, CLAUDE]) });
    assert.equal(keptChoice(renamed, "deepseek-flash"), "ds");
    assert.equal(keptChoice(renamed, "gone"), null);
  });
});

describe("smart routing's policy", () => {
  const route = (id: string, over: Partial<Route> = {}): Route => ({
    id,
    model: id,
    label: id,
    endpoint: `https://${id}`,
    account: `https://${id} K`,
    images: false,
    settings: null,
    ...over,
  });
  const any: Need = { images: false, fits: () => true };
  const refused = (status: number, kind: ProviderError["kind"], body = "") => new ProviderError(kind, `HTTP ${status}: ${body}`, { status, body });

  it("starts on the everyday model, and on the strongest to plan", () => {
    const router = new Router([route("a"), route("b"), route("c")]);
    assert.equal(router.start(any).id, "a");
    assert.equal(router.start(any, true).id, "c");
    assert.equal(router.start(any).id, "a");
  });

  it("goes to the same model on another key first, then to a stronger one, then to a weaker one", () => {
    const twin = route("a2", { model: "a", endpoint: "https://a", account: "https://a K2" });
    const router = new Router([route("a"), route("b"), twin]);
    router.start(any);
    const limited = router.afterFailure(refused(429, "rate_limit"), any);
    assert.deepEqual([limited?.route.id, limited?.why], ["a2", "a is at its rate limit (HTTP 429)"]);
    // The endpoint itself is down: neither key helps.
    assert.equal(router.afterFailure(refused(503, "server"), any)?.route.id, "b");
    assert.equal(router.afterFailure(refused(401, "auth"), any), null, "every route rests");
  });

  it("lets what failed rest, for every session of the process, and comes back to it", () => {
    let now = 0;
    const rests = new Map<string, number>();
    const first = new Router([route("a"), route("b")], rests, () => now);
    first.start(any);
    first.afterFailure(new ProviderError("network", "refused"), any);
    const second = new Router([route("a"), route("b")], rests, () => now);
    assert.equal(second.start(any).id, "b");
    now = 3 * 60_000;
    assert.equal(second.start(any).id, "a");
    // With every route resting a run starts all the same: its requests are retried in full.
    first.start(any);
    first.afterFailure(refused(401, "auth"), any);
    first.afterFailure(refused(401, "auth"), any);
    assert.equal(first.start(any).id, "a");
  });

  it("moves up when the work is stuck, stays up until a run finishes, and never to the same model on another key", () => {
    const router = new Router([route("a"), route("a2", { model: "a" }), route("b")]);
    router.start(any);
    assert.equal(router.stepUp(any)?.id, "b");
    assert.equal(router.stepUp(any), null);
    router.ended(false);
    assert.equal(router.start(any).id, "b");
    router.ended(true);
    assert.equal(router.start(any).id, "a");
  });

  it("prefers a model that takes images when there are some, and keeps to a spend ceiling", () => {
    const router = new Router([route("a"), route("b", { images: true }), route("c")]);
    assert.equal(router.start({ ...any, images: true }).id, "b");
    router.start(any);
    assert.equal(router.stepUp({ images: false, fits: (r) => r.id !== "b" })?.id, "c");
    assert.equal(new Router([route("a"), route("b")]).start({ ...any, images: true }).id, "a", "none takes them: as without");
  });

  it("knows a key out of credit whatever the endpoint answers, and leaves a prompt that is too long to compaction", () => {
    for (const [status, kind, body] of [
      [402, "bad_request", "Insufficient Balance"],
      [400, "bad_request", "Your credit balance is too low to access the API"],
      [429, "rate_limit", "You exceeded your current quota"],
    ] as const) {
      assert.match(failureOf(refused(status, kind, body))?.why ?? "", /^is out of credit/);
    }
    assert.equal(failureOf(refused(400, "context_overflow", "maximum context length")), null);
    assert.equal(failureOf(new Error("a bug")), null);
  });

  it("calls a run stuck on a check that keeps failing with work in between, not on one polled", () => {
    const watch = new TroubleWatch();
    for (let i = 0; i < 6; i++) assert.equal(watch.check("curl localhost", true), null, "nothing changed in between");
    assert.equal(watch.check("npm test", true), null);
    watch.changed();
    assert.equal(watch.check("npm  test", true), null);
    watch.changed();
    assert.equal(watch.check("npm test", true), "`npm test` failed 3 times, with other work in between");
    watch.reset();
    watch.check("npm test", true);
    watch.changed();
    watch.check("npm test", false);
    watch.changed();
    assert.equal(watch.check("npm test", true), null, "it passed since");
    assert.equal(watch.check("verify", true, true), null);
    watch.changed();
    assert.match(watch.check("verify", true, true) ?? "", /the check of the result failed 2 times/);
  });

  it("hands a conversation over without what one endpoint sent for itself", () => {
    const history = (): ChatMessage[] => [
      { role: "user", content: "Go." },
      {
        role: "assistant",
        content: "On it.",
        reasoning: "hm",
        reasoningField: "reasoning_content",
        thinking: [{ type: "thinking", thinking: "hm", signature: "s" }],
        extra: { extra_content: 1 },
        toolCalls: [
          { id: "1", name: "bash", arguments: "{}", extra: { extra_content: { google: { thought_signature: "x" } } } },
          { id: "2", name: "bash", arguments: "{}" },
        ],
      },
      { role: "tool", toolCallId: "1", name: "bash", content: "ok" },
    ];
    const plain = history();
    handOver(plain, { baseUrl: "https://api.anthropic.com" });
    assert.deepEqual(plain[1], {
      role: "assistant",
      content: "On it.",
      toolCalls: [
        { id: "1", name: "bash", arguments: "{}" },
        { id: "2", name: "bash", arguments: "{}" },
      ],
    });
    assert.deepEqual([plain[0], plain[2]], [history()[0], history()[2]]);
    const gemini = history();
    handOver(gemini, { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" });
    const calls = (gemini[1] as Extract<ChatMessage, { role: "assistant" }>).toolCalls!;
    assert.deepEqual(calls[0]?.extra, { extra_content: { google: { thought_signature: "skip_thought_signature_validator" } } });
    assert.equal(calls[1]?.extra, undefined, "it checks a turn's first call alone");
  });
});

describe("a headless run with --model auto", () => {
  let dir: ReturnType<typeof tempDir>;
  before(() => {
    dir = tempDir();
  });
  after(() => dir.cleanup());

  /** Runs a task over two scripted endpoints, the first on Chat Completions and the second on the Messages API. */
  async function route(
    name: string,
    first: Script[],
    second: Script[],
    args: string[] = [],
    prices: [string, string] = ["1,1", "10,10"],
  ): Promise<{ run: CliRun; a: FakeModel; b: FakeModel; cwd: string }> {
    const cwd = join(dir.path, name);
    mkdirSync(cwd);
    const [a, b] = await Promise.all([startFakeModel("openai", first), startFakeModel("anthropic", second)]);
    try {
      const routes = [
        { model: "everyday", baseUrl: a.url, keyEnv: "KEY_A", name: "First", price: prices[0] },
        { model: "strongest", baseUrl: b.url, api: "anthropic", keyEnv: "KEY_B", name: "Second", price: prices[1] },
      ];
      const env = testEnv({ ...KEYS, INVINCIBLE_AGENT_ROUTES: JSON.stringify(routes) });
      const run = await runCli(["-p", "Do it.", "--cwd", cwd, "--model", "auto", "--json", ...args], { env });
      for (const model of [a, b]) if (model.errors.length) throw model.errors[0];
      return { run, a, b, cwd };
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  }
  const moves = (run: CliRun) => run.events.filter((e) => e.type === "route").map((e) => [e.from, e.route, e.cause]);

  it("goes on with the next model when a key is refused, mid-run, with the work so far", async () => {
    const { run, a, b, cwd } = await route(
      "refused",
      [
        { reasoning: "I'll write it.", toolCalls: [{ name: "bash", arguments: { command: "echo one > a.txt" } }], usage: { input: 1000, output: 100 } },
        { status: 401, body: '{"error":{"message":"bad key"}}' },
      ],
      [{ text: "Done.", usage: { input: 2000, output: 10 } }],
    );
    expectExit(run, 0);
    assert.deepEqual(moves(run), [
      [null, "everyday", "start"],
      ["everyday", "strongest", "failure"],
    ]);
    assert.match(
      String(run.events.find((e) => e.cause === "failure")?.message),
      /everyday \(First\) refused its key \(HTTP 401\)\. Going on with strongest \(Second\)\./,
    );
    assert.equal(a.requests.length, 2, "a refused key isn't tried again");
    assert.equal(a.requests[0]!.headers.authorization, `Bearer ${KEYS.KEY_A}`);
    assert.equal(b.requests[0]!.headers["x-api-key"], KEYS.KEY_B);
    const sent = JSON.stringify(b.requests[0]!.body.messages);
    assert.ok(sent.includes("tool_use") && sent.includes("tool_result"), "the second model sees the first one's call and its result");
    assert.ok(!sent.includes("I'll write it."), "but not its reasoning");
    assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), "one\n");
    // Each request at its own model's price: 1100 tokens at $1 a million, 2010 at $10.
    const final = run.events.at(-1)!;
    assert.ok(Math.abs(Number(final.cost_usd) - (1100 + 20100) / 1e6) < 1e-12, String(final.cost_usd));
    assert.deepEqual(
      run.events.filter((e) => e.type === "usage").map((e) => e.model),
      ["everyday", "strongest"],
    );
    assert.equal((final.counters as { route_changes: number }).route_changes, 1);
  });

  it("moves up when a check keeps failing though the work changes, and not before", async () => {
    const attempt = (n: number): Script[] => [
      { toolCalls: [{ name: "write", arguments: { path: "n.txt", content: `${n}\n` } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "grep -q 7 n.txt" } }] },
    ];
    const { run, a, b } = await route(
      "stuck",
      [...attempt(1), ...attempt(2), ...attempt(3), { text: "never asked" }],
      [
        { toolCalls: [{ name: "write", arguments: { path: "n.txt", content: "7\n" } }] },
        { toolCalls: [{ name: "bash", arguments: { command: "grep -q 7 n.txt" } }] },
        { text: "Done." },
      ],
    );
    expectExit(run, 0);
    assert.equal(a.requests.length, 6, "two failures are ordinary work");
    assert.equal(b.requests.length, 3);
    assert.match(String(run.events.find((e) => e.cause === "trouble")?.message), /`grep -q 7 n\.txt` failed 3 times.*Moving up to strongest \(Second\)\./);
  });

  it("gives up once every route has failed, having asked each", async () => {
    const down = { status: 503 };
    const { run, a, b } = await route("down", Array(20).fill(down), Array(20).fill(down));
    expectExit(run, 1);
    assert.equal(run.events.at(-1)?.status, "error");
    assert.equal(a.requests.length, 2, "one more try, then the other route");
    assert.equal(b.requests.length, 10, "the last one is retried in full");
  });

  it("doesn't move to a model a request on could cross the spend ceiling", async () => {
    const { run, b } = await route("ceiling", [{ status: 401 }], [{ text: "too dear" }], ["--max-budget-usd", "0.5"], ["1,1", "100,1000"]);
    expectExit(run, 1);
    assert.equal(b.requests.length, 0);
  });

  it("keeps every route's key from the commands it runs", async () => {
    const { run } = await route("keys", [{ toolCalls: [{ name: "bash", arguments: { command: "env" } }] }, { text: "Done." }], []);
    expectExit(run, 0);
    for (const key of Object.values(KEYS)) assert.ok(!run.stdout.includes(key) && !run.stderr.includes(key));
  });
});
