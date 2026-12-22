/**
 * The metering proxy (bench/meter), against the fake model standing in for the providers. What its security review
 * asked for, each with a test:
 * 1. parallel requests can't overshoot a run's cap or the day's: each reserves its worst case before it is forwarded,
 *    and a run closes only after its requests have ended;
 * 2. only one method and path per kind of provider is forwarded;
 * 3. a key that isn't one line of printable characters is refused, and an error the proxy makes is fixed text;
 * 4, 6. hardened, it starts only if its code, node and config are root's and others can't write them;
 * 5. a sign-in token is refused as a key;
 * 7. the control socket is its own user's only;
 * 8. only the models an upstream lists, exactly; logged fields are capped;
 * 9. server-side tools are refused, cache writes are priced by their lifetime, usage shapes recorded where asked;
 * 10. no switch of keys on its own;
 * 11. usage it can't read is charged the whole reservation; a body limit, an in-flight limit, an upstream timeout;
 * 12. the systemd unit: its own user, keys by LoadCredential, the sandbox.
 * Its re-check (N1-N5), each with a test too:
 * N1. one deadline bounds a request end to end, a client reading or sending slowly included, and closing a run waits a
 *     bounded time;
 * N2. only the top-level fields of IA's own requests, inline content and no beta headers; a reply at a speed or tier
 *     other than the standard one stops its run;
 * N3. the install step writes the unit from its own text and takes nothing from a checkout that isn't root's;
 * N4. a request's slot comes before its body is read; the unit caps the service's memory;
 * N5. a key systemd hands over with group read (an ACL) is accepted, never one others can read.
 * Also a provider's error reply goes back capped at 16 KB, and into no record.
 * And what it did before: the key in place of the token, usage counted, refusals without an open run, a whole IA run.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request, type ClientRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { CLIENTS, Meter, startAndNotify, systemdNotify, worstCaseUsd, type MeterConfig, type Upstream } from "../bench/meter/proxy.ts";
import type { Price } from "../src/providers/models.ts";
import { startFakeModel, type FakeModel, type FakeTurn, type Script } from "./helpers/fake-model.ts";
import { ROOT, shortTempDir, tempDir } from "./helpers/run.ts";

const KEY = "sk-placeholder-upstream-key";
const KEY_A = "sk-ant-api03-placeholder-upstream";
/** Fixed prices (no peak hours), so a test's numbers don't depend on the hour it runs at. */
const PRICES: Record<string, Price> = {
  "deepseek-flash": { input: 0.15, output: 0.6, cacheRead: 0.003 },
  "claude-haiku-5-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15 },
};

function control(socketPath: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: { "content-type": "application/json" } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text || "{}") as Record<string, unknown> }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const chat = (model = "deepseek-flash", maxTokens = 1000): string =>
  JSON.stringify({ model, stream: true, max_tokens: maxTokens, stream_options: { include_usage: true }, messages: [{ role: "user", content: "hi" }] });
const priceOf = (input: number, output: number, p: Price): number => (input * p.input + output * p.output) / 1e6;
const message = (r: { text: string }): string => (JSON.parse(r.text) as { error: { message: string } }).error.message;

