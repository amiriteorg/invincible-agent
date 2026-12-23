/**
 * `invincible-agent -p "<task>"`: one run to completion. Exit code 0 when the model finished believing the task is
 * done, 1 when it gave up or failed (turn or time limit, spend ceiling, an error, cancelled). Background jobs it
 * started are left running (a server the task asked for must outlive the agent); they are listed before the final
 * event. The MCP servers --mcp-config names start before the run, within its time limit, and stop after it.
 */
import { currentKey, type AgentConfig } from "./config.ts";
import type { McpConnection, McpServerSpec } from "./mcp/client.ts";
import { connectServers, serverEnv, sseNotice } from "./mcp/connect.ts";
import { mcpTools } from "./mcp/tools.ts";
import { FanOut, JsonLines, Pretty, Transcript, type EventSink } from "./agent/events.ts";
import { AgentSession, usageTotals, type RunResult } from "./agent/session.ts";
import { findInstructions } from "./agent/instructions.ts";
import { knownSecrets, secretFinder, secretMasker } from "./util/secrets.ts";
import { createProvider } from "./providers/index.ts";
import { emptyUsage } from "./providers/types.ts";
import { HistoryCopy } from "./tools/history-copy.ts";
import { defaultTools } from "./tools/index.ts";
import { localFiles } from "./tools/paths.ts";
import { ToolRegistry } from "./tools/registry.ts";
import { ShellSession } from "./tools/shell.ts";
import type { PermissionGate } from "./tools/types.ts";
import { newCounters } from "./agent/events.ts";
import { reasoningRecord } from "./providers/reasoning.ts";
import { preview } from "./util/text.ts";
import { VERSION } from "./version.ts";

/**
 * Headless runs allow everything inside the working directory, and outside it only with --allow-outside. Not a
 * commit or push that would send out what looks like a credential: with no one to ask, that is refused.
 */
export const headlessPermissions: PermissionGate = {
  async ask(kind) {
    return kind !== "outside" && kind !== "secret";
  },
};

/** Starts the run's MCP servers, all at once, within the time left; one that fails is left out and said so. */
async function startMcpServers(config: AgentConfig, startedAt: number): Promise<{ connections: McpConnection[]; notices: string[] }> {
  if (!config.mcpServers.length) return { connections: [], notices: [] };
  const left: string[] = [];
  const specs: McpServerSpec[] = [];
  for (const server of config.mcpServers) {
    if (server.transport === "sse") left.push(sseNotice(server.name));
    else if (server.transport === "http") specs.push({ name: server.name, transport: "http", url: server.url, headers: server.headers });
    else specs.push({ name: server.name, transport: "stdio", command: server.command, args: server.args, env: serverEnv(config, server.env), cwd: config.cwd });
  }
  const remaining = config.timeoutS ? config.timeoutS * 1000 - (Date.now() - startedAt) : Infinity;
  const { connections, notices } = await connectServers(specs, "run", { timeoutMs: Math.max(1, Math.min(30_000, remaining)) });
  return { connections, notices: [...left, ...notices] };
}

function writeOut(text: string): void {
  try {
    process.stdout.write(text);
  } catch {
    // stdout closed (a pipe whose reader left): nothing to do
  }
}

