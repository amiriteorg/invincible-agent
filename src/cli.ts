#!/usr/bin/env node
/**
 * invincible-agent -p "<task>" [options]   one task, run to completion
 * invincible-agent acp [options]           the Agent Client Protocol on stdio
 *
 * Exit codes: 0 it finished believing the task is done; 1 it gave up or failed; 2 usage error.
 */
import { parseArgs } from "node:util";
import { resolveConfig, UsageError, type CliValues } from "./config.ts";
import { NAME, VERSION } from "./version.ts";

const HELP = `${NAME} ${VERSION}: a coding agent that plans, edits, runs and verifies its work until the task is done.

Usage:
  ${NAME} -p "<task>" [options]    run one task to completion (headless)
  ${NAME} acp [options]            serve the Agent Client Protocol on stdin/stdout

Model:
  --model <id>               the model (env INVINCIBLE_AGENT_MODEL)
  --provider <name>          openai (any OpenAI-compatible Chat Completions API) or anthropic (Messages API)
                             (env INVINCIBLE_AGENT_PROVIDER; default: anthropic for an "anthropic" URL or a claude
                             model without a URL, else openai)
  --base-url <url>           the API's base URL (env INVINCIBLE_AGENT_BASE_URL; anthropic defaults to
                             https://api.anthropic.com)
  --api-key-env <NAME>       the environment variable that holds the API key (env INVINCIBLE_AGENT_API_KEY_ENV; or
                             the key itself in INVINCIBLE_AGENT_API_KEY). A key is never taken as an argument, and
                             never printed.
  --api-key-file <PATH>      a file that holds the API key, read at each model request, so a key changed in it is
                             sent from the next one on (env INVINCIBLE_AGENT_API_KEY_FILE; after --api-key-env, before
                             INVINCIBLE_AGENT_API_KEY)
  --models <a,b,…>           acp only: the other models a client may switch a session to, on the same endpoint (env
                             INVINCIBLE_AGENT_MODELS)
  INVINCIBLE_AGENT_ROUTES    several models, each with its own endpoint and key, as JSON: [{"model": "…", "baseUrl":
                             "…", "keyEnv": "<the variable that holds its key>"}], the everyday one first, the
                             strongest last. --model picks one, or "auto" (the default) routes between them: up when
                             the work is stuck, to another when a key or an endpoint fails
  --context-window <tokens>  the model's context window (default: known models, else 128000)
  --max-output-tokens <n>    max_tokens of a reply (default: per model; lowered if the endpoint refuses it)
  --temperature <t>          sampling temperature (default: the endpoint's own)
  --thinking on|off          the model's thinking: DeepSeek's toggle, Claude's adaptive thinking (env
                             INVINCIBLE_AGENT_THINKING; default: the endpoint's own)
  --effort <level>           low, medium, high, xhigh or max: Claude's output_config.effort, reasoning_effort for
                             Chat Completions (env INVINCIBLE_AGENT_EFFORT; default: the endpoint's own)
  --thinking-budget <tokens> Claude's older models: think with this budget (budget_tokens, at least 1024; env
                             INVINCIBLE_AGENT_THINKING_BUDGET)

Run:
  -p, --prompt <task>        the task; "-" reads it from stdin
  --cwd <dir>                the working directory (default: the current one)
  --max-turns <n>            model turns at most (default 200; under --timeout, a turn a second of it, at least 200)
  --timeout <seconds>        time limit for the run (default: none)
  --max-budget-usd <usd>     spend ceiling: a run stops, exit 1, before a model request whose most cost could take
                             the total past it (in ACP, each session's unless its client sets one); needs the
                             model's price (default: none)
  --allow-outside            let the file tools read and write outside the working directory
  --pass-env <NAME>          let the shell see this key variable; by default the key in use and every key
                             variable known for a provider are hidden from commands (repeatable; env
                             INVINCIBLE_AGENT_PASS_ENV, comma-separated)
  --json                     JSON lines on stdout: start, assistant, tool_call, tool_result, usage, retry,
                             notice, plan, final
  --transcript <file>        write a full JSONL transcript of the run
  --mcp-config <file>        MCP servers for the run, as {"mcpServers": {"<name>": {"command": "…", "args": [],
                             "env": {}} or {"url": "…", "headers": {}}}}; "\${NAME}" in a value takes that
                             environment variable (repeatable)
  --mode <mode>              acp only: auto (default), accept-edits, ask or plan (only reading runs): which
                             actions ask the client's permission first (env INVINCIBLE_AGENT_MODE)
  --mcp-over-acp             acp only: take MCP servers a client offers over the connection itself (the ACP RFD
                             "MCP-over-ACP", its connect-less draft), and say so at initialize; off by default, as
                             clients on another draft of it would lose their servers (env INVINCIBLE_AGENT_MCP_OVER_ACP,
                             on or off)

  -h, --help                 this help
  -v, --version              the version

Exit codes: 0 finished believing the task is done; 1 gave up or failed; 2 usage error.
`;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true; strict: true }>>;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const cli: CliValues = values;
  if (positionals[0] === "acp") {
    if (positionals.length > 1) throw new UsageError(`Unexpected argument: ${positionals[1]}`);
    if (values.prompt !== undefined) throw new UsageError("-p doesn't go with acp: in ACP mode the client sends the prompts.");
    if (values.json) process.stderr.write(`${NAME}: --json is ignored in ACP mode (stdout carries the protocol).\n`);
    if (values["mcp-config"]?.length) throw new UsageError("--mcp-config is for headless runs: in ACP mode the client names each session's MCP servers.");
    // ACP answers initialize without a model, and names what to set when a session needs it.
    const config = resolveConfig(cli, process.env, { allowUnset: true });
    const { runAcp } = await import("./acp.ts");
    return runAcp({ ...config, json: false });
  }
  if (positionals.length) throw new UsageError(`Unexpected argument: ${positionals[0]}. Give the task with -p "<task>".`);
  if (values.prompt === undefined) throw new UsageError('No task: give one with -p "<task>" (or -p - to read it from stdin), or run "acp".');
  const task = values.prompt === "-" ? await readStdin() : values.prompt;
  if (!task.trim()) throw new UsageError("The task is empty.");
  const config = resolveConfig(cli);
  const { runHeadless } = await import("./headless.ts");
  return runHeadless(config, task);
}