describe("the tests' own sockets", () => {
  it("stay under the 104 bytes macOS allows a socket's path, however long TMPDIR is", () => {
    const outer = tempDir("sockets-");
    const long = join(outer.path, "t".repeat(120));
    mkdirSync(long);
    const was = process.env.TMPDIR;
    try {
      process.env.TMPDIR = long;
      const d = shortTempDir("meter-");
      try {
        assert.ok(join(d.path, "c-a-longish-name.sock").length < 104, d.path);
      } finally {
        d.cleanup();
      }
      const short = realpathSync(mkdtempSync("/tmp/s-"));
      process.env.TMPDIR = short;
      const near = shortTempDir("meter-");
      try {
        assert.ok(near.path.startsWith(short), "a short TMPDIR is still the place");
      } finally {
        near.cleanup();
        rmSync(short, { recursive: true, force: true });
      }
    } finally {
      if (was === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = was;
      outer.cleanup();
    }
  });
});

describe("the metering proxy", () => {
  let dir: ReturnType<typeof tempDir>;
  const fakes: FakeModel[] = [];
  const meters: Meter[] = [];
  // Servers a test starts itself, closed here too: one left listening by a test that failed early keeps the file from
  // ever ending.
  const servers: { close(): Promise<void> }[] = [];
  const keyFile = (name: string, key: string, mode = 0o600): string => {
    const p = join(dir.path, name);
    writeFileSync(p, key);
    chmodSync(p, mode);
    return p;
  };
  const turns = (n: number, turn: FakeTurn = { text: "hello" }): FakeTurn[] => Array.from({ length: n }, () => turn);
  const deep = (url: string, key = keyFile(`k${Math.random()}`, KEY)): Upstream => ({
    baseUrl: url,
    format: "openai",
    keyFile: key,
    models: ["deepseek-flash"],
  });
  const startMeter = async (
    name: string,
    upstreams: MeterConfig["upstreams"],
    more: Partial<MeterConfig> = {},
  ): Promise<{ meter: Meter; base: string; socket: string; config: MeterConfig }> => {
    const config: MeterConfig = {
      listen: ["127.0.0.1:0"],
      control: join(dir.path, `${name}.sock`),
      stateDir: join(dir.path, `${name}-state`),
      dayCapUsd: 1,
      upstreams,
      prices: PRICES,
      ...more,
    };
    const meter = new Meter(config);
    meters.push(meter);
    const { addresses } = await meter.start();
    return { meter, base: `http://${addresses[0]}`, socket: config.control, config };
  };
  const fake = async (style: "openai" | "anthropic", script: Script[]): Promise<FakeModel> => {
    const f = await startFakeModel(style, script);
    fakes.push(f);
    return f;
  };
  const post = async (url: string, headers: Record<string, string>, body: string, method = "POST"): Promise<{ status: number; text: string }> => {
    const r = await fetch(url, { method, headers: { "content-type": "application/json", ...headers }, ...(method === "GET" ? {} : { body }) });
    return { status: r.status, text: await r.text() };
  };
  const open = async (socket: string, run: string, capUsd: number): Promise<string> => {
    const r = await control(socket, "POST", "/runs", { run, capUsd });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return String(r.json.token);
  };
  /** A provider whose reply never ends: it streams as fast as its reader takes it. */
  const endless = async (): Promise<{ url: string; close(): Promise<void> }> => {
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "x".repeat(64_000) } }] })}\n\n`;
      const pump = (): void => {
        while (!res.destroyed && res.write(chunk));
        if (!res.destroyed) res.once("drain", pump);
      };
      pump();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const handle = {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    };
    servers.push(handle);
    return handle;
  };
  /** A request whose reply its client never reads, past the headers. */
  const stalledReader = (url: string, headers: Record<string, string>, body: string): Promise<{ status: number; req: ClientRequest }> =>
    new Promise((resolve, reject) => {
      const u = new URL(url);
      const req = request(
        {
          host: u.hostname,
          port: u.port,
          path: u.pathname,
          method: "POST",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers },
        },
        (res) => {
          res.pause();
          resolve({ status: res.statusCode ?? 0, req });
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  /** A request that declares a body and never sends it: its answer's status, or "no answer" within `waitMs`. */
  const withheldBody = (url: string, headers: Record<string, string>, waitMs: number): Promise<number | "no answer"> =>
    new Promise((resolve) => {
      const u = new URL(url);
      const req = request(
        {
          host: u.hostname,
          port: u.port,
          path: u.pathname,
          method: "POST",
          headers: { "content-type": "application/json", "content-length": 200, ...headers },
        },
        (res) => {
          clearTimeout(timer);
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", () => resolve("no answer"));
      req.flushHeaders();
      const timer = setTimeout(() => {
        resolve("no answer");
        req.destroy();
      }, waitMs);
    });
  /**
   * Deadlines the test fires itself (MeterConfig.deadlineTimer), none by the wall clock: on a loaded machine, a request
   * the test means to finish can't run out of time. Each deadline started, with its ms; until(n), once n have started.
   */
  const testDeadlines = (): {
    timer: NonNullable<MeterConfig["deadlineTimer"]>;
    started: { ms: number; fire: () => void }[];
    until: (n: number) => Promise<void>;
  } => {
    const started: { ms: number; fire: () => void }[] = [];
    const waiting: (() => void)[] = [];
    return {
      timer: (fire, ms) => {
        let cancelled = false;
        // As with a timer cleared: a deadline cancelled (its request has ended) never fires.
        started.push({
          ms,
          fire: () => {
            if (!cancelled) fire();
          },
        });
        for (const wake of waiting.splice(0)) wake();
        return {
          cancel: () => {
            cancelled = true;
          },
        };
      },
      started,
      until: async (n) => {
        while (started.length < n) await new Promise<void>((resolve) => waiting.push(resolve));
      },
    };
  };
  /** A gate the test opens: a reply held on it (FakeTurn.holdUntil) goes only then, never by a clock. */
  const gate = (): { opened: Promise<void>; open: () => void } => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  };
  /**
   * A provider's turns that count the requests reaching it: reached(n), once n have. The meter forwards a request only
   * once it has taken its slot and made its reservation, so by then both are in place.
   */
  const counted = (script: FakeTurn[]): { script: Script[]; reached: (n: number) => Promise<void> } => {
    let count = 0;
    const waiting: (() => void)[] = [];
    return {
      script: script.map((turn) => () => {
        count++;
        for (const wake of waiting.splice(0)) wake();
        return turn;
      }),
      reached: async (n) => {
        while (count < n) await new Promise<void>((resolve) => waiting.push(resolve));
      },
    };
  };

  before(() => {
    // The control sockets are in it: a short path, whatever TMPDIR is.
    dir = shortTempDir("meter-");
  });
  after(async () => {
    for (const m of meters) await m.stop();
    for (const f of fakes) await f.close();
    for (const s of servers) await s.close();
    dir.cleanup();
  });

  it("forwards a run's request with the provider's key in place of the run's token, and counts the provider's usage", async () => {
    const up = await fake("openai", turns(5));
    const m = await startMeter("a", { deep: deep(up.url) });
    const token = await open(m.socket, "trap-1", 0.5);
    const r = await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat());
    assert.equal(r.status, 200);
    assert.match(r.text, /hello/);
    assert.equal(up.requests.at(-1)!.headers.authorization, `Bearer ${KEY}`);
    const status = await control(m.socket, "GET", "/status");
    assert.ok(Math.abs(Number(status.json.spentTodayUsd) - priceOf(1000, 50, PRICES["deepseek-flash"]!)) < 1e-12, JSON.stringify(status.json));
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    assert.deepEqual([closed.json.run, closed.json.requests], ["trap-1", 1]);
    for (const f of ["requests.jsonl", "ledger.jsonl"]) {
      const text = readFileSync(join(m.config.stateDir, f), "utf8");
      assert.ok(!text.includes(KEY) && !text.includes(token), `${f} holds no key or token`);
      assert.equal(statSync(join(m.config.stateDir, f)).mode & 0o777, 0o600);
    }
  });

  it("refuses a request without an open run's token, and once its run has closed", async () => {
    const up = await fake("openai", turns(5));
    const m = await startMeter("b", { deep: deep(up.url) });
    assert.equal((await post(`${m.base}/deep/chat/completions`, {}, chat())).status, 401);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: "Bearer meter-not-a-run" }, chat())).status, 401);
    const token = await open(m.socket, "r", 0.1);
    await control(m.socket, "DELETE", `/runs/${token}`);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat())).status, 401);
    assert.equal(up.requests.length, 0);
  });

  it("1: holds a run's cap and the day's under parallel requests: each reserves its worst case before it goes", async () => {
    // Each request costs $0.15 (250,000 output tokens at $0.60/M) and may cost that much: max_tokens 250,000.
    const up = await fake("openai", turns(40, { text: "x", usage: { input: 10, output: 250_000 }, delayMs: 50 }));
    const m = await startMeter("p", { deep: deep(up.url) }, { dayCapUsd: 1, maxInFlight: 64 });
    const tokens = [await open(m.socket, "p1", 0.2), await open(m.socket, "p2", 0.2), await open(m.socket, "p3", 0.2)];
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${tokens[i % 3]}` }, chat("deepseek-flash", 250_000)),
      ),
    );
    const ok = results.filter((r) => r.status === 200).length;
    assert.equal(ok, 3, `one request per run fits its $0.20 cap: ${results.map((r) => r.status).join(",")}`);
    assert.ok(results.every((r) => r.status === 200 || r.status === 402));
    const status = await control(m.socket, "GET", "/status");
    assert.ok(Number(status.json.spentTodayUsd) <= 0.6 + 1e-9, `spent ${String(status.json.spentTodayUsd)}: within three $0.20 caps`);
    assert.equal(up.requests.length, 3, "only the reserved requests reached the provider");
  });

  it("1: closes a run only after its requests have ended, and keeps its reservation until then", async () => {
    // The provider answers when the test lets it: the request is under way for as long as the test needs.
    const reply = gate();
    const provider = counted(turns(3, { text: "slow", usage: { input: 10, output: 100_000 }, holdUntil: reply.opened }));
    const up = await fake("openai", provider.script);
    const m = await startMeter("q", { deep: deep(up.url) }, { dayCapUsd: 0.1 });
    const token = await open(m.socket, "slow", 0.09);
    const call = post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat("deepseek-flash", 100_000));
    assert.equal(await Promise.race([provider.reached(1).then(() => "under way"), call.then(() => "answered")]), "under way");
    let closedYet = false;
    const closing = control(m.socket, "DELETE", `/runs/${token}`).then((r) => {
      closedYet = true;
      return r;
    });
    // The close has begun once its run is no longer listed as open: a round trip each look, no clock.
    let listed = true;
    while (listed) listed = ((await control(m.socket, "GET", "/runs")).json as { runs: { run: string }[] }).runs.some((r) => r.run === "slow");
    assert.equal((await control(m.socket, "POST", "/runs", { run: "more", capUsd: 0.05 })).status, 402, "the closing run's reservation still holds");
    assert.equal(closedYet, false, "the close waits for the request");
    reply.open();
    const closed = await closing;
    assert.equal((await call).status, 200);
    assert.ok(Math.abs(Number(closed.json.spentUsd) - priceOf(10, 100_000, PRICES["deepseek-flash"]!)) < 1e-12, JSON.stringify(closed.json));
  });

  it("2: forwards only POST to the one path of its kind; any other method, path or query is refused, unforwarded", async () => {
    const up = await fake("openai", turns(10));
    const upA = await fake("anthropic", turns(10));
    const m = await startMeter("r", {
      deep: deep(up.url),
      anth: { baseUrl: upA.url, format: "anthropic", keyFile: keyFile("ka", KEY_A), models: ["claude-haiku-5-5"] },
    });
    const token = await open(m.socket, "paths", 0.5);
    const auth = { authorization: `Bearer ${token}` };
    for (const [method, path] of [
      ["GET", "/deep/v1/files"],
      ["GET", "/deep/files"],
      ["POST", "/deep/files"],
      ["POST", "/deep/chat/completions?x=1"],
      ["POST", "/deep/../chat/completions"],
      ["DELETE", "/deep/chat/completions"],
      ["POST", "/anth/v1/messages/count_tokens"],
      ["POST", "/anth/v1/files"],
    ] as const) {
      const r = await post(`${m.base}${path}`, { ...auth, "x-api-key": token }, chat(), method);
      assert.equal(r.status, 404, `${method} ${path}`);
    }
    assert.equal(up.requests.length + upA.requests.length, 0, "nothing reached a provider");
    assert.equal((await post(`${m.base}/deep/chat/completions`, auth, chat())).status, 200);
  });

  it("3: refuses a key that isn't one line of printable characters, never quoting it", () => {
    for (const key of [`${KEY}\nsecond-line`, `${KEY} x`, `${KEY}\u0000`, "short"]) {
      const config: MeterConfig = {
        listen: [],
        control: join(dir.path, "bad.sock"),
        stateDir: join(dir.path, "bad-state"),
        dayCapUsd: 1,
        upstreams: { deep: deep("http://127.0.0.1:9", keyFile(`kb${Math.random()}`, key)) },
      };
      assert.throws(
        () => new Meter(config),
        (e: unknown) => e instanceof Error && /must hold one key: printable characters on one line/.test(e.message) && !e.message.includes(KEY),
      );
    }
  });

  it("3: answers every error of its own with fixed text: no exception's, no provider's", async () => {
    const m = await startMeter("s", { deep: deep("http://127.0.0.1:9") }, { upstreamTimeoutMs: 2000 });
    const token = await open(m.socket, "down", 0.5);
    const r = await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat());
    assert.equal(r.status, 502);
    assert.equal(r.text, JSON.stringify({ error: { message: "meter: the provider could not be reached" } }));
  });

  it("4, 6: hardened, won't start unless its code, node and config are root's and no one else can write them", {
    skip: process.getuid?.() === 0 ? "running as root" : false,
  }, () => {
    const configFile = join(dir.path, "hardened.json");
    const config: MeterConfig = {
      listen: [],
      control: join(dir.path, "h.sock"),
      stateDir: join(dir.path, "h-state"),
      dayCapUsd: 1,
      upstreams: { deep: deep("http://127.0.0.1:9") },
      hardened: true,
    };
    writeFileSync(configFile, JSON.stringify(config));
    assert.throws(() => new Meter(config, { configPath: configFile }), /must be root's and writable by no one else/);
  });

  it("N5: takes a key systemd hands over with group read (its ACL), but never one others can read", () => {
    const creds = join(dir.path, "creds");
    mkdirSync(creds, { recursive: true });
    const saved = process.env.CREDENTIALS_DIRECTORY;
    process.env.CREDENTIALS_DIRECTORY = creds;
    try {
      const credential = (name: string, mode: number): MeterConfig => {
        const p = join(creds, name);
        writeFileSync(p, KEY);
        chmodSync(p, mode);
        return {
          listen: [],
          control: join(dir.path, `c-${name}.sock`),
          stateDir: join(dir.path, `c-${name}-state`),
          dayCapUsd: 1,
          upstreams: { deep: { baseUrl: "http://127.0.0.1:9", format: "openai", credential: name, models: ["deepseek-flash"] } },
        };
      };
      assert.doesNotThrow(() => new Meter(credential("acl", 0o440)));
      assert.throws(() => new Meter(credential("world", 0o444)), /can be read by others/);
      // A key file of its own, outside systemd, is still its owner's alone.
      assert.throws(
        () => new Meter({ ...credential("own", 0o400), upstreams: { deep: deep("http://127.0.0.1:9", keyFile("kgroup", KEY, 0o440)) } }),
        /can be read by others/,
      );
    } finally {
      if (saved === undefined) delete process.env.CREDENTIALS_DIRECTORY;
      else process.env.CREDENTIALS_DIRECTORY = saved;
    }
  });

  it("5: refuses to start with a sign-in token for a key", () => {
    const config: MeterConfig = {
      listen: [],
      control: join(dir.path, "t.sock"),
      stateDir: join(dir.path, "t-state"),
      dayCapUsd: 1,
      upstreams: {
        anth: {
          baseUrl: "http://127.0.0.1:9",
          format: "anthropic",
          keyFile: keyFile("ko", "sk-ant-oat01-placeholder-not-a-token"),
          models: ["claude-haiku-5-5"],
        },
      },
    };
    assert.throws(() => new Meter(config), /Claude sign-in token/);
  });

  it("7: makes its control socket its own user's only (0600)", async () => {
    const m = await startMeter("u", { deep: deep("http://127.0.0.1:9") });
    assert.equal(statSync(m.socket).mode & 0o777, 0o600);
  });

  it("8: asks only for the models an upstream lists, exactly, and caps every field it logs", async () => {
    const up = await fake("openai", turns(5));
    const m = await startMeter("v", { deep: deep(up.url) });
    const token = await open(m.socket, "models", 0.5);
    const auth = { authorization: `Bearer ${token}` };
    for (const model of ["deepseek-flash-2", "xdeepseek-flash", "DeepSeek-Flash", "x".repeat(100_000)]) {
      const r = await post(`${m.base}/deep/chat/completions`, auth, chat(model));
      assert.equal(r.status, 400, model.slice(0, 20));
      assert.equal(message(r), "meter: that model isn't one this upstream may use");
    }
    assert.equal(up.requests.length, 0);
    for (const f of ["requests.jsonl", "ledger.jsonl"]) {
      const p = join(m.config.stateDir, f);
      if (existsSync(p)) for (const line of readFileSync(p, "utf8").split("\n")) assert.ok(line.length < 2000, `${f}: a line of ${line.length}`);
    }
  });

  it("9: refuses server-side tools, unforwarded", async () => {
    const upA = await fake("anthropic", turns(3));
    const up = await fake("openai", turns(3));
    const m = await startMeter("w", {
      anth: { baseUrl: upA.url, format: "anthropic", keyFile: keyFile("kw", KEY_A), models: ["claude-haiku-5-5"] },
      deep: deep(up.url),
    });
    const token = await open(m.socket, "tools", 0.5);
    const search = JSON.stringify({
      model: "claude-haiku-5-5",
      max_tokens: 100,
      stream: true,
      tools: [{ type: "web_search_20250305", name: "web_search" }],
      messages: [{ role: "user", content: "hi" }],
    });
    const r = await post(`${m.base}/anth/v1/messages`, { "x-api-key": token, "anthropic-version": "2023-06-01" }, search);
    assert.equal(r.status, 400);
    assert.equal(message(r), "meter: server-side tools aren't allowed");
    const r2 = await post(
      `${m.base}/deep/chat/completions`,
      { authorization: `Bearer ${token}` },
      JSON.stringify({ ...JSON.parse(chat()), tools: [{ type: "web_search" }] }),
    );
    assert.equal(r2.status, 400);
    assert.equal(upA.requests.length + up.requests.length, 0);
  });

  it("9: prices Anthropic's cache writes by their lifetime: five minutes at 1.25x input, an hour at 2x", async () => {
    const usage = {
      input_tokens: 1000,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 3000,
      cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2000 },
      output_tokens: 1,
    };
    const sse = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], usage } })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 200 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");
    const upA = await fake("anthropic", [{ status: 200, headers: { "content-type": "text/event-stream" }, body: sse }]);
    const m = await startMeter("x", { anth: { baseUrl: upA.url, format: "anthropic", keyFile: keyFile("kx", KEY_A), models: ["claude-haiku-5-5"] } });
    const token = await open(m.socket, "ttl", 0.5);
    const r = await post(
      `${m.base}/anth/v1/messages`,
      { "x-api-key": token, "anthropic-version": "2023-06-01" },
      JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 300, stream: true, messages: [{ role: "user", content: "hi" }] }),
    );
    assert.equal(r.status, 200);
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    const want = (1000 * 1 + 1000 * 1.25 + 2000 * 2 + 200 * 5) / 1e6;
    assert.ok(Math.abs(Number(closed.json.spentUsd) - want) < 1e-12, `${String(closed.json.spentUsd)} for ${want}`);
  });

  it("9: records a reply's usage fields, names and numbers only, for an upstream that asks it to", async () => {
    const up = await fake("openai", turns(2, { text: "secret words", usage: { input: 700, output: 90, reasoning: 30 } }));
    const m = await startMeter("y", {
      gem: { baseUrl: up.url, format: "openai", keyFile: keyFile("ky", KEY), models: ["gemini-4-neon"], recordUsageShape: true },
    });
    const token = await open(m.socket, "shape", 0.5);
    assert.equal((await post(`${m.base}/gem/chat/completions`, { authorization: `Bearer ${token}` }, chat("gemini-4-neon"))).status, 200);
    const shapes = readFileSync(join(m.config.stateDir, "usage-shapes.jsonl"), "utf8");
    assert.match(shapes, /"prompt_tokens":700/);
    assert.match(shapes, /"completion_tokens":90/);
    assert.match(shapes, /"completion_tokens_details\.reasoning_tokens":30/);
    assert.ok(!shapes.includes("secret words"));
  });

  it("10: never switches keys by itself: a provider's 401 goes back, and the next request uses the same key", async () => {
    const up = await fake("openai", [{ status: 401 }, { text: "ok" }]);
    const spare = keyFile("kspare", "sk-placeholder-spare-key");
    const m = await startMeter("z", { deep: { ...deep(up.url), spareKeyFile: spare } as Upstream });
    const token = await open(m.socket, "keys", 0.5);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat())).status, 401);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat())).status, 200);
    assert.deepEqual(
      up.requests.map((q) => q.headers.authorization),
      [`Bearer ${KEY}`, `Bearer ${KEY}`],
    );
  });

  it("11: charges a reply whose usage it can't read its whole reservation", async () => {
    const body = JSON.stringify({
      id: "x",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: "lots", completion_tokens: 5 },
    });
    const up = await fake("openai", [{ status: 200, body }]);
    const m = await startMeter("n", { deep: deep(up.url) });
    const token = await open(m.socket, "nan", 0.5);
    const request = JSON.stringify({ model: "deepseek-flash", max_tokens: 2000, messages: [{ role: "user", content: "hi" }] });
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, request)).status, 200);
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    const want = worstCaseUsd(PRICES["deepseek-flash"]!, "openai", Buffer.byteLength(request), 2000, new Date());
    assert.ok(Math.abs(Number(closed.json.spentUsd) - want) < 1e-12, `${String(closed.json.spentUsd)} for ${want}`);
  });

  it("11: refuses a body over 6 MB (a large image's base64 fits under it), and a request past the in-flight limit, with fixed text", async () => {
    // Every reply goes only when the test lets it. The 5 MB body never reaches the provider (its worst case is over the
    // run's cap), so the request that takes the slot gets a held reply and keeps the slot until the gate opens.
    const reply = gate();
    const up = await fake("openai", turns(4, { text: "slow", holdUntil: reply.opened }));
    const deadlines = testDeadlines();
    const m = await startMeter("o", { deep: deep(up.url) }, { maxInFlight: 1, deadlineTimer: deadlines.timer });
    const token = await open(m.socket, "limits", 0.5);
    const auth = { authorization: `Bearer ${token}` };
    const big = await post(
      `${m.base}/deep/chat/completions`,
      auth,
      JSON.stringify({ model: "deepseek-flash", max_tokens: 10, messages: [{ role: "user", content: "x".repeat(7 * 1024 * 1024) }] }),
    );
    assert.equal(big.status, 413);
    assert.equal(message(big), "meter: the request is too large");
    const imageSized = await post(
      `${m.base}/deep/chat/completions`,
      auth,
      JSON.stringify({ model: "deepseek-flash", max_tokens: 10, messages: [{ role: "user", content: "x".repeat(5 * 1024 * 1024) }] }),
    );
    assert.notEqual(imageSized.status, 413, "a 5 MB body (one large image in base64) is taken");
    assert.equal(imageSized.status, 402, "its worst case is over the run's cap: refused there, it uses no reply of the provider's");
    assert.equal(message(imageSized), "meter: this run's cap is reached");
    // The first request's deadline starts once it has taken the one slot (each request before it started one too).
    const taken = deadlines.started.length + 1;
    const first = post(`${m.base}/deep/chat/completions`, auth, chat());
    assert.equal(await Promise.race([deadlines.until(taken).then(() => "under way"), first.then(() => "answered")]), "under way");
    // Refused, a request takes no slot and starts no deadline: one let through fails here, not on a wait for the provider.
    const second = await Promise.race([post(`${m.base}/deep/chat/completions`, auth, chat()), deadlines.until(taken + 1).then(() => null)]);
    assert.ok(second, "the second request took no slot");
    assert.equal(second.status, 429);
    assert.equal(message(second), "meter: too many requests at once; try again");
    reply.open();
    assert.equal((await first).status, 200);
  });

  it("counts each run's requests refused for a full slot, the meter's or its own, in GET /runs and its close", async () => {
    // Each request holds its slot until the provider answers, which it does when the test lets it.
    const reply = gate();
    const up = await fake("openai", turns(6, { text: "slow", holdUntil: reply.opened }));
    const deadlines = testDeadlines();
    const m = await startMeter("slots", { deep: deep(up.url) }, { maxInFlight: 3, maxInFlightPerRun: 1, dayCapUsd: 5, deadlineTimer: deadlines.timer });
    const [mine, other, filler, third] = await Promise.all(["mine", "other", "filler", "third"].map((run) => open(m.socket, run, 0.5)));
    const send = (token: string) => post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat());
    const held = [send(mine!), send(other!)];
    // A request's deadline starts once it has taken its slot. One the slots refuse starts none: one let through fails
    // here, not on a wait for the provider.
    const taken = async (n: number): Promise<void> => {
      assert.equal(await Promise.race([deadlines.until(n).then(() => "under way"), ...held.map((h) => h.then(() => "answered"))]), "under way");
    };
    const turnedAway = (token: string): Promise<number | "took a slot"> =>
      Promise.race([send(token).then((r) => r.status), deadlines.until(deadlines.started.length + 1).then(() => "took a slot" as const)]);
    await taken(2);
    // Two of the meter's three slots taken: its own one is, so it's refused for its own (runBusy).
    assert.equal(await turnedAway(mine!), 429);
    held.push(send(filler!));
    await taken(3);
    // All three taken: refused for the meter's (busy).
    assert.equal(await turnedAway(third!), 429);
    reply.open();
    await Promise.all(held);
    const runs = (await control(m.socket, "GET", "/runs")).json.runs as { run: string; refused: Record<string, number> }[];
    const refused = Object.fromEntries(runs.map((r) => [r.run, r.refused]));
    assert.deepEqual(refused.mine, { runCap: 0, dayCap: 0, busy: 0, runBusy: 1 });
    assert.deepEqual(refused.third, { runCap: 0, dayCap: 0, busy: 1, runBusy: 0 });
    const closed = await control(m.socket, "DELETE", `/runs/${mine}`);
    assert.deepEqual(closed.json.refused, { runCap: 0, dayCap: 0, busy: 0, runBusy: 1 });
  });

  it("11: gives up on a provider that stops answering, with fixed text, and charges the reservation", async () => {
    const up = await fake("openai", [{ text: "late", delayMs: 3000 }]);
    const m = await startMeter("t2", { deep: deep(up.url) }, { upstreamTimeoutMs: 300 });
    const token = await open(m.socket, "timeout", 0.5);
    const body = chat();
    const r = await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, body);
    assert.equal(r.status, 504);
    assert.equal(message(r), "meter: the provider didn't answer in time");
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    const want = worstCaseUsd(PRICES["deepseek-flash"]!, "openai", Buffer.byteLength(body), 1000, new Date());
    assert.ok(Math.abs(Number(closed.json.spentUsd) - want) < 1e-12, `${String(closed.json.spentUsd)} for ${want}`);
  });

  it("N4: takes a request's slot before reading its body: past the in-flight limit, it is refused before its body comes", async () => {
    const up = await fake("openai", turns(3, { text: "slow", delayMs: 800 }));
    const m = await startMeter("n4", { deep: deep(up.url) }, { maxInFlight: 1 });
    const token = await open(m.socket, "slots", 0.5);
    const first = post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat());
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await withheldBody(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, 500), 429, "refused at once, its body never read");
    assert.equal((await first).status, 200);
  });

  /** A provider that sends its whole reply, end marker included, then holds the stream open until the meter's connection goes. */
  const holdingProvider = async (reply: string): Promise<{ url: string; close(): Promise<void> }> => {
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(reply);
      res.on("close", () => res.end());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const handle = {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    };
    servers.push(handle);
    return handle;
  };
  /** A client that reads until it has seen `marker`, then leaves, as OpenCode's does at [DONE]: the text it read. */
  const readUntil = (url: string, headers: Record<string, string>, body: string, marker: string): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      let text = "";
      const req = request(url, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
        res.setEncoding("utf8");
        res.on("data", (d: string) => {
          text += d;
          if (text.includes(marker)) {
            req.destroy();
            resolve(text);
          }
        });
      });
      req.on("error", (error) => (text.includes(marker) ? resolve(text) : reject(error)));
      req.end(body);
    });
  const lastRow = (stateDir: string): { usageKnown: boolean } =>
    readFileSync(join(stateDir, "requests.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { usageKnown: boolean })
      .at(-1)!;

  // OpenCode's client closes once it has read [DONE]; DeepSeek can keep its reply open after it (keep-alive comments). The
  // counts were relayed whole, so the request is priced by them, not charged its reservation (trial 1, 13 Dec: 31 of 105).
  it("prices a reply whose client leaves after [DONE] by its counts, while the provider still holds the stream open", async () => {
    const data = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;
    const up = await holdingProvider(
      data({ choices: [{ index: 0, delta: { role: "assistant", content: "done" } }] }) +
        data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        data({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 200 } }) +
        "data: [DONE]\n\n",
    );
    const m = await startMeter("after-done", { deep: deep(up.url) });
    const token = await open(m.socket, "after-done", 0.5);
    const seen = await readUntil(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat(), "data: [DONE]");
    assert.ok(seen.includes('"prompt_tokens":1000'), "the client got the counts");
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    assert.equal(closed.status, 200);
    const want = priceOf(1000, 200, PRICES["deepseek-flash"]!);
    assert.ok(Math.abs(Number(closed.json.spentUsd) - want) < 1e-12, `priced by its counts: ${String(closed.json.spentUsd)} for ${want}`);
    assert.equal(lastRow(m.config.stateDir).usageKnown, true);
  });

  // The end marker alone proves nothing: a provider that sends no usage chunk leaves no counts, and the reservation stands.
  it("keeps charging the reservation for a reply that ends with [DONE] but carries no counts", async () => {
    const data = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;
    const up = await holdingProvider(
      data({ choices: [{ index: 0, delta: { role: "assistant", content: "done" } }] }) +
        data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        "data: [DONE]\n\n",
    );
    const m = await startMeter("no-usage", { deep: deep(up.url) });
    const token = await open(m.socket, "no-usage", 0.5);
    const body = chat();
    await readUntil(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, body, "data: [DONE]");
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    assert.equal(closed.status, 200);
    const want = worstCaseUsd(PRICES["deepseek-flash"]!, "openai", Buffer.byteLength(body), 1000, new Date());
    assert.ok(Math.abs(Number(closed.json.spentUsd) - want) < 1e-12, `charged its reservation: ${String(closed.json.spentUsd)} for ${want}`);
    assert.equal(lastRow(m.config.stateDir).usageKnown, false);
  });

  it("prices an Anthropic-style reply whose client leaves after message_stop by its counts", async () => {
    const event = (type: string, o: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`;
    const up = await holdingProvider(
      event("message_start", { message: { usage: { input_tokens: 1000, output_tokens: 1 } } }) +
        event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 200 } }) +
        event("message_stop", {}),
    );
    const m = await startMeter("after-stop", { anth: anthUp(up.url) });
    const token = await open(m.socket, "after-stop", 0.5);
    const body = JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 1000, stream: true, messages: [{ role: "user", content: "hi" }] });
    await readUntil(`${m.base}/anth/v1/messages`, { "x-api-key": token, "anthropic-version": "2023-06-01" }, body, "message_stop");
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    assert.equal(closed.status, 200);
    const want = priceOf(1000, 200, PRICES["claude-haiku-5-5"]!);
    assert.ok(Math.abs(Number(closed.json.spentUsd) - want) < 1e-12, `priced by its counts: ${String(closed.json.spentUsd)} for ${want}`);
    assert.equal(lastRow(m.config.stateDir).usageKnown, true);
  });

  // systemd counted invmeter started before it listened (Type=simple): a check straight after a restart met no socket.
  // Under Type=notify it is ready once every listener and the control socket answer, and only then.
  it("tells systemd it is ready once the control socket answers, and only where systemd asks (NOTIFY_SOCKET)", async () => {
    const config: MeterConfig = {
      listen: ["127.0.0.1:0"],
      control: join(dir.path, "ready.sock"),
      stateDir: join(dir.path, "ready-state"),
      dayCapUsd: 1,
      upstreams: {},
      prices: PRICES,
    };
    const told: { args: string[]; answered: Promise<number> }[] = [];
    const meter = new Meter(config);
    meters.push(meter);
    await startAndNotify(meter, { NOTIFY_SOCKET: "/run/systemd/notify" }, (args) => {
      // What the control socket says at the moment systemd is told.
      told.push({ args, answered: control(config.control, "GET", "/status").then((r) => r.status) });
    });
    assert.deepEqual(
      told.map((t) => t.args),
      [["--ready", `--pid=${process.pid}`]],
    );
    assert.equal(await told[0]!.answered, 200, "the control socket answered when systemd was told");
    const quiet = new Meter({ ...config, control: join(dir.path, "quiet.sock"), stateDir: join(dir.path, "quiet-state") });
    meters.push(quiet);
    const none: string[][] = [];
    await startAndNotify(quiet, {}, (args) => none.push(args));
    assert.deepEqual(none, [], "not run under systemd: no notice");
  });

  it("says on stderr, once, when systemd-notify can't be run or fails, and the meter still runs", async () => {
    // Without the line, a start that then times out says nothing in the journal about why.
    const cases = [
      { name: "missing", command: join(dir.path, "no-such-systemd-notify"), said: "status none, error ENOENT" },
      { name: "failing", command: "false", said: "status 1, error none" },
    ];
    for (const { name, command, said } of cases) {
      const config: MeterConfig = {
        listen: ["127.0.0.1:0"],
        control: join(dir.path, `${name}.sock`),
        stateDir: join(dir.path, `${name}-state`),
        dayCapUsd: 1,
        upstreams: {},
        prices: PRICES,
      };
      const meter = new Meter(config);
      meters.push(meter);
      const lines: string[] = [];
      await startAndNotify(meter, { NOTIFY_SOCKET: "/run/systemd/notify" }, (args) => systemdNotify(args, command, (line) => lines.push(line)));
      assert.deepEqual(lines, [`meter: systemd-notify --ready --pid=${process.pid} failed (${said}): systemd won't see the meter as started\n`]);
      assert.equal((await control(config.control, "GET", "/status")).status, 200, `${name}: the meter still runs`);
    }
    const quiet: string[] = [];
    systemdNotify(["--ready"], "true", (line) => quiet.push(line));
    assert.deepEqual(quiet, [], "a notice that went through says nothing");
  });

  it("installs invmeter as a notify unit, so systemctl start and restart return once it answers", () => {
    const install = readFileSync(join(ROOT, "bench/meter/install-ultra.sh"), "utf8");
    assert.match(install, /^Type=notify$/mu);
    assert.match(install, /^NotifyAccess=all$/mu, "systemd-notify runs as the proxy's child");
    assert.doesNotMatch(install, /^Type=simple$/mu);
  });

  it("N1: a client that stops reading holds its slot no longer than the deadline, and its run still closes", async () => {
    const stream = await endless();
    const up = await fake("openai", turns(3));
    const deadlines = testDeadlines();
    const m = await startMeter(
      "n1",
      { endless: deep(stream.url), deep: deep(up.url) },
      { maxInFlight: 1, upstreamTimeoutMs: 400, deadlineTimer: deadlines.timer },
    );
    const stalledToken = await open(m.socket, "stalled", 0.5);
    const token = await open(m.socket, "next", 0.5);
    const body = chat();
    const stalled = await stalledReader(`${m.base}/endless/chat/completions`, { authorization: `Bearer ${stalledToken}` }, body);
    try {
      assert.equal(stalled.status, 200);
      assert.deepEqual(
        deadlines.started.map((d) => d.ms),
        [400],
        "the stalled request's deadline, as configured",
      );
      const next = (): Promise<{ status: number }> => post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat());
      assert.equal((await next()).status, 429, "until its deadline, the stalled request holds its slot");
      deadlines.started[0]!.fire();
      assert.equal((await next()).status, 200, "the stalled request's slot came back at its deadline");
      const runs = (await control(m.socket, "GET", "/runs")).json as { runs: { run: string; inFlight: number }[] };
      assert.equal(runs.runs.find((r) => r.run === "stalled")?.inFlight, 0, "nothing of its run is under way, so its close needn't wait");
      const closed = await control(m.socket, "DELETE", `/runs/${stalledToken}`);
      assert.equal(closed.status, 200, "the stalled request's run closed");
      const want = worstCaseUsd(PRICES["deepseek-flash"]!, "openai", Buffer.byteLength(body), 1000, new Date());
      assert.ok(Math.abs(Number(closed.json.spentUsd) - want) < 1e-12, `charged its reservation: ${String(closed.json.spentUsd)} for ${want}`);
    } finally {
      stalled.req.destroy();
      await stream.close();
    }
  });

  it("N1: a client that withholds its body is answered at the deadline, and its slot comes back", async () => {
    const up = await fake("openai", turns(3));
    const deadlines = testDeadlines();
    const m = await startMeter("n1b", { deep: deep(up.url) }, { maxInFlight: 1, upstreamTimeoutMs: 400, deadlineTimer: deadlines.timer });
    const token = await open(m.socket, "withheld", 0.5);
    const answer = withheldBody(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, 10_000);
    assert.equal(await Promise.race([deadlines.until(1).then(() => "started"), answer]), "started", "its slot taken, its deadline started");
    assert.deepEqual(
      deadlines.started.map((d) => d.ms),
      [400],
    );
    deadlines.started[0]!.fire();
    assert.equal(await answer, 408);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat())).status, 200);
  });

  it("N1: closing a run waits a bounded time, then ends its requests still under way, charging their reservations", async () => {
    // The provider never answers and the deadline never fires (the test holds both), so only the close's bound can
    // end the request: the close coming back at all shows the bound.
    const provider = counted(turns(2, { text: "late", holdUntil: gate().opened }));
    const up = await fake("openai", provider.script);
    const m = await startMeter("n1c", { deep: deep(up.url) }, { closeWaitMs: 300, deadlineTimer: testDeadlines().timer });
    const token = await open(m.socket, "closing", 0.5);
    const body = chat();
    const call = post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, body);
    assert.equal(await Promise.race([provider.reached(1).then(() => "under way"), call.then(() => "answered")]), "under way");
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    // Its reservation first: a close that hadn't ended the request would have settled nothing, and its call would hang.
    const want = worstCaseUsd(PRICES["deepseek-flash"]!, "openai", Buffer.byteLength(body), 1000, new Date());
    assert.ok(Math.abs(Number(closed.json.spentUsd) - want) < 1e-12, `${String(closed.json.spentUsd)} for ${want}`);
    const r = await call;
    assert.equal(r.status, 409);
    assert.equal(message(r), "meter: its run was closed while it was under way");
  });

  /** IA's own first request for a family (test/golden/requests), the request the proxy must take as it is. */
  const golden = (name: "anthropic" | "deepseek" | "deepseek-thinking-off" | "deepseek-effort-low" | "gemini"): Record<string, unknown> =>
    (JSON.parse(readFileSync(join(ROOT, "test", "golden", "requests", `${name}.json`), "utf8")) as { body: Record<string, unknown> }).body;
  const anthUp = (url: string, model = "claude-haiku-5-5"): Upstream => ({
    baseUrl: url,
    format: "anthropic",
    keyFile: keyFile(`ka${Math.random()}`, KEY_A),
    models: [model],
  });
  /** A request whose reply may be cut off: its status, and its text as far as it came. */
  const postCut = async (url: string, headers: Record<string, string>, body: string): Promise<{ status: number; text: string; cut: boolean }> => {
    let r: Response;
    try {
      r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    } catch {
      return { status: 0, text: "", cut: true };
    }
    try {
      return { status: r.status, text: await r.text(), cut: false };
    } catch {
      return { status: r.status, text: "", cut: true };
    }
  };

  it("N2: takes IA's own requests as they are, and its allow lists are exactly their top-level fields", async () => {
    const { BODY_FIELDS } = (await import("../bench/meter/proxy.ts")) as { BODY_FIELDS?: Record<string, readonly string[]> };
    assert.ok(BODY_FIELDS, "the proxy has allow lists");
    // Chat Completions: the fields of every golden request in that format, DeepSeek's thinking switch among them. Its
    // reasoning effort isn't on the list: it is DeepSeek's alone, taken by its own rule (the test after this one).
    const openai = ["deepseek", "deepseek-thinking-off", "deepseek-effort-low", "gemini"] as const;
    const fields = [...new Set(openai.flatMap((name) => Object.keys(golden(name))))];
    assert.deepEqual([...BODY_FIELDS.openai!].sort(), fields.filter((k) => k !== "reasoning_effort").sort());
    assert.ok(fields.includes("reasoning_effort") && !Object.hasOwn(golden("gemini"), "reasoning_effort"), "only a DeepSeek golden carries it");
    assert.deepEqual([...BODY_FIELDS.anthropic!].sort(), Object.keys(golden("anthropic")).sort());
    const { NESTED_FIELDS } = (await import("../bench/meter/proxy.ts")) as { NESTED_FIELDS?: Record<string, readonly string[]> };
    assert.ok(NESTED_FIELDS, "the proxy has nested allow lists");
    const nested: Record<string, Set<string>> = {};
    for (const name of [...openai, "anthropic"] as const) {
      for (const [k, v] of Object.entries(golden(name)))
        if (v && typeof v === "object" && !Array.isArray(v)) for (const n of Object.keys(v)) (nested[k] ??= new Set()).add(n);
    }
    assert.deepEqual(
      Object.fromEntries(Object.entries(NESTED_FIELDS).map(([k, v]) => [k, [...v].sort()])),
      Object.fromEntries(Object.entries(nested).map(([k, v]) => [k, [...v].sort()])),
      "nested keys: exactly the goldens'",
    );
    const up = await fake("openai", turns(5));
    const upA = await fake("anthropic", turns(2));
    const m = await startMeter(
      "g",
      { deepseek: deep(up.url), gem: { ...deep(up.url), models: [String(golden("gemini").model)] }, anth: anthUp(upA.url, String(golden("anthropic").model)) },
      { dayCapUsd: 10 },
    );
    const token = await open(m.socket, "golden", 5);
    for (const [route, family, headers] of [
      ["deepseek/chat/completions", "deepseek", { authorization: `Bearer ${token}` }],
      ["deepseek/chat/completions", "deepseek-thinking-off", { authorization: `Bearer ${token}` }],
      ["deepseek/chat/completions", "deepseek-effort-low", { authorization: `Bearer ${token}` }],
      ["gem/chat/completions", "gemini", { authorization: `Bearer ${token}` }],
      ["anth/v1/messages", "anthropic", { "x-api-key": token, "anthropic-version": "2023-06-01" }],
    ] as const) {
      const r = await post(`${m.base}/${route}`, headers, JSON.stringify(golden(family)));
      assert.equal(r.status, 200, `${family}: ${r.text.slice(0, 200)}`);
    }
    assert.deepEqual(
      up.requests.map((r) => (r.body as { thinking?: unknown }).thinking).filter(Boolean),
      [{ type: "disabled" }],
      "the switch reaches DeepSeek as IA sent it",
    );
    assert.deepEqual(
      up.requests.map((r) => (r.body as { reasoning_effort?: unknown }).reasoning_effort).filter(Boolean),
      ["low"],
      "the effort reaches DeepSeek as IA sent it",
    );
  });

  describe("reasoning_effort, per upstream: DeepSeek's takes none, low or high from IA's own runs, every other refuses it", () => {
    /**
     * A meter with DeepSeek's two upstreams, as install-ultra.sh names them, and Gemini's as it shapes it: its reasoning
     * reserved apart from max_tokens (reasoningApart, thinkingAllowance), where an effort's cost isn't bounded by it.
     */
    const effortMeter = async (name: string) => {
      const up = await fake("openai", turns(3));
      const upG = await fake("openai", turns(1));
      const upA = await fake("anthropic", turns(1));
      const m = await startMeter(
        name,
        {
          deepseek: deep(up.url),
          gemini: { ...deep(upG.url), models: ["models/gemini-4-neon"], reasoningApart: true, thinkingAllowance: 65_536 },
          "deepseek-anthropic": anthUp(upA.url, "deepseek-flash"),
        },
        { dayCapUsd: 10 },
      );
      const ia = await open(m.socket, `${name}-ia`, 5);
      const ask = (route: string, effort: unknown, model = "deepseek-flash", token = ia) =>
        post(
          `${m.base}/${route}/chat/completions`,
          { authorization: `Bearer ${token}` },
          JSON.stringify({ ...golden("deepseek-effort-low"), model, reasoning_effort: effort }),
        );
      return { m, up, upG, upA, ia, ask };
    };
    const named = (effort: unknown) =>
      `meter: reasoning_effort ${JSON.stringify(String(effort))} isn't allowed: only none, low or high, which can't raise the bill above DeepSeek's default (high)`;
    const stray = 'meter: the request field "reasoning_effort" isn\'t allowed';

    it("DeepSeek's upstream takes none, low and high from IA's own runs, as sent", async () => {
      const { up, ask } = await effortMeter("effort-taken");
      // Thinking off, DeepSeek's low, and its default (high).
      for (const effort of ["none", "low", "high"]) assert.equal((await ask("deepseek", effort)).status, 200, effort);
      assert.deepEqual(
        up.requests.map((r) => (r.body as { reasoning_effort?: unknown }).reasoning_effort),
        ["none", "low", "high"],
      );
    });

    it("max on DeepSeek's upstream, and xhigh and every other level: a 400 that names it, and nothing goes out", async () => {
      const { up, ask } = await effortMeter("effort-levels");
      for (const effort of ["max", "xhigh", "medium", "minimal", "HIGH"]) {
        const r = await ask("deepseek", effort);
        assert.deepEqual([r.status, message(r)], [400, named(effort)], effort);
      }
      assert.equal(up.requests.length, 0);
    });

    it("a value that isn't a string, on DeepSeek's upstream: a 400 that names it", async () => {
      const { up, ask } = await effortMeter("effort-types");
      for (const effort of [3, true, null]) {
        const r = await ask("deepseek", effort);
        assert.deepEqual([r.status, message(r)], [400, named(effort)], String(effort));
      }
      assert.equal(up.requests.length, 0);
    });

    it("low on a Gemini-shaped upstream: refused, where reasoning isn't inside max_tokens", async () => {
      const { upG, ask } = await effortMeter("effort-gemini");
      const r = await ask("gemini", "low", "models/gemini-4-neon");
      assert.deepEqual([r.status, message(r)], [400, stray]);
      assert.equal(upG.requests.length, 0);
    });

    it("low on the Anthropic format, DeepSeek's own endpoint for it included: refused", async () => {
      const { m, upA, ia } = await effortMeter("effort-anthropic");
      const body = { ...golden("anthropic"), model: "deepseek-flash", reasoning_effort: "low" };
      const r = await post(`${m.base}/deepseek-anthropic/v1/messages`, { "x-api-key": ia, "anthropic-version": "2023-06-01" }, JSON.stringify(body));
      assert.deepEqual([r.status, message(r)], [400, stray]);
      assert.equal(upA.requests.length, 0);
    });

    it("low in another harness's run, on DeepSeek's upstream: refused, as IA's alone", async () => {
      const { m, up, ask } = await effortMeter("effort-client");
      const opened = await control(m.socket, "POST", "/runs", { run: "effort-opencode", capUsd: 5, client: "opencode" });
      assert.equal(opened.status, 200, JSON.stringify(opened.json));
      const r = await ask("deepseek", "low", "deepseek-flash", String(opened.json.token));
      assert.deepEqual([r.status, message(r)], [400, stray]);
      assert.equal(up.requests.length, 0);
    });
  });

  it("N2: refuses every other top-level field, n above 1, speed and beta headers, forwarding none of them", async () => {
    const up = await fake("openai", turns(3));
    const upA = await fake("anthropic", turns(3));
    const m = await startMeter("f", { deep: deep(up.url), anth: anthUp(upA.url) });
    const token = await open(m.socket, "fields", 0.5);
    const deepAuth = { authorization: `Bearer ${token}` };
    const anthAuth = { "x-api-key": token, "anthropic-version": "2023-06-01" };
    const field = (name: string): string => `meter: the request field "${name}" isn't allowed`;
    const toDeep: [Record<string, unknown>, string][] = [
      [{ n: 2 }, "meter: n above 1 isn't allowed"],
      [{ speed: "fast" }, "meter: speed isn't allowed: only the standard speed is metered"],
      [{ service_tier: "priority" }, field("service_tier")],
      [{ max_completion_tokens: 100 }, field("max_completion_tokens")],
      [{ logprobs: true }, field("logprobs")],
    ];
    for (const [extra, want] of toDeep) {
      const r = await post(`${m.base}/deep/chat/completions`, deepAuth, JSON.stringify({ ...JSON.parse(chat()), ...extra }));
      assert.deepEqual([r.status, message(r)], [400, want], JSON.stringify(extra));
    }
    const toAnth: [Record<string, unknown>, string][] = [
      [{ speed: "fast" }, "meter: speed isn't allowed: only the standard speed is metered"],
      [{ inference_geo: "us" }, field("inference_geo")],
      [{ fallbacks: "default" }, field("fallbacks")],
      [{ context_management: { edits: [] } }, field("context_management")],
      [{ cache_control: { type: "ephemeral" } }, field("cache_control")],
      [{ service_tier: "auto" }, field("service_tier")],
    ];
    for (const [extra, want] of toAnth) {
      const r = await post(
        `${m.base}/anth/v1/messages`,
        anthAuth,
        JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }], ...extra }),
      );
      assert.deepEqual([r.status, message(r)], [400, want], JSON.stringify(extra));
    }
    const beta = await post(
      `${m.base}/anth/v1/messages`,
      { ...anthAuth, "anthropic-beta": "fast-mode-2026-02-01" },
      JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }),
    );
    assert.deepEqual([beta.status, message(beta)], [400, "meter: beta headers aren't allowed"]);
    assert.equal(up.requests.length + upA.requests.length, 0, "nothing reached a provider");
  });

  it("refuses a nested key IA doesn't send, in output_config, stream_options or thinking, by its dotted name", async () => {
    const up = await fake("openai", turns(3));
    const upA = await fake("anthropic", turns(3));
    const m = await startMeter("nest", { deep: deep(up.url), anth: anthUp(upA.url, "claude-opus-5-5") });
    const token = await open(m.socket, "nested", 0.5);
    const anth = (extra: Record<string, unknown>): string =>
      JSON.stringify({ model: "claude-opus-5-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }], ...extra });
    const anthAuth = { "x-api-key": token, "anthropic-version": "2023-06-01" };
    for (const [extra, name] of [
      [{ output_config: { effort: "high", task_budget: { type: "tokens", total: 20000 } } }, "output_config.task_budget"],
      [{ output_config: { format: { type: "json_schema" } } }, "output_config.format"],
      [{ output_config: "high" }, "output_config"],
    ] as const) {
      const r = await post(`${m.base}/anth/v1/messages`, anthAuth, anth({ ...extra }));
      assert.deepEqual([r.status, message(r)], [400, `meter: the request field "${name}" isn't allowed`], JSON.stringify(extra));
    }
    const r = await post(
      `${m.base}/deep/chat/completions`,
      { authorization: `Bearer ${token}` },
      JSON.stringify({ ...JSON.parse(chat()), stream_options: { include_usage: true, continuous_usage_stats: true } }),
    );
    assert.deepEqual([r.status, message(r)], [400, 'meter: the request field "stream_options.continuous_usage_stats" isn\'t allowed']);
    // DeepSeek's thinking switch is its type alone: a budget, or the switch as a bare string, isn't what IA sends.
    for (const [thinking, name] of [
      [{ type: "enabled", budget_tokens: 32000 }, "thinking.budget_tokens"],
      ["disabled", "thinking"],
    ] as const) {
      const t = await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, JSON.stringify({ ...JSON.parse(chat()), thinking }));
      assert.deepEqual([t.status, message(t)], [400, `meter: the request field "${name}" isn't allowed`], JSON.stringify(thinking));
    }
    assert.equal(up.requests.length + upA.requests.length, 0, "nothing reached a provider");
    assert.equal((await post(`${m.base}/anth/v1/messages`, anthAuth, anth({ output_config: { effort: "high" } }))).status, 200, "IA's own output_config goes");
  });

  it("reserves a Gemini reply's thinking on top of max_tokens: its upstream's thinkingAllowance", async () => {
    const up = await fake("openai", turns(2));
    const m = await startMeter("think", { gem: { ...deep(up.url), models: ["gemini-4-neon"], thinkingAllowance: 65_536 } as Upstream }, { dayCapUsd: 10 });
    const token = await open(m.socket, "thinking", 5);
    const body = chat("gemini-4-neon", 1000);
    assert.equal((await post(`${m.base}/gem/chat/completions`, { authorization: `Bearer ${token}` }, body)).status, 200);
    const reserved = readFileSync(join(m.config.stateDir, "requests.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { reservedUsd: number })
      .at(-1)!;
    const want = worstCaseUsd(PRICES["gemini-4-neon"]!, "openai", Buffer.byteLength(body), 1000 + 65_536, new Date());
    assert.ok(Math.abs(reserved.reservedUsd - want) < 1e-9, `reserved ${reserved.reservedUsd} for ${want}`);
  });

  it("N2: refuses content the provider would fetch itself, a URL or a file, and takes it inline", async () => {
    const up = await fake("openai", turns(3));
    const upA = await fake("anthropic", turns(3));
    const m = await startMeter("c", { deep: deep(up.url), anth: anthUp(upA.url) });
    const token = await open(m.socket, "content", 0.5);
    const url = "meter: content must be inline (base64), never a URL or a file";
    const kind = "meter: that kind of content isn't allowed";
    const toDeep = (parts: unknown[]): string =>
      JSON.stringify({ ...JSON.parse(chat()), messages: [{ role: "user", content: [{ type: "text", text: "see" }, ...parts] }] });
    for (const [parts, want] of [
      [[{ type: "image_url", image_url: { url: "https://example.com/a.png" } }], url],
      [[{ type: "file", file: { file_id: "file-1" } }], kind],
      [[{ type: "input_audio", input_audio: { data: "AA==", format: "wav" } }], kind],
    ] as const) {
      const r = await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, toDeep([...parts]));
      assert.deepEqual([r.status, message(r)], [400, want], JSON.stringify(parts));
    }
    const toAnth = (content: unknown[]): string =>
      JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 100, stream: true, messages: [{ role: "user", content }] });
    const anthAuth = { "x-api-key": token, "anthropic-version": "2023-06-01" };
    for (const [content, want] of [
      [[{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }], url],
      [[{ type: "image", source: { type: "file", file_id: "file_1" } }], url],
      [[{ type: "tool_result", tool_use_id: "t1", content: [{ type: "image", source: { type: "url", url: "https://example.com/b.png" } }] }], url],
      [[{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" } }], kind],
    ] as const) {
      const r = await post(`${m.base}/anth/v1/messages`, anthAuth, toAnth([...content]));
      assert.deepEqual([r.status, message(r)], [400, want], JSON.stringify(content));
    }
    assert.equal(up.requests.length + upA.requests.length, 0, "nothing reached a provider");
    const png = "iVBORw0KGgo=";
    assert.equal(
      (
        await post(
          `${m.base}/deep/chat/completions`,
          { authorization: `Bearer ${token}` },
          toDeep([{ type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }]),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await post(
          `${m.base}/anth/v1/messages`,
          anthAuth,
          toAnth([
            { type: "image", source: { type: "base64", media_type: "image/png", data: png } },
            { type: "text", text: "see" },
          ]),
        )
      ).status,
      200,
    );
  });

  it("N2: stops a run whose reply comes at a speed or tier other than the standard one, charging at least twice its counts", async () => {
    const start = (usage: Record<string, unknown>): string =>
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], usage } })}\n\n`;
    const fast = `${start({ input_tokens: 1000, output_tokens: 1, service_tier: "standard", speed: "fast" })}event: message_stop\ndata: {"type":"message_stop"}\n\n`;
    const upA = await fake("anthropic", [{ status: 200, headers: { "content-type": "text/event-stream" }, body: fast }, { text: "never sent" }]);
    const tier = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", service_tier: "priority", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`;
    const up = await fake("openai", [{ status: 200, headers: { "content-type": "text/event-stream" }, body: tier }, { text: "never sent" }]);
    const m = await startMeter("sp", { anth: anthUp(upA.url), deep: deep(up.url) });
    const anthAuth = (t: string): Record<string, string> => ({ "x-api-key": t, "anthropic-version": "2023-06-01" });
    const request = JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] });
    const token = await open(m.socket, "speed", 0.5);
    const first = await postCut(`${m.base}/anth/v1/messages`, anthAuth(token), request);
    assert.ok(!first.text.includes("message_start"), "the fast reply isn't passed on");
    assert.deepEqual([first.status, message(first)], [502, "meter: the provider replied at a speed or tier other than the standard one; this run is stopped"]);
    const next = await post(`${m.base}/anth/v1/messages`, anthAuth(token), request);
    assert.deepEqual([next.status, message(next)], [403, "meter: this run is stopped: a reply came at a speed or tier other than the standard one"]);
    assert.equal(upA.requests.length, 1, "nothing more reached the provider");
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    const worst = worstCaseUsd(PRICES["claude-haiku-5-5"]!, "anthropic", Buffer.byteLength(request), 100, new Date());
    // It ended with message_start's counts alone, partial: unknown, so its reservation, twice for the speed.
    assert.ok(Math.abs(Number(closed.json.spentUsd) - 2 * worst) < 1e-12, `${String(closed.json.spentUsd)} for ${2 * worst}`);
    // OpenAI-style: a tier other than the default, on any chunk.
    const token2 = await open(m.socket, "tier", 0.5);
    assert.equal((await postCut(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token2}` }, chat())).status, 502);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token2}` }, chat())).status, 403);
    assert.equal(up.requests.length, 1);
  });

  it("charges an Anthropic-style stream its whole reservation when no final output count comes after message_start", async () => {
    const start = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], usage: { input_tokens: 1000, output_tokens: 1 } } })}\n\n`;
    const delta = `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`;
    const stop = `event: message_stop\ndata: {"type":"message_stop"}\n\n`;
    const finalDelta = `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } })}\n\n`;
    const sse = { status: 200, headers: { "content-type": "text/event-stream" } };
    const upA = await fake("anthropic", [
      { ...sse, body: `${start}${delta}${stop}` },
      { ...sse, body: `${start}${finalDelta}${stop}` },
    ]);
    const m = await startMeter("partial", { anth: anthUp(upA.url) });
    const request = JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] });
    const worst = worstCaseUsd(PRICES["claude-haiku-5-5"]!, "anthropic", Buffer.byteLength(request), 100, new Date());
    const spentBy = async (run: string): Promise<number> => {
      const token = await open(m.socket, run, 0.5);
      assert.equal((await post(`${m.base}/anth/v1/messages`, { "x-api-key": token, "anthropic-version": "2023-06-01" }, request)).status, 200);
      return Number((await control(m.socket, "DELETE", `/runs/${token}`)).json.spentUsd);
    };
    const partial = await spentBy("partial");
    assert.ok(Math.abs(partial - worst) < 1e-12, `${partial} for its reservation ${worst}`);
    // With its final count, the reply is charged its own counts.
    const whole = await spentBy("whole");
    assert.ok(Math.abs(whole - priceOf(1000, 7, PRICES["claude-haiku-5-5"]!)) < 1e-12, `${whole}`);
  });

  it("N2: takes Claude Code's and OpenCode's own requests only in runs opened for them, by their client's profile", async () => {
    const upA = await fake("anthropic", turns(4));
    const up = await fake("openai", turns(4));
    const upOther = await fake("anthropic", turns(2));
    const m = await startMeter(
      "clients",
      { "deepseek-anthropic": anthUp(upA.url, "deepseek-flash"), deepseek: deep(up.url), anthropic: anthUp(upOther.url, "deepseek-flash") },
      { dayCapUsd: 10 },
    );
    type Captured = { path: string; headers: Record<string, string>; body: Record<string, unknown> };
    const fixture = (name: string): Captured => JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "meter-clients", `${name}.json`), "utf8")) as Captured;
    const cc = fixture("claude-code");
    const oc = fixture("opencode");
    const title = fixture("opencode-title");
    // As each harness posts through the meter: Claude Code to <base>/v1/messages?beta=true, OpenCode to <base>/chat/completions.
    const send = (token: string, f: Captured, headers: Record<string, string> = {}, body = f.body) =>
      f.path.startsWith("/v1/messages")
        ? post(`${m.base}/deepseek-anthropic${f.path}`, { ...f.headers, "x-api-key": token, ...headers }, JSON.stringify(body))
        : post(`${m.base}/deepseek/chat/completions`, { ...f.headers, authorization: `Bearer ${token}`, ...headers }, JSON.stringify(body));
    const openFor = async (run: string, capUsd: number, client?: string): Promise<string> => {
      const r = await control(m.socket, "POST", "/runs", { run, capUsd, ...(client === undefined ? {} : { client }) });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return String(r.json.token);
    };

    // A run of IA's: Claude Code's query and betas, and OpenCode's title request without max_tokens, are refused.
    const ia = await openFor("ia", 2);
    const asIa = await send(ia, cc);
    assert.deepEqual([asIa.status, message(asIa)], [404, "meter: no such route"]);
    const titleAsIa = await send(ia, title);
    assert.deepEqual([titleAsIa.status, message(titleAsIa)], [400, "meter: the request must give max_tokens, a whole number"]);
    assert.equal((await send(ia, oc)).status, 200, "OpenCode's turn is within IA's own fields");

    // A run of Claude Code's: its request goes through as sent, betas included; another beta or field stays refused.
    const claude = await openFor("claude", 2, "claude-code");
    const taken = await send(claude, cc);
    assert.equal(taken.status, 200, taken.text);
    const got = upA.requests.at(-1)!;
    assert.equal(got.path, "/v1/messages", "the query stays at the meter");
    // The five betas in Anthropic's reference go on; the two it doesn't document never reach the provider.
    assert.equal(
      got.headers["anthropic-beta"],
      "interleaved-thinking-2025-05-14,context-management-2025-06-27,mid-conversation-tool-changes-2026-07-01,advanced-tool-use-2025-11-20,effort-2025-11-24",
    );
    assert.deepEqual(CLIENTS["claude-code"].betas, [
      "interleaved-thinking-2025-05-14",
      "context-management-2025-06-27",
      "mid-conversation-tool-changes-2026-07-01",
      "advanced-tool-use-2025-11-20",
      "effort-2025-11-24",
    ]);
    assert.deepEqual(CLIENTS["claude-code"].dropped, ["claude-code-20250219", "thinking-token-count-2026-05-13"]);
    assert.deepEqual([CLIENTS["claude-code"].upstreams, CLIENTS.opencode.upstreams], [["deepseek-anthropic"], ["deepseek"]]);
    assert.deepEqual(Object.keys(got.body as object).sort(), Object.keys(cc.body).sort());
    for (const extra of ["fast-mode-2026-02-01", "context-1m-2025-08-07", "web-search-2025-03-05"]) {
      const otherBeta = await send(claude, cc, { "anthropic-beta": `${cc.headers["anthropic-beta"]},${extra}` });
      assert.deepEqual([otherBeta.status, message(otherBeta)], [400, "meter: beta headers aren't allowed"], extra);
    }
    for (const [extra, want] of [
      [{ speed: "fast" }, "meter: speed isn't allowed: only the standard speed is metered"],
      [{ service_tier: "priority" }, 'meter: the request field "service_tier" isn\'t allowed'],
      [{ thinking: { type: "enabled", budget_tokens: 1000, extra: 1 } }, 'meter: the request field "thinking.extra" isn\'t allowed'],
      [{ metadata: { user_id: "u", other: 1 } }, 'meter: the request field "metadata.other" isn\'t allowed'],
      [{ context_management: { edits: [], trigger: 1 } }, 'meter: the request field "context_management.trigger" isn\'t allowed'],
      [
        { context_management: { edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 1 } }] } },
        'meter: the request field "context_management.edits.type" isn\'t allowed',
      ],
      [
        { context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all", anything: {} }] } },
        'meter: the request field "context_management.edits.anything" isn\'t allowed',
      ],
      [{ context_management: { edits: "all" } }, 'meter: the request field "context_management.edits" isn\'t allowed'],
      ...(["999999", 1.5, -5, 0] as const).map(
        (budget) =>
          [
            { thinking: { type: "enabled", budget_tokens: budget } },
            'meter: the request field "thinking.budget_tokens" must be a whole number above 0',
          ] as const,
      ),
    ] as const) {
      const r = await send(claude, cc, {}, { ...cc.body, ...extra });
      assert.deepEqual([r.status, message(r)], [400, want], JSON.stringify(extra));
    }
    // Claude Code's profile is DeepSeek's Anthropic endpoint alone: not Anthropic's own, not the OpenAI-style one.
    const toAnthropic = await post(`${m.base}/anthropic${cc.path}`, { ...cc.headers, "x-api-key": claude }, JSON.stringify(cc.body));
    assert.equal(toAnthropic.status, 403, toAnthropic.text);
    assert.equal(upOther.requests.length, 0, "nothing reached Anthropic");
    assert.equal((await send(claude, title)).status, 403);
    // A thinking budget is reserved on top of max_tokens: 100,000 more tokens of output don't fit a cap of $0.01.
    const tight = await openFor("claude-tight", 0.01, "claude-code");
    const budgeted = await send(tight, cc, {}, { ...cc.body, max_tokens: 1000, thinking: { type: "enabled", budget_tokens: 100_000 } });
    assert.equal(budgeted.status, 402, budgeted.text);
    // IA's own runs: a blank or empty beta header is refused, as any beta is.
    for (const blank of ["", " , "]) {
      const r = await post(
        `${m.base}/anthropic/v1/messages`,
        { "x-api-key": ia, "anthropic-version": "2023-06-01", "anthropic-beta": blank },
        JSON.stringify({ model: "deepseek-flash", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] }),
      );
      assert.deepEqual([r.status, message(r)], [400, "meter: beta headers aren't allowed"], JSON.stringify(blank));
    }

    // A run of OpenCode's: its title request is reserved at the most a request may ask (1M tokens, $0.60 at these prices).
    const small = await openFor("opencode-small", 0.5, "opencode");
    const refused = await send(small, title);
    assert.equal(refused.status, 402, "a cap under the reservation refuses it");
    const opencode = await openFor("opencode", 2, "opencode");
    assert.equal((await send(opencode, title)).status, 200);
    assert.equal((await send(opencode, oc)).status, 200);

    const runs = await control(m.socket, "GET", "/runs");
    const clients = Object.fromEntries((runs.json.runs as { run: string; client: string }[]).map((r) => [r.run, r.client]));
    assert.deepEqual([clients.ia, clients.claude, clients.opencode], ["invincible-agent", "claude-code", "opencode"]);
    const unknown = await control(m.socket, "POST", "/runs", { run: "x", capUsd: 1, client: "goose" });
    assert.equal(unknown.status, 400, "an unknown client is refused");
  });

  it("N2: reserves for the larger of max_tokens and max_completion_tokens", async () => {
    const { maxTokensOf } = (await import("../bench/meter/proxy.ts")) as { maxTokensOf?: (o: Record<string, unknown>) => number | null };
    assert.ok(maxTokensOf, "the proxy has maxTokensOf");
    assert.equal(maxTokensOf({ max_tokens: 100, max_completion_tokens: 5000 }), 5000);
    assert.equal(maxTokensOf({ max_tokens: 7000, max_completion_tokens: 50 }), 7000);
    assert.equal(maxTokensOf({ max_completion_tokens: 70 }), 70);
    for (const bad of [{}, { max_tokens: 0 }, { max_tokens: 1.5 }, { max_tokens: 100, max_completion_tokens: "lots" }])
      assert.equal(maxTokensOf(bad), null, JSON.stringify(bad));
  });

  it("passes a provider's error back capped at 16 KB, its start intact, and writes it into no record", async () => {
    const marker = "provider-error-detail";
    const big = JSON.stringify({ error: { message: `${marker} ${"y".repeat(100_000)}` } });
    const up = await fake("openai", [{ status: 500, headers: { "x-should-retry": "false" }, body: big }]);
    const m = await startMeter("e", { deep: { ...deep(up.url), recordUsageShape: true } });
    const token = await open(m.socket, "errors", 0.5);
    const r = await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat());
    assert.equal(r.status, 500);
    assert.ok(r.text.startsWith(`{"error":{"message":"${marker}`), "its start, which IA reads, is passed on");
    assert.ok(Buffer.byteLength(r.text) <= 16 * 1024, `${Buffer.byteLength(r.text)} bytes passed back`);
    for (const f of ["requests.jsonl", "ledger.jsonl", "usage-shapes.jsonl"]) {
      const p = join(m.config.stateDir, f);
      if (existsSync(p)) assert.ok(!readFileSync(p, "utf8").includes(marker), `${f} holds the provider's error`);
    }
  });

  it("holds a run to 4 slots by default, so one run can't take them all", async () => {
    const up = await fake("openai", turns(10, { text: "slow", delayMs: 600 }));
    const m = await startMeter("slots-run", { deep: deep(up.url) }, { maxInFlight: 8 });
    const a = await open(m.socket, "a", 0.5);
    const b = await open(m.socket, "b", 0.5);
    const four = Array.from({ length: 4 }, () => post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${a}` }, chat()));
    await new Promise((r) => setTimeout(r, 200));
    const fifth = await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${a}` }, chat());
    assert.deepEqual([fifth.status, message(fifth)], [429, "meter: this run has too many requests at once; try again"]);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${b}` }, chat())).status, 200, "another run still gets a slot");
    for (const r of await Promise.all(four)) assert.equal(r.status, 200);
  });

  it("writes each request's reservation to the ledger before forwarding it, and a restart counts one never settled", async () => {
    let reservedFirst = false;
    let ledgerPath = "";
    const up = await startFakeModel("openai", [
      () => {
        // What the ledger holds when the provider gets the request.
        reservedFirst = existsSync(ledgerPath) && readFileSync(ledgerPath, "utf8").includes('"kind":"reserve"');
        return { text: "ok" };
      },
    ]);
    fakes.push(up);
    const m = await startMeter("rv", { deep: deep(up.url) });
    ledgerPath = join(m.config.stateDir, "ledger.jsonl");
    const token = await open(m.socket, "reserve", 0.5);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat())).status, 200);
    assert.ok(reservedFirst, "the reservation was in the ledger before the request went out");
    const lines = readFileSync(ledgerPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind: string; id?: string; usd: number });
    const reserve = lines.find((e) => e.kind === "reserve");
    const spend = lines.find((e) => e.kind === "spend");
    assert.ok(reserve?.id && spend?.id === reserve.id, "a reserve line, then its spend line, by the same id");
    assert.ok(lines.indexOf(reserve) < lines.indexOf(spend));
    // A reservation never settled (the proxy stopped mid-request) counts in full once it starts again.
    const now = new Date();
    appendFileSync(
      ledgerPath,
      `${JSON.stringify({ t: now.toISOString(), day: now.toISOString().slice(0, 10), month: now.toISOString().slice(0, 7), kind: "reserve", id: "dangling-1", run: "x", upstream: "deep", model: "deepseek-flash", usd: 0.3 })}\n`,
    );
    const restarted = new Meter({ ...m.config, control: join(dir.path, "rv2.sock") });
    assert.ok(Math.abs(Number(restarted.status().spentTodayUsd) - (spend.usd + 0.3)) < 1e-12, JSON.stringify(restarted.status()));
  });

  it("reserves each image at its upstream's worst case in tokens, however few bytes it takes", async () => {
    const up = await fake("openai", turns(3));
    const upA = await fake("anthropic", turns(3));
    const m = await startMeter("im", { deep: deep(up.url), anth: anthUp(upA.url) });
    const tiny = "iVBORw0KGgo=";
    const toAnth = JSON.stringify({
      model: "claude-haiku-5-5",
      max_tokens: 100,
      stream: true,
      messages: [
        {
          role: "user",
          content: [
            ...Array.from({ length: 20 }, () => ({ type: "image", source: { type: "base64", media_type: "image/png", data: tiny } })),
            { type: "text", text: "see" },
          ],
        },
      ],
    });
    const toDeep = JSON.stringify({
      ...JSON.parse(chat()),
      messages: [
        {
          role: "user",
          content: [
            ...Array.from({ length: 20 }, () => ({ type: "image_url", image_url: { url: `data:image/png;base64,${tiny}` } })),
            { type: "text", text: "see" },
          ],
        },
      ],
    });
    const now = new Date();
    const anthWorst = worstCaseUsd(PRICES["claude-haiku-5-5"]!, "anthropic", Buffer.byteLength(toAnth), 100, now, 20 * 4784);
    const anthBytesOnly = worstCaseUsd(PRICES["claude-haiku-5-5"]!, "anthropic", Buffer.byteLength(toAnth), 100, now);
    assert.ok(anthBytesOnly < 0.1 && anthWorst > 0.1, `${anthBytesOnly} and ${anthWorst} around a $0.10 cap`);
    const small = await open(m.socket, "images-small", 0.1);
    assert.equal(
      (await post(`${m.base}/anth/v1/messages`, { "x-api-key": small, "anthropic-version": "2023-06-01" }, toAnth)).status,
      402,
      "20 images don't fit $0.10 at 4,784 tokens each",
    );
    assert.equal(
      (await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${small}` }, toDeep)).status,
      200,
      "nor at DeepSeek's price: $0.15/M, 20 images fit",
    );
    const big = await open(m.socket, "images-big", 0.5);
    assert.equal((await post(`${m.base}/anth/v1/messages`, { "x-api-key": big, "anthropic-version": "2023-06-01" }, toAnth)).status, 200);
    const reserved = readFileSync(join(m.config.stateDir, "requests.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { run: string; reservedUsd: number })
      .find((e) => e.run === "images-big")!;
    assert.ok(Math.abs(reserved.reservedUsd - anthWorst) < 1e-9, `reserved ${reserved.reservedUsd} for ${anthWorst}`);
  });

  // A run of its own day cap: each request may cost, and costs, $0.60 (1,000,000 output tokens at $0.60/M), so three
  // fit a $2 day and the fourth would cross it.
  const dollarish = (): FakeTurn[] => turns(8, { text: "x", usage: { input: 10, output: 1_000_000 } });

  it("opens a run with a day cap of its own under an instance day cap that holds one day of it, and keeps it within that each UTC day", async () => {
    const up = await fake("openai", dollarish());
    let clock = new Date("2026-12-09T22:00:00Z");
    const m = await startMeter("rdc", { deep: deep(up.url) }, { dayCapUsd: 2, now: () => clock });
    const opened = await control(m.socket, "POST", "/runs", { run: "review", capUsd: 20, dayCapUsd: 2 });
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    const token = String(opened.json.token);
    const committed = async (): Promise<number> => Number((await control(m.socket, "GET", "/status")).json.committedUsd);
    assert.equal(await committed(), 2, "what it could still reserve today: the less of 20 left and 2 left today");
    const other = await control(m.socket, "POST", "/runs", { run: "other", capUsd: 0.5 });
    assert.deepEqual([other.status, other.json.error], [402, "the day's cap can't hold that run"]);
    const send = () => post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat("deepseek-flash", 1_000_000));
    assert.deepEqual([(await send()).status, (await send()).status, (await send()).status], [200, 200, 200]);
    assert.equal((await send()).status, 402, "a fourth would cross $2 today");
    assert.ok(Math.abs((await committed()) - 2) < 1e-6, "$1.80 spent today, and $0.20 it could still reserve");
    clock = new Date("2026-12-10T00:00:01Z");
    assert.equal((await send()).status, 200, "the next UTC day: the same token goes on");
    assert.equal(up.requests.length, 4, "the refused request never reached the provider");
  });

  it("refuses a request that would take a run past its own day cap, apart from the instance's, until the next UTC day", async () => {
    const up = await fake("openai", dollarish());
    let clock = new Date("2026-12-09T22:00:00Z");
    const m = await startMeter("rdc2", { deep: deep(up.url) }, { dayCapUsd: 10, now: () => clock });
    const token = String((await control(m.socket, "POST", "/runs", { run: "review", capUsd: 20, dayCapUsd: 2 })).json.token);
    const send = () => post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat("deepseek-flash", 1_000_000));
    assert.deepEqual([(await send()).status, (await send()).status, (await send()).status], [200, 200, 200]);
    const refused = await send();
    assert.equal(refused.status, 402);
    assert.match(message(refused), /this run's spend for today \(UTC\) is at its day cap/);
    const listed = (await control(m.socket, "GET", "/runs")).json as { runs: { refused: { runCap: number; dayCap: number } }[] };
    assert.deepEqual(listed.runs[0]!.refused, { runCap: 1, dayCap: 0, busy: 0, runBusy: 0 }, "the run's own cap, not the instance's");
    clock = new Date("2026-12-10T00:00:01Z");
    assert.equal((await send()).status, 200);
  });

  it("counts a request on the UTC day it was reserved on, so one under way at midnight takes nothing from the next day", async () => {
    // The late one reserves $0.60 on the 9th and costs next to nothing; it settles after the 10th's first request.
    const up = await fake("openai", [{ text: "late", usage: { input: 10, output: 10 }, delayMs: 400 }, ...dollarish()]);
    let clock = new Date("2026-12-09T23:59:59Z");
    const m = await startMeter("rdc4", { deep: deep(up.url) }, { dayCapUsd: 10, now: () => clock });
    const token = String((await control(m.socket, "POST", "/runs", { run: "review", capUsd: 20, dayCapUsd: 2 })).json.token);
    const send = () => post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat("deepseek-flash", 1_000_000));
    const wait = async (done: () => boolean | Promise<boolean>): Promise<void> => {
      for (let i = 0; i < 200 && !(await done()); i++) await new Promise((r) => setTimeout(r, 10));
    };
    const late = send();
    await wait(() => up.requests.length === 1);
    clock = new Date("2026-12-10T00:00:01Z");
    assert.equal((await send()).status, 200, "the 10th's first, while the 9th's is still under way");
    assert.equal((await late).status, 200);
    const reserved = async (): Promise<number> =>
      Number(((await control(m.socket, "GET", "/runs")).json as { runs: { reservedUsd: number }[] }).runs[0]!.reservedUsd);
    await wait(async () => (await reserved()) === 0);
    assert.deepEqual([(await send()).status, (await send()).status], [200, 200], "$1.80 on the 10th");
    assert.equal((await send()).status, 402, "a fourth on the 10th would cross $2: the late one took nothing back from it");
  });

  it("holds a run without dayCapUsd as before, and takes a day cap only above 0", async () => {
    const m = await startMeter("rdc3", { deep: deep("http://127.0.0.1:9") }, { dayCapUsd: 2 });
    const big = await control(m.socket, "POST", "/runs", { run: "big", capUsd: 20 });
    assert.deepEqual([big.status, big.json.error], [402, "the day's cap can't hold that run"], "no day cap: the whole cap counts");
    for (const bad of [0, -1, "x", null]) {
      const r = await control(m.socket, "POST", "/runs", { run: "bad", capUsd: 5, dayCapUsd: bad });
      assert.deepEqual([r.status, r.json.error], [402, "a run's day cap must be above 0"], String(bad));
    }
    assert.equal((await control(m.socket, "POST", "/runs", { run: "fits", capUsd: 2 })).status, 200);
    assert.equal(Number((await control(m.socket, "GET", "/status")).json.committedUsd), 2);
  });

  /** A ledger line as the proxy writes it, on a given UTC day. */
  const ledgerLine = (day: string, e: Record<string, unknown>): string =>
    `${JSON.stringify({ t: `${day}T12:00:00.000Z`, day, month: day.slice(0, 7), upstream: "deep", model: "deepseek-flash", ...e })}\n`;
  /** What a proxy left in its ledger before it stopped: the state folder startMeter(name) will use. */
  const leftBehind = (name: string, lines: string[]): void => {
    const state = join(dir.path, `${name}-state`);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "ledger.jsonl"), lines.join(""));
  };

  it("starts a reopened run's day from what the ledger shows its name spent that day: after a restart it opens, within its day cap", async () => {
    // Each request may cost, and costs, about $0.50 (833,333 output tokens at $0.60/M).
    const up = await fake("openai", turns(4, { text: "x", usage: { input: 10, output: 833_333 } }));
    const clock = new Date("2026-12-09T15:00:00Z");
    leftBehind("seed-a", [
      ledgerLine("2026-12-08", { kind: "reserve", id: "y1", run: "review", usd: 1.5 }),
      ledgerLine("2026-12-08", { kind: "spend", id: "y1", run: "review", usd: 1.5 }),
      ledgerLine("2026-12-09", { kind: "reserve", id: "a1", run: "review", usd: 0.6 }),
      ledgerLine("2026-12-09", { kind: "spend", id: "a1", run: "review", usd: 0.5 }),
      // Under way when the proxy stopped: counted at its worst.
      ledgerLine("2026-12-09", { kind: "reserve", id: "a2", run: "review", usd: 0.3 }),
    ]);
    const m = await startMeter("seed-a", { deep: deep(up.url) }, { dayCapUsd: 2, now: () => clock });
    const opened = await control(m.socket, "POST", "/runs", { run: "review", capUsd: 17.7, dayCapUsd: 2 });
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    const committed = Number((await control(m.socket, "GET", "/status")).json.committedUsd);
    assert.ok(Math.abs(committed - 2) < 1e-9, `$0.80 spent today and $1.20 it could still reserve, not $2: ${committed}`);
    const token = String(opened.json.token);
    const send = () => post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat("deepseek-flash", 833_333));
    assert.deepEqual([(await send()).status, (await send()).status, (await send()).status], [200, 200, 402], "$1.20 left today: two of $0.50, not three");
  });

  it("opens a run whose day the ledger shows spent in full, and refuses its requests until the next UTC day", async () => {
    const up = await fake("openai", dollarish());
    let clock = new Date("2026-12-09T15:00:00Z");
    leftBehind("seed-b", [
      ledgerLine("2026-12-09", { kind: "reserve", id: "b1", run: "review", usd: 2 }),
      ledgerLine("2026-12-09", { kind: "spend", id: "b1", run: "review", usd: 2 }),
    ]);
    const m = await startMeter("seed-b", { deep: deep(up.url) }, { dayCapUsd: 2, now: () => clock });
    const opened = await control(m.socket, "POST", "/runs", { run: "review", capUsd: 18, dayCapUsd: 2 });
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    const send = () => post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${String(opened.json.token)}` }, chat("deepseek-flash", 1_000_000));
    assert.equal((await send()).status, 402);
    clock = new Date("2026-12-10T00:00:01Z");
    assert.equal((await send()).status, 200, "the next UTC day it goes on");
  });

  it("starts the day from the ledger for that run's name only: another name inherits nothing", async () => {
    const up = await fake("openai", dollarish());
    const clock = new Date("2026-12-09T15:00:00Z");
    leftBehind("seed-c", [
      ledgerLine("2026-12-09", { kind: "reserve", id: "c1", run: "review", usd: 2 }),
      ledgerLine("2026-12-09", { kind: "spend", id: "c1", run: "review", usd: 2 }),
    ]);
    const m = await startMeter("seed-c", { deep: deep(up.url) }, { dayCapUsd: 10, now: () => clock });
    const other = String((await control(m.socket, "POST", "/runs", { run: "other", capUsd: 5, dayCapUsd: 2 })).json.token);
    const send = (token: string) => post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat("deepseek-flash", 1_000_000));
    assert.deepEqual(
      [(await send(other)).status, (await send(other)).status, (await send(other)).status, (await send(other)).status],
      [200, 200, 200, 402],
      "its own $2 day, from nothing",
    );
    const review = await control(m.socket, "POST", "/runs", { run: "review", capUsd: 18, dayCapUsd: 2 });
    assert.equal(review.status, 200, JSON.stringify(review.json));
    const refused = await send(String(review.json.token));
    assert.equal(refused.status, 402, "review's day is spent, though the instance has room");
    assert.match(message(refused), /this run's spend for today \(UTC\) is at its day cap/);
  });

  it("lists its open runs on the control socket by name, with their spend, slots and refusals, never a token", async () => {
    const up = await fake("openai", turns(6, { text: "ok", usage: { input: 10, output: 250_000 } }));
    const m = await startMeter("runs", { deep: deep(up.url) }, { dayCapUsd: 1 });
    const empty = await control(m.socket, "GET", "/runs");
    assert.deepEqual([empty.status, empty.json], [200, { runs: [] }]);
    const a = await open(m.socket, "batch-a", 0.2);
    const b = await open(m.socket, "batch-b", 0.2);
    // Each request may cost $0.15 (250,000 output tokens at $0.60/M): the second on batch-a passes its $0.20 cap.
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${a}` }, chat("deepseek-flash", 250_000))).status, 200);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${a}` }, chat("deepseek-flash", 250_000))).status, 402);
    const listed = await control(m.socket, "GET", "/runs");
    assert.equal(listed.status, 200);
    const text = JSON.stringify(listed.json);
    assert.ok(!text.includes(a) && !text.includes(b), "no token in the list");
    const runs = (listed.json as { runs: Record<string, unknown>[] }).runs;
    assert.deepEqual(
      runs.map((r) => r.run),
      ["batch-a", "batch-b"],
    );
    const ra = runs[0]!;
    assert.deepEqual([ra.capUsd, ra.inFlight, ra.requests, ra.stopped, ra.refused], [0.2, 0, 1, false, { runCap: 1, dayCap: 0, busy: 0, runBusy: 0 }]);
    assert.ok(Math.abs(Number(ra.spentUsd) - priceOf(10, 250_000, PRICES["deepseek-flash"]!)) < 1e-12);
    assert.equal(ra.reservedUsd, 0);
    // The rig's fake control socket reads this fixture: it has exactly the live list's keys and types.
    const fixture = JSON.parse(readFileSync(join(ROOT, "bench", "meter", "runs.example.json"), "utf8")) as { runs: Record<string, unknown>[] };
    const shape = (o: Record<string, unknown>): string[] =>
      Object.entries(o)
        .map(([k, v]) => `${k}:${v && typeof v === "object" ? `{${shape(v as Record<string, unknown>).join(",")}}` : typeof v}`)
        .sort();
    assert.ok(fixture.runs.length > 0);
    for (const r of fixture.runs) assert.deepEqual(shape(r), shape(ra), "the fixture has the live shape");
    // A closed run drops out of the list.
    await control(m.socket, "DELETE", `/runs/${a}`);
    assert.deepEqual(
      ((await control(m.socket, "GET", "/runs")).json as { runs: { run: string }[] }).runs.map((r) => r.run),
      ["batch-b"],
    );
  });

  it("counts a run's refusals for the day's cap apart from its own, and shows a run stopped for a reply's speed or tier", async () => {
    const up = await fake("openai", turns(2));
    const tier = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", service_tier: "priority", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`;
    const upT = await fake("openai", [{ status: 200, headers: { "content-type": "text/event-stream" }, body: tier }]);
    const m = await startMeter("runs2", { deep: deep(up.url), tier: deep(upT.url) }, { dayCapUsd: 0.2 });
    const listed = async (): Promise<Record<string, Record<string, unknown>>> =>
      Object.fromEntries(((await control(m.socket, "GET", "/runs")).json as { runs: Record<string, unknown>[] }).runs.map((r) => [String(r.run), r]));
    // A request past both caps: the day's is checked first, so it counts as the day's.
    const a = await open(m.socket, "day", 0.1);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${a}` }, chat("deepseek-flash", 400_000))).status, 402);
    assert.deepEqual((await listed()).day!.refused, { runCap: 0, dayCap: 1, busy: 0, runBusy: 0 });
    // A run whose reply came at another tier is listed as stopped.
    const t = await open(m.socket, "tier", 0.1);
    assert.equal((await post(`${m.base}/tier/chat/completions`, { authorization: `Bearer ${t}` }, chat())).status, 502);
    const after = await listed();
    assert.deepEqual([after.tier!.stopped, after.day!.stopped], [true, false]);
  });

  /** The install step (bench/meter/install-ultra.sh) and the unit text it writes, from its own heredocs. */ /** The install step (bench/meter/install-ultra.sh) and the unit text it writes, from its own heredocs. */
  const installStep = (): { script: string; unit: string } => {
    const script = readFileSync(join(ROOT, "bench", "meter", "install-ultra.sh"), "utf8");
    return { script, unit: [...script.matchAll(/<<'UNIT'\n([\s\S]*?)\nUNIT\n/g)].map((m) => m[1]!).join("\n") };
  };

  it("12: runs under systemd as its own user, with its keys by LoadCredential and a sandbox", () => {
    const { script, unit } = installStep();
    for (const line of [
      "User=invmeter",
      "NoNewPrivileges=yes",
      "ProtectSystem=strict",
      "ProtectHome=yes",
      "PrivateTmp=yes",
      "CapabilityBoundingSet=",
      "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
      "RuntimeDirectoryMode=0700",
      "StateDirectory=invmeter",
      "UMask=0077",
      "MemoryMax=1G",
    ]) {
      assert.ok(unit.split("\n").includes(line), line);
    }
    assert.match(unit, /^ExecStart=\/opt\/invmeter\/bin\/node \/opt\/invmeter\/app\/bench\/meter\/proxy\.ts --config \/etc\/invmeter\/meter\.json$/m);
    assert.ok(script.includes(`have "$k" && printf 'LoadCredential=%s:%s/%s\\n' "$k" "$KEYS" "$k"`), "a LoadCredential line for each key there is");
  });

  it("listens on the task network too when TASK_NET_ADDR names an IPv4 address, and refuses anything else", () => {
    const { script } = installStep();
    const block = /^# Where the proxy listens[\s\S]*?\nfi\n/m.exec(script)?.[0];
    assert.ok(block, "the install step has its listen block");
    const listen = (addr: string): { status: number | null; out: string; err: string } => {
      const r = spawnSync("sh", ["-c", `${block}\nprintf '%s' "$LISTEN"`], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", PORT: "8787", TASK_NET_ADDR: addr },
        encoding: "utf8",
      });
      return { status: r.status, out: r.stdout, err: r.stderr };
    };
    assert.deepEqual(listen(""), { status: 0, out: '"127.0.0.1:8787"', err: "" });
    assert.deepEqual(listen("172.31.242.1"), { status: 0, out: '"127.0.0.1:8787", "172.31.242.1:8787"', err: "" });
    for (const bad of ["999.1.1.1", "172.31.242", "172.31.242.1.5", "host.example", "172.31.242.1:80", "1.2.3.4; touch x", "1.2.3.4\nevil"]) {
      const r = listen(bad);
      assert.equal(r.status, 1, JSON.stringify(bad));
      assert.match(r.err, /TASK_NET_ADDR must be an IPv4 address/, JSON.stringify(bad));
    }
    assert.ok(script.includes('"listen": [$LISTEN],'), "the config takes those addresses");
  });

  it("listens on a loopback port for the traps runner too, inside the range Ultra's egress filter lets invbuild reach", () => {
    const { script } = installStep();
    const defaulted = /^TRAPS_PORT=.*$/m.exec(script)?.[0];
    const block = /^# The traps runner \(bench[\s\S]*?\nfi\n/m.exec(script)?.[0];
    assert.ok(defaulted && block, "the install step has its traps port and its block");
    const listen = (env: Record<string, string>): { status: number | null; out: string; err: string } => {
      const r = spawnSync("sh", ["-c", `PORT=\${PORT:-8787}\n${defaulted}\nLISTEN='"127.0.0.1:'"$PORT"'"'\n${block}\nprintf '%s' "$LISTEN"`], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
        encoding: "utf8",
      });
      return { status: r.status, out: r.stdout, err: r.stderr };
    };
    assert.deepEqual(listen({}), { status: 0, out: '"127.0.0.1:8787", "127.0.0.1:38787"', err: "" });
    assert.deepEqual(listen({ TRAPS_PORT: "40001" }), { status: 0, out: '"127.0.0.1:8787", "127.0.0.1:40001"', err: "" });
    assert.deepEqual(listen({ TRAPS_PORT: "" }), { status: 0, out: '"127.0.0.1:8787"', err: "" }, "empty: none");
    for (const bad of ["8787", "32767", "61000", "abc", "4o000", "40000; touch x"]) {
      const r = listen({ TRAPS_PORT: bad });
      assert.equal(r.status, 1, JSON.stringify(bad));
      assert.match(r.err, /TRAPS_PORT must be a port in 32768-60999/, JSON.stringify(bad));
    }
    const same = listen({ PORT: "40000", TRAPS_PORT: "40000" });
    assert.equal(same.status, 1);
    assert.match(same.err, /TRAPS_PORT must differ from PORT/);
  });

  it("orders the unit after docker, whose network the task address is on: ordering only, nothing restarts it", () => {
    const { unit } = installStep();
    assert.ok(unit.split("\n").includes("After=network-online.target docker.service"), "after docker");
    assert.ok(!/^(Wants|Requires|BindsTo)=.*docker/m.test(unit), "docker isn't pulled in");
    assert.ok(unit.split("\n").includes("Restart=no"), "a bind that fails stays failed");
  });

  it("gives the Gemini upstream a thinking allowance of 65,536 tokens over max_tokens, until its usage shapes settle it", () => {
    const { script } = installStep();
    assert.match(script, /^have gemini && add '"gemini": \{[^\n]*"thinkingAllowance": 65536[,}]/m);
    assert.doesNotMatch(script, /^have (deepseek|anthropic) && add [^\n]*thinkingAllowance/m);
  });

  it("sets each upstream's worst case per image from its provider's documented maximum: Anthropic 4,784, Gemini 2,240, none on DeepSeek", () => {
    const { script } = installStep();
    assert.match(script, /^have deepseek && add '"deepseek": \{[^\n]*"imageTokens": 0\}'$/m);
    assert.match(script, /^have gemini && add '"gemini": \{[^\n]*"imageTokens": 2240\}'$/m);
    assert.match(script, /^have anthropic && add '"anthropic": \{[^\n]*"imageTokens": 4784\}'$/m);
  });

  it("N3: writes the unit from the install step's own text, and installs nothing from a checkout that isn't root's throughout", () => {
    const { script, unit } = installStep();
    assert.match(unit, /^\[Service\]$/m, "the unit's text is in the install step");
    assert.ok(!script.includes("$CHECKOUT/bench/meter/invmeter.service"), "the unit is never read from the checkout");
    assert.ok(!existsSync(join(ROOT, "bench", "meter", "invmeter.service")), "no second copy of the unit to drift from the first");
    assert.ok(
      script.includes(`find "$CHECKOUT" \\( ! -user root -o \\( ! -type l -perm /022 \\) \\) -print -quit`),
      "every file and folder in the checkout is root's and writable by no one else",
    );
  });

  it("carries a whole Invincible-agent run, which never sees the provider's key", async () => {
    const up = await fake("openai", turns(3, { text: "Hello from the model." }));
    const m = await startMeter("h", { deep: deep(up.url) });
    const token = await open(m.socket, "ia", 0.5);
    const run = spawn(
      process.execPath,
      [
        join(ROOT, "src", "cli.ts"),
        "-p",
        "Say hello.",
        "--json",
        "--model",
        "deepseek-flash",
        "--provider",
        "openai",
        "--base-url",
        `${m.base}/deep`,
        "--api-key-env",
        "RUN_TOKEN",
        "--max-budget-usd",
        "0.5",
      ],
      {
        cwd: dir.path,
        env: { PATH: process.env.PATH ?? "", HOME: dir.path, RUN_TOKEN: token, INVINCIBLE_AGENT_PRICE: "0.15,0.6,0.003" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    run.stdout.setEncoding("utf8");
    run.stdout.on("data", (d: string) => (out += d));
    const code = await new Promise<number | null>((resolve) => run.on("close", resolve));
    assert.equal(code, 0, out.slice(-500));
    const final = out
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .map((l) => JSON.parse(l) as { type: string; cost_usd?: number })
      .find((e) => e.type === "final")!;
    assert.ok(up.requests.every((q) => q.headers.authorization === `Bearer ${KEY}`));
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    assert.ok(
      Math.abs(Number(closed.json.spentUsd) - (final.cost_usd ?? -1)) < 1e-12,
      `the proxy's count (${String(closed.json.spentUsd)}) is IA's own (${final.cost_usd})`,
    );
  });
});