export async function runHeadless(config: AgentConfig, task: string): Promise<number> {
  const startedAt = Date.now();
  const sinks: EventSink[] = [config.json ? new JsonLines(writeOut) : new Pretty((t) => process.stderr.write(t))];
  let transcript: Transcript | undefined;
  if (config.transcript) {
    transcript = new Transcript(config.transcript);
    sinks.push(transcript);
  }
  const sink = new FanOut(sinks);
  for (const warning of config.warnings) process.stderr.write(`invincible-agent: ${warning}\n`);

  const controller = new AbortController();
  let interrupts = 0;
  const onSignal = (): void => {
    interrupts++;
    if (interrupts > 1) process.exit(1);
    controller.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const key = currentKey(config);
  const shell = new ShellSession({
    cwd: config.cwd,
    hideEnv: config.hiddenEnv,
    hideValues: key ? [key] : [],
    passEnv: config.passEnv,
  });
  // Read at each use: a key file's key can change during the run.
  const known = (): string[] => knownSecrets(currentKey(config), config.hiddenEnv);
  const builtIn = defaultTools({ defaultTimeoutS: config.bashTimeoutS });
  const mcp = await startMcpServers(config, startedAt);
  const tools = mcp.connections.length ? new ToolRegistry([...builtIn.tools, ...mcpTools(mcp.connections, new Set(builtIn.names))]) : builtIn;
  const serverInstructions = Object.fromEntries(mcp.connections.filter((c) => c.instructions).map((c) => [c.name, c.instructions!]));
  const instructions = config.instructions ? findInstructions(config.cwd) : { files: [], unread: [], nested: [], skipped: [] };
  const session = new AgentSession({
    provider: createProvider(config),
    tools,
    shell,
    root: config.cwd,
    allowOutside: config.allowOutside,
    files: localFiles,
    permissions: headlessPermissions,
    maxTurns: config.maxTurns,
    contextWindow: config.contextWindow,
    reserveTokens: Math.min(config.maxOutputTokens, Math.floor(config.contextWindow / 4)),
    maxOutputTokens: config.maxOutputTokens,
    price: config.price,
    priceSource: config.priceSource,
    interactive: false,
    defaultTimeoutS: config.bashTimeoutS,
    ...(config.timeoutS ? { timeLimitS: config.timeoutS } : {}),
    finalCheck: config.finalCheck,
    syntaxCheck: config.syntaxCheck,
    images: config.images,
    ...(mcp.connections.length ? { serverInstructions } : {}),
    instructions,
    ...(config.blockRules.length ? { blockRules: config.blockRules } : {}),
    // Off by default here: a task may need to see or move a key it is given (INVINCIBLE_AGENT_MASK_SECRETS=on masks).
    ...(config.maskSecrets === true ? { maskSecrets: secretMasker(known) } : {}),
    // Whether masked or not: a commit or push that would send out a credential is refused.
    findSecrets: secretFinder(known),
    sink,
  });
  sink.emit({ type: "system", prompt: session.system, tools: tools.specs() });
  sink.emit({
    type: "start",
    version: VERSION,
    provider: config.provider,
    model: config.model,
    base_url: config.baseUrl,
    family: config.profile.family,
    cwd: config.cwd,
    max_turns: config.maxTurns,
    timeout_s: config.timeoutS,
    max_budget_usd: config.maxBudgetUsd,
    context_window: config.contextWindow,
    reasoning: reasoningRecord(config.reasoning),
    instructions: instructions.files.map((f) => (f.truncated ? `${f.path} (cut short)` : f.path)),
    instructions_skipped: instructions.skipped,
    task,
  });
  for (const notice of mcp.notices) sink.emit({ type: "notice", turn: 0, kind: "mcp", message: notice });
  const history = config.historyCopiesDir ? new HistoryCopy(config.historyCopiesDir, config.cwd) : null;
  for (const notice of history?.notices ?? []) sink.emit({ type: "notice", turn: 0, kind: "history_copy", message: notice });

  let result: RunResult;
  try {
    result = await session.run(task, {
      signal: controller.signal,
      startedAt,
      ...(config.timeoutS ? { timeoutMs: config.timeoutS * 1000 } : {}),
      ...(config.maxBudgetUsd !== null ? { maxBudgetUsd: config.maxBudgetUsd } : {}),
    });
  } catch (error) {
    result = {
      status: "error",
      summary: "",
      error: `Internal error: ${(error as Error).stack ?? String(error)}`,
      turns: 0,
      usage: emptyUsage(),
      costUsd: null,
      costSource: "unknown",
      counters: newCounters(),
      toolErrorsBy: {},
      checks: null,
      filesNotParsing: null,
      elapsedMs: 0,
    };
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  // A command moved to the background is stopped with the shell, as a foreground one would be: it isn't left running.
  const running = shell.jobList.filter((job) => !job.done && !job.moved);
  if (running.length) {
    sink.emit({
      type: "notice",
      turn: result.turns,
      kind: "background_jobs",
      message: `Left running: ${running.map((job) => `${job.id} (pid ${job.pid}, log ${job.logPath}): ${preview(job.command, 80)}`).join("; ")}`,
    });
  }
  await Promise.all([shell.dispose({ keepBackground: true }), ...mcp.connections.map((c) => c.close())]);
  for (const notice of history?.finish() ?? []) sink.emit({ type: "notice", turn: result.turns, kind: "history_copy", message: notice });

  const exitCode = result.status === "done" ? 0 : 1;
  sink.emit({
    type: "final",
    status: result.status,
    exit_code: exitCode,
    summary: result.summary,
    ...(result.error ? { error: result.error } : {}),
    turns: result.turns,
    usage: usageTotals(result.usage),
    cost_usd: result.costUsd,
    cost_source: result.costSource,
    counters: result.counters,
    tool_errors_by: result.toolErrorsBy,
    checks: result.checks,
    files_not_parsing: result.filesNotParsing,
    elapsed_ms: result.elapsedMs,
    reasoning: reasoningRecord(config.reasoning),
  });
  if (!config.json && result.summary) writeOut(`${result.summary}\n`);
  transcript?.close();
  return exitCode;
}
