import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { Transcript } from "../src/agent/events.ts";
import { configForModel, resolveConfig, UsageError } from "../src/config.ts";
import { VERSION } from "../src/version.ts";
import { ROOT, runCli, testEnv } from "./helpers/run.ts";

describe("the command line", () => {
  it("prints help and version", async () => {
    const help = await runCli(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /-p "<task>"/);
    assert.match(help.stdout, /--api-key-env <NAME>/);
    assert.match(help.stdout, /--api-key-file <PATH>/);
    assert.match(help.stdout, /Exit codes: 0 finished/);
    const version = await runCli(["-v"]);
    assert.equal(version.stdout.trim(), VERSION);
  });

  it("runs a command that never reads its input, however much input it is given", async () => {
    // --help exits without reading stdin. A megabyte is more than a pipe holds, so writing it outlives the CLI and
    // fails with EPIPE, every time. Under load, the empty input every run gets can lose the same race: once, "prints
    // help and version" failed on it.
    const help = await runCli(["--help"], { input: "x".repeat(1_000_000) });
    assert.equal(help.code, 0);
    assert.match(help.stdout, /-p "<task>"/);
  });

  it("keeps its version the same as package.json's", () => {
    assert.equal(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version, VERSION);
  });

  it("declares the Node it needs: 22.18, the first 22 that runs .ts without a flag", () => {
    // npm start, npm test and `node src/cli.ts` run the TypeScript sources directly. Node 22.17 refuses them
    // (ERR_UNKNOWN_FILE_EXTENSION); 22.18 strips the types by default.
    const engines = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).engines.node as string;
    const floor = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(engines.trim());
    assert.ok(floor, `engines.node is a plain floor, not "${engines}"`);
    const [major, minor] = [Number(floor[1]), Number(floor[2] ?? 0)];
    assert.ok(major > 22 || (major === 22 && minor >= 18), `engines.node "${engines}" is below 22.18`);
  });

  it("publishes only dist/, README and LICENSE, built and tested first, and runs from them with no install script", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    assert.deepEqual(pkg.files, ["dist", "README.md", "LICENSE"]);
    assert.deepEqual(pkg.bin, { "invincible-agent": "dist/cli.js" });
    assert.match(pkg.scripts.prepublishOnly, /rmSync\('dist'.* && npm run build && npm test$/, "npm publish builds afresh and runs the tests first");
    // A registry install runs no script: dist/ is in the tarball. prepare stays for an install from git, which builds it.
    for (const hook of ["preinstall", "install", "postinstall"]) assert.equal(pkg.scripts[hook], undefined, hook);
    assert.equal(pkg.scripts.prepare, "npm run build");
    assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["@agentclientprotocol/sdk", "zod"], "the ACP SDK, which dist/ imports, and zod, its required peer");
    assert.equal(pkg.license, "Apache-2.0");
    assert.equal(pkg.repository.url, "git+https://github.com/amiriteorg/invincible-agent.git");
  });

  it("writes the transcript for its owner only (0600), even over an existing file", () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-test-"));
    try {
      const fresh = join(dir, "fresh.jsonl");
      const t = new Transcript(fresh);
      t.emit({ type: "notice", turn: 0, kind: "test", message: "x" });
      t.close();
      assert.equal(statSync(fresh).mode & 0o777, 0o600);
      const old = join(dir, "old.jsonl");
      writeFileSync(old, "stale\n");
      chmodSync(old, 0o644);
      new Transcript(old).close();
      assert.equal(statSync(old).mode & 0o777, 0o600);
      assert.equal(readFileSync(old, "utf8"), "", "and it starts afresh");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes the transcript once: a second close leaves alone the file that took its descriptor", () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-test-"));
    try {
      const transcript = new Transcript(join(dir, "t.jsonl"));
      transcript.close();
      // The lowest free descriptor: the one the transcript had.
      const other = openSync(join(dir, "other.txt"), "w");
      try {
        transcript.close();
        assert.doesNotThrow(() => writeSync(other, "still open\n"), "the other file is still open");
      } finally {
        closeSync(other);
      }
      assert.equal(readFileSync(join(dir, "other.txt"), "utf8"), "still open\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exits 2 on usage errors, before calling a model", async () => {
    for (const [args, message] of [
      [["--bogus"], /Unknown option '--bogus'/],
      [[], /No task/],
      [["-p", "x"], /No model/],
      [["-p", "x", "--model", "m"], /No base URL/],
      [["-p", "x", "--model", "m", "--base-url", "ftp://x"], /http\(s\) URL/],
      [
        ["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--api-key-env", "NOT_SET_ANYWHERE"],
        /NOT_SET_ANYWHERE \(named by --api-key-env\) is not set/,
      ],
      [["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--provider", "gemini"], /--provider must be openai or anthropic/],
      [["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--max-turns", "0"], /--max-turns must be a whole number above 0/],
      [["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--cwd", "/no/such/dir"], /--cwd must be an existing folder/],
      [["-p", "   ", "--model", "m"], /The task is empty/],
      [
        ["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--transcript", "/no/such/dir/t.jsonl"],
        /--transcript: the folder \/no\/such\/dir doesn't exist/,
      ],
      [["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--transcript", ROOT], /--transcript must be a file, not a folder/],
      [["acp", "-p", "x"], /-p doesn't go with acp/],
      [["acp", "--mcp-config", "mcp.json"], /--mcp-config is for headless runs/],
      [["acp", "--model", "m", "--base-url", "http://127.0.0.1:9", "--max-budget-usd", "0"], /--max-budget-usd must be a number above 0, not "0"/],
      [["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--max-budget-usd", "0"], /--max-budget-usd must be a number above 0, not "0"/],
      [["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--max-budget-usd", "lots"], /--max-budget-usd must be a number above 0, not "lots"/],
      [["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--max-budget-usd", "1"], /--max-budget-usd needs the model's price/],
      [["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--thinking", "maybe"], /--thinking must be on or off, not "maybe"/],
      [
        ["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--effort", "extreme"],
        /--effort must be one of low, medium, high, xhigh, max, not "extreme"/,
      ],
      [["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--thinking-budget", "4096"], /--thinking-budget is for the anthropic provider/],
      [["-p", "x", "--model", "claude-opus-5-5", "--provider", "anthropic", "--thinking", "off"], /claude-opus-5-5 always thinks: it can't be turned off/],
      [
        ["-p", "x", "--model", "m", "--base-url", "http://127.0.0.1:9", "--mcp-config", "/no/such/mcp.json"],
        /--mcp-config: can't read \/no\/such\/mcp\.json \(ENOENT\)/,
      ],
      [["do", "it"], /Unexpected argument: do/],
    ] as const) {
      const run = await runCli([...args]);
      assert.equal(run.code, 2, `${args.join(" ")}: ${run.stderr}`);
      assert.match(run.stderr, message);
      assert.match(run.stderr, /Run "invincible-agent --help" for usage\./);
    }
  });

  it("reads the MCP servers --mcp-config names, and explains a config it can't use without showing its values", () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-test-"));
    const file = (name: string, content: unknown): string => {
      const path = join(dir, name);
      writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
      return path;
    };
    const values = { model: "m", "base-url": "http://127.0.0.1:9" };
    const env = { TOKEN: "sekret-token-1", GREETING: "hi" };
    try {
      const good = file("good.json", {
        mcpServers: {
          calc: { command: "node", args: ["server.js", "--greet=${GREETING}"], env: { KEY: "${TOKEN}", MODE: "${MODE:-fast}" } },
          remote: { url: "https://mcp.example/mcp", headers: { authorization: "Bearer ${TOKEN}" } },
          legacy: { type: "sse", url: "http://127.0.0.1:9/sse" },
        },
      });
      assert.deepEqual(resolveConfig({ ...values, "mcp-config": [good] }, env).mcpServers, [
        { name: "calc", transport: "stdio", command: "node", args: ["server.js", "--greet=hi"], env: { KEY: "sekret-token-1", MODE: "fast" } },
        { name: "remote", transport: "http", url: "https://mcp.example/mcp", headers: { authorization: "Bearer sekret-token-1" } },
        { name: "legacy", transport: "sse" },
      ]);
      assert.deepEqual(resolveConfig(values, env).mcpServers, [], "none without --mcp-config");
      const refused = (paths: string[], message: RegExp): void => {
        assert.throws(
          () => resolveConfig({ ...values, "mcp-config": paths }, env),
          (error: Error) => error instanceof UsageError && message.test(error.message) && !/sekret/.test(error.message),
          paths.join(" "),
        );
      };
      refused([join(dir, "missing.json")], /--mcp-config: can't read .*missing\.json \(ENOENT\)/);
      // The parser's own message would quote the file around the error, the secret included.
      refused([file("broken.json", '{"mcpServers": {"x": {"command": sekret-unquoted}}}')], /broken\.json isn't valid JSON/);
      refused([file("shape.json", { servers: {} })], /shape\.json has no "mcpServers" object/);
      refused(
        [file("unset.json", { mcpServers: { x: { command: "s", env: { K: "${NOT_SET_HERE}" } } } })],
        /the MCP server "x" in .*unset\.json: \$\{NOT_SET_HERE\} in its env K isn't set/,
      );
      refused(
        [file("url.json", { mcpServers: { x: { url: "ftp://host/?token=sekret-in-url" } } })],
        /the MCP server "x" in .*url\.json: its url must be an http\(s\) URL/,
      );
      refused([file("type.json", { mcpServers: { x: { type: "ws", url: "ws://host" } } })], /type must be stdio, http or sse, not "ws"/);
      refused([file("command.json", { mcpServers: { x: { args: ["a"] } } })], /a stdio server needs a "command"/);
      refused([good, file("again.json", { mcpServers: { calc: { command: "other" } } })], /the MCP server "calc" is in both .*good\.json and .*again\.json/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes block rules from INVINCIBLE_AGENT_BLOCK: commas between them, words within each", () => {
    const base = { model: "m", "base-url": "http://127.0.0.1:9" };
    assert.deepEqual(resolveConfig(base, {}).blockRules, [], "none by default");
    assert.deepEqual(resolveConfig(base, { INVINCIBLE_AGENT_BLOCK: " git  push , ,npm publish,rm " }).blockRules, [
      ["git", "push"],
      ["npm", "publish"],
      ["rm"],
    ]);
  });

  it("masks secrets as INVINCIBLE_AGENT_MASK_SECRETS says, or as the mode does by default", () => {
    const base = { model: "m", "base-url": "http://127.0.0.1:9" };
    assert.equal(resolveConfig(base, {}).maskSecrets, null, "the mode's default: on in ACP, off headless");
    assert.equal(resolveConfig(base, { INVINCIBLE_AGENT_MASK_SECRETS: "on" }).maskSecrets, true);
    assert.equal(resolveConfig(base, { INVINCIBLE_AGENT_MASK_SECRETS: "off" }).maskSecrets, false);
    assert.throws(
      () => resolveConfig(base, { INVINCIBLE_AGENT_MASK_SECRETS: "maybe" }),
      (error: Error) => error instanceof UsageError && /INVINCIBLE_AGENT_MASK_SECRETS must be on or off/.test(error.message),
    );
  });

  it("keeps ACP sessions 30 days by default, as many as INVINCIBLE_AGENT_SESSIONS_KEEP_DAYS says (0: forever)", () => {
    const values = { model: "m", "base-url": "http://127.0.0.1:9" };
    assert.equal(resolveConfig(values, {}).sessionsKeepDays, 30);
    assert.equal(resolveConfig(values, { INVINCIBLE_AGENT_SESSIONS_KEEP_DAYS: "0" }).sessionsKeepDays, 0);
    assert.equal(resolveConfig(values, { INVINCIBLE_AGENT_SESSIONS_KEEP_DAYS: " 7 " }).sessionsKeepDays, 7);
    for (const bad of ["-1", "1.5", "a week"]) {
      assert.throws(
        () => resolveConfig(values, { INVINCIBLE_AGENT_SESSIONS_KEEP_DAYS: bad }),
        (error: Error) => error instanceof UsageError && /must be a whole number of days/.test(error.message),
        bad,
      );
    }
  });

  it("takes a spend ceiling from --max-budget-usd, and refuses it for a model whose price isn't known", () => {
    const base = { model: "deepseek-flash", "base-url": "https://api.deepseek.com" };
    assert.equal(resolveConfig(base, {}).maxBudgetUsd, null, "none by default");
    assert.equal(resolveConfig({ ...base, "max-budget-usd": "0.5" }, {}).maxBudgetUsd, 0.5);
    const unknown = { model: "some-model", "base-url": "http://127.0.0.1:9", "max-budget-usd": "0.5" };
    assert.throws(
      () => resolveConfig(unknown, {}),
      (error: Error) => error instanceof UsageError && /--max-budget-usd needs the model's price.*INVINCIBLE_AGENT_PRICE/.test(error.message),
      "no worst case can be priced",
    );
    assert.equal(resolveConfig(unknown, { INVINCIBLE_AGENT_PRICE: "1,2" }).maxBudgetUsd, 0.5, "unless a price is given");
  });

  it("takes the models a client may switch to from --models, each with its own window and price unless given for all", () => {
    const base = { model: "deepseek-flash", "base-url": "https://api.deepseek.com" };
    assert.deepEqual(resolveConfig(base, {}).models, ["deepseek-flash"], "the configured model alone by default");
    const config = resolveConfig({ ...base, models: " deepseek-v4-pro , deepseek-flash,kimi-k2-test " }, {});
    assert.deepEqual(config.models, ["deepseek-flash", "deepseek-v4-pro", "kimi-k2-test"], "the configured one first, each once");
    assert.deepEqual(resolveConfig(base, { INVINCIBLE_AGENT_MODELS: "deepseek-v4-pro" }).models, ["deepseek-flash", "deepseek-v4-pro"]);
    assert.throws(
      () => resolveConfig({ ...base, models: "deepseek-flash,two words" }, {}),
      (error: Error) => error instanceof UsageError && /--models takes model ids/.test(error.message),
    );
    const kimi = configForModel(config, "kimi-k2-test", {});
    assert.equal(kimi.model, "kimi-k2-test");
    assert.equal(kimi.contextWindow, 256_000, "its own window");
    assert.deepEqual([kimi.price?.input, kimi.price?.output], [0.6, 2.5], "its own price");
    assert.equal(kimi.images, false, "and images only where known to work");
    assert.equal(configForModel(config, "deepseek-flash", {}), config, "the configured model: the configuration as it is");
    const fixed = resolveConfig({ ...base, models: "kimi-k2-test", "context-window": "64000", "max-output-tokens": "4000" }, {});
    assert.deepEqual(
      [configForModel(fixed, "kimi-k2-test", {}).contextWindow, configForModel(fixed, "kimi-k2-test", {}).maxOutputTokens],
      [64_000, 4_000],
      "given for all, kept",
    );
  });

  it("shows images only to models known to take them, unless INVINCIBLE_AGENT_IMAGES says", () => {
    const images = (model: string, baseUrl: string, env: Record<string, string> = {}) => resolveConfig({ model, "base-url": baseUrl }, env).images;
    assert.equal(images("deepseek-flash", "https://api.deepseek.com"), true, "probed: it takes them in tool results");
    assert.equal(images("deepseek-flash", "https://api.deepseek.com/anthropic"), true);
    assert.equal(images("deepseek-pro", "https://api.deepseek.com"), false, "not probed");
    assert.equal(images("claude-opus-5-5", "https://api.anthropic.com"), true);
    assert.equal(images("gpt-5", "https://api.openai.com/v1"), false, "not probed");
    assert.equal(images("some-model", "http://127.0.0.1:9"), false);
    assert.equal(images("some-model", "http://127.0.0.1:9", { INVINCIBLE_AGENT_IMAGES: "on" }), true);
    assert.equal(images("deepseek-flash", "https://api.deepseek.com", { INVINCIBLE_AGENT_IMAGES: "off" }), false);
    assert.equal(images("deepseek-flash", "https://api.deepseek.com", { INVINCIBLE_AGENT_IMAGES: "auto" }), true);
    assert.throws(
      () => images("m", "http://127.0.0.1:9", { INVINCIBLE_AGENT_IMAGES: "yes" }),
      (error: Error) => error instanceof UsageError && /INVINCIBLE_AGENT_IMAGES must be on, off or auto, not "yes"/.test(error.message),
    );
  });

  it("takes its defaults from the environment", () => {
    const config = resolveConfig(
      {},
      {
        INVINCIBLE_AGENT_MODEL: "deepseek-chat",
        INVINCIBLE_AGENT_BASE_URL: "https://api.deepseek.com",
        INVINCIBLE_AGENT_API_KEY_ENV: "MY_KEY",
        MY_KEY: "secret-0123456789",
      },
    );
    assert.equal(config.provider, "openai");
    assert.equal(config.model, "deepseek-chat");
    assert.equal(config.apiKey, "secret-0123456789");
    assert.equal(config.apiKeyEnv, "MY_KEY");
    assert.equal(config.contextWindow, 128_000);
    assert.equal(config.maxOutputTokens, 8192);
    assert.equal(config.price, null, "deepseek-chat's price is no longer listed");
    assert.equal(config.maxTurns, 200);
    assert.equal(config.timeoutS, null);
    assert.equal(config.mode, "auto");
    assert.equal(
      resolveConfig({ model: "m", "base-url": "http://localhost:1" }, { INVINCIBLE_AGENT_BASH_TIMEOUT: "0.4" }).bashTimeoutS,
      1,
      "never below a second",
    );
  });

  it("lets the turn cap follow a time limit, a turn a second of it and at least 200, unless --max-turns sets one", () => {
    const base = { model: "m", "base-url": "http://localhost:1" };
    assert.equal(resolveConfig(base, {}).maxTurns, 200, "no time limit");
    assert.equal(resolveConfig({ ...base, timeout: "1740" }, {}).maxTurns, 1740, "a 29-minute limit");
    assert.equal(resolveConfig({ ...base, timeout: "90.5" }, {}).maxTurns, 200, "never below 200");
    assert.equal(resolveConfig({ ...base, timeout: "1740", "max-turns": "50" }, {}).maxTurns, 50, "--max-turns sets its own");
  });

  it("hides every key variable it knows from the shell, unless passed through by name", () => {
    const env = { MY_KEY: "secret-0123456789", ANTHROPIC_API_KEY: "ak-0123456789", OPENAI_API_KEY: "ok-0123456789" };
    const plain = resolveConfig({ model: "m", "base-url": "https://api.deepseek.com", "api-key-env": "MY_KEY" }, env);
    for (const name of ["MY_KEY", "DEEPSEEK_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"])
      assert.ok(plain.hiddenEnv.includes(name), name);
    assert.deepEqual(plain.passEnv, []);
    const passed = resolveConfig(
      { model: "m", "base-url": "https://api.deepseek.com", "api-key-env": "MY_KEY", "pass-env": ["ANTHROPIC_API_KEY"] },
      { ...env, INVINCIBLE_AGENT_PASS_ENV: "OPENAI_API_KEY, GROQ_API_KEY" },
    );
    assert.deepEqual(passed.passEnv, ["ANTHROPIC_API_KEY"], "the flag wins over the environment default");
    assert.ok(!passed.hiddenEnv.includes("ANTHROPIC_API_KEY"));
    assert.ok(passed.hiddenEnv.includes("OPENAI_API_KEY"));
    const fromEnv = resolveConfig(
      { model: "m", "base-url": "https://api.deepseek.com", "api-key-env": "MY_KEY" },
      { ...env, INVINCIBLE_AGENT_PASS_ENV: "OPENAI_API_KEY, GROQ_API_KEY" },
    );
    assert.deepEqual(fromEnv.passEnv, ["OPENAI_API_KEY", "GROQ_API_KEY"]);
    assert.throws(
      () => resolveConfig({ model: "m", "base-url": "https://x.example", "pass-env": ["not ok"] }, {}),
      /--pass-env takes names of environment variables/,
    );
  });

  it("infers the provider and the key's variable from the endpoint", () => {
    const anthropic = resolveConfig({ model: "claude-opus-5-5" }, { ANTHROPIC_API_KEY: "ak-0123456789" });
    assert.equal(anthropic.provider, "anthropic");
    assert.equal(anthropic.baseUrl, "https://api.anthropic.com");
    assert.equal(anthropic.apiKeyEnv, "ANTHROPIC_API_KEY");
    const deepseek = resolveConfig({ model: "deepseek-chat", "base-url": "https://api.deepseek.com/anthropic" }, { DEEPSEEK_API_KEY: "dk-0123456789" });
    assert.equal(deepseek.provider, "anthropic");
    assert.equal(deepseek.apiKeyEnv, "DEEPSEEK_API_KEY");
    const local = resolveConfig({ model: "qwen3-coder", "base-url": "http://localhost:8000/v1" }, {});
    assert.equal(local.apiKey, undefined);
    assert.deepEqual(local.warnings, []);
    assert.throws(() => resolveConfig({ model: "m", "base-url": "https://x.example", "api-key-env": "bad name" }, {}), UsageError);
  });

  it("reads Gemini's key from GEMINI_API_KEY at Google's endpoint, and hides it from the shell", () => {
    const gemini = resolveConfig(
      { model: "models/gemini-4-neon", "base-url": "https://generativelanguage.googleapis.com/v1beta/openai" },
      { GEMINI_API_KEY: "gk-0123456789" },
    );
    assert.equal(gemini.provider, "openai");
    assert.equal(gemini.apiKeyEnv, "GEMINI_API_KEY");
    assert.equal(gemini.apiKey, "gk-0123456789");
    assert.deepEqual(gemini.warnings, []);
    const other = resolveConfig(
      { model: "deepseek-flash", "base-url": "https://api.deepseek.com" },
      { DEEPSEEK_API_KEY: "dk-0123456789", GEMINI_API_KEY: "gk-0123456789" },
    );
    assert.ok(other.hiddenEnv.includes("GEMINI_API_KEY"), "another provider's key stays out of the shell too");
  });

  it("takes the key itself from INVINCIBLE_AGENT_API_KEY for any endpoint, before the host's usual variable", () => {
    const any = resolveConfig({ model: "m", "base-url": "https://llm.example/v1" }, { INVINCIBLE_AGENT_API_KEY: "ik-0123456789" });
    assert.equal(any.apiKeyEnv, "INVINCIBLE_AGENT_API_KEY");
    assert.equal(any.apiKey, "ik-0123456789");
    assert.deepEqual(any.warnings, []);
    const both = resolveConfig(
      { model: "deepseek-flash", "base-url": "https://api.deepseek.com" },
      { INVINCIBLE_AGENT_API_KEY: "ik-0123456789", DEEPSEEK_API_KEY: "dk-0123456789" },
    );
    assert.equal(both.apiKey, "ik-0123456789", "set for this agent, it comes before the host's usual variable");
    assert.ok(both.hiddenEnv.includes("DEEPSEEK_API_KEY"));
    const named = resolveConfig(
      { model: "m", "base-url": "https://llm.example/v1", "api-key-env": "MY_KEY" },
      { INVINCIBLE_AGENT_API_KEY: "ik-0123456789", MY_KEY: "mk-0123456789" },
    );
    assert.equal(named.apiKey, "mk-0123456789", "a variable named by --api-key-env comes first");
    assert.ok(named.hiddenEnv.includes("INVINCIBLE_AGENT_API_KEY"), "unused, its value is still masked");
    const blank = resolveConfig({ model: "m", "base-url": "https://llm.example/v1" }, { INVINCIBLE_AGENT_API_KEY: "  " });
    assert.equal(blank.apiKey, undefined);
    assert.match(blank.warnings.join("\n"), /INVINCIBLE_AGENT_API_KEY/, "the warning names it");
  });

  it("takes the key from a file (--api-key-file, INVINCIBLE_AGENT_API_KEY_FILE) after --api-key-env and before INVINCIBLE_AGENT_API_KEY, and doesn't read it at start", () => {
    const deepseek = { model: "deepseek-flash", "base-url": "https://api.deepseek.com" };
    const env = {
      INVINCIBLE_AGENT_API_KEY_FILE: "keys/token",
      INVINCIBLE_AGENT_API_KEY: "ik-0123456789",
      DEEPSEEK_API_KEY: "dk-0123456789",
      MY_KEY: "mk-0123456789",
    };
    const file = resolveConfig(deepseek, env);
    assert.equal(file.apiKeyFile, resolve("keys/token"), "a relative path, from the folder the agent starts in");
    assert.equal(file.apiKey, undefined, "each request reads the file");
    assert.equal(file.apiKeyEnv, null);
    assert.deepEqual(file.warnings, [], "a file that isn't there yet is read when a request needs it");
    assert.ok(
      file.hiddenEnv.includes("INVINCIBLE_AGENT_API_KEY") && file.hiddenEnv.includes("DEEPSEEK_API_KEY"),
      "the unused keys stay out of the shell and masked",
    );
    assert.ok(
      !file.hiddenEnv.includes("INVINCIBLE_AGENT_API_KEY_FILE"),
      "a path is no secret to mask: the shell leaves it out as it does every INVINCIBLE_AGENT_ variable",
    );
    assert.equal(resolveConfig({ ...deepseek, "api-key-file": "/run/flag-token" }, env).apiKeyFile, "/run/flag-token", "the option before the variable");
    for (const named of [
      resolveConfig({ ...deepseek, "api-key-env": "MY_KEY", "api-key-file": "/run/flag-token" }, env),
      resolveConfig({ ...deepseek, "api-key-file": "/run/flag-token" }, { ...env, INVINCIBLE_AGENT_API_KEY_ENV: "MY_KEY" }),
    ]) {
      assert.equal(named.apiKey, "mk-0123456789", "a variable named by --api-key-env comes first");
      assert.equal(named.apiKeyFile, null);
    }
    const blank = resolveConfig(deepseek, { ...env, INVINCIBLE_AGENT_API_KEY_FILE: "  " });
    assert.equal(blank.apiKeyFile, null);
    assert.equal(blank.apiKey, "ik-0123456789", "an empty setting names no file");
  });

  it("for ACP, records a model or base URL that isn't set instead of failing, and leaves the model's own checks till one is", () => {
    const acp = { allowUnset: true };
    assert.deepEqual(resolveConfig({}, {}, acp).unset, ["INVINCIBLE_AGENT_MODEL"], "no model: the URL it needs isn't known yet");
    assert.deepEqual(resolveConfig({ model: "deepseek-flash" }, {}, acp).unset, ["INVINCIBLE_AGENT_BASE_URL"]);
    assert.deepEqual(resolveConfig({ model: "claude-opus-5-5" }, {}, acp).unset, []);
    assert.doesNotThrow(() => resolveConfig({ "max-budget-usd": "1" }, {}, acp), "a price waits for the model");
    assert.throws(() => resolveConfig({ "max-budget-usd": "0" }, {}, acp), /--max-budget-usd must be a number above 0/, "a wrong value still fails");
    assert.throws(() => resolveConfig({}, {}), /No model/, "a headless run still fails at once");
  });

  const built = join(ROOT, "dist", "cli.js");
  // npm run check builds first and sets REQUIRE_DIST: there a missing dist/ fails this test rather than skipping it.
  const skipBin = existsSync(built) || process.env.REQUIRE_DIST === "1" ? false : "dist/ isn't built: run npm run build";
  it("runs from the built JavaScript too (the published bin)", { skip: skipBin }, () => {
    assert.ok(existsSync(built), "dist/cli.js is missing: npm run build makes it");
    const run = spawnSync(process.execPath, [built, "--version"], { encoding: "utf8", env: testEnv() });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), VERSION);
    const usage = spawnSync(process.execPath, [built, "-p", "x"], { encoding: "utf8", env: testEnv() });
    assert.equal(usage.status, 2);
  });
});