const OPTIONS = {
  prompt: { type: "string", short: "p" },
  cwd: { type: "string" },
  model: { type: "string" },
  provider: { type: "string" },
  "base-url": { type: "string" },
  "api-key-env": { type: "string" },
  "api-key-file": { type: "string" },
  "max-turns": { type: "string" },
  timeout: { type: "string" },
  "max-budget-usd": { type: "string" },
  json: { type: "boolean" },
  transcript: { type: "string" },
  "allow-outside": { type: "boolean" },
  "mcp-over-acp": { type: "boolean" },
  "context-window": { type: "string" },
  "max-output-tokens": { type: "string" },
  models: { type: "string" },
  temperature: { type: "string" },
  thinking: { type: "string" },
  effort: { type: "string" },
  "thinking-budget": { type: "string" },
  mode: { type: "string" },
  "pass-env": { type: "string", multiple: true },
  "mcp-config": { type: "string", multiple: true },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

async function exit(code: number): Promise<never> {
  // Let stdout drain (a pipe) before exiting: the last JSON line must not be lost.
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  process.exit(code);
}

// A reader that goes away (a closed pipe) is not a reason to crash.
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

main(process.argv.slice(2)).then(
  (code) => exit(code),
  (error: unknown) => {
    if (error instanceof UsageError) {
      process.stderr.write(`${NAME}: ${error.message}\nRun "${NAME} --help" for usage.\n`);
      return exit(2);
    }
    process.stderr.write(`${NAME}: ${(error as Error).stack ?? String(error)}\n`);
    return exit(1);
  },
);
