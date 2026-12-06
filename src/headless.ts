/**
 * `invincible-agent -p "<task>"`: one run to completion. Exit code 0 when the model finished believing the task is
 * done, 1 when it gave up or failed (turn or time limit, an error, cancelled). Background jobs it started are left
 * running (a server the task asked for must outlive the agent); they are listed before the final event.
 */
import type { AgentConfig } from "./config.ts";
import { FanOut, JsonLines, Pretty, Transcript, type EventSink } from "./agent/events.ts";
import { AgentSession, usageTotals, type RunResult } from "./agent/session.ts";
import { createProvider } from "./providers/index.ts";
import { emptyUsage } from "./providers/types.ts";
import { defaultTools } from "./tools/index.ts";
import { localFiles } from "./tools/paths.ts";
import { ShellSession } from "./tools/shell.ts";
import type { PermissionGate } from "./tools/types.ts";
import { newCounters } from "./agent/events.ts";
import { preview } from "./util/text.ts";
import { VERSION } from "./version.ts";

/** Headless runs allow everything inside the working directory, and outside it only with --allow-outside. */
export const headlessPermissions: PermissionGate = {
  async ask(kind) {
    return kind !== "outside";
  },
};

function writeOut(text: string): void {
  try {
    process.stdout.write(text);
  } catch {
    // stdout closed (a pipe whose reader left): nothing to do
  }
}

export async function runHeadless(config: AgentConfig, task: string): Promise<number> {
  const sinks: EventSink[] = [config.json ? new JsonLines(writeOut) : new Pretty((t) => process.stderr.write(t))];
  let transcript: Transcript | undefined;
  if (config.transcript) {
    transcript = new Transcript(config.transcript);
    sinks.push(transcript);
  }
  const sink = new FanOut(sinks);
  for (const warning of config.warnings) process.stderr.write(`invincible-agent: ${warning}\n`);

  const shell = new ShellSession({
    cwd: config.cwd,
    hideEnv: config.hiddenEnv,
    hideValues: config.apiKey ? [config.apiKey] : [],
    passEnv: config.passEnv,
  });
  const tools = defaultTools({ defaultTimeoutS: config.bashTimeoutS });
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
    price: config.price,
    priceSource: config.priceSource,
    interactive: false,
    defaultTimeoutS: config.bashTimeoutS,
    sink,
  });
  sink.emit({ type: "system", prompt: session.system, tools: tools.specs() });
  sink.emit({
    type: "start",
    version: VERSION,
    provider: config.provider,
    model: config.model,
    base_url: config.baseUrl,
    cwd: config.cwd,
    max_turns: config.maxTurns,
    timeout_s: config.timeoutS,
    context_window: config.contextWindow,
    task,
  });

  const controller = new AbortController();
  let interrupts = 0;
  const onSignal = (): void => {
    interrupts++;
    if (interrupts > 1) process.exit(1);
    controller.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  let result: RunResult;
  try {
    result = await session.run(task, { signal: controller.signal, ...(config.timeoutS ? { timeoutMs: config.timeoutS * 1000 } : {}) });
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
      elapsedMs: 0,
    };
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }

  const running = shell.jobList.filter((job) => !job.done);
  if (running.length) {
    sink.emit({
      type: "notice",
      turn: result.turns,
      kind: "background_jobs",
      message: `Left running: ${running.map((job) => `${job.id} (pid ${job.pid}, log ${job.logPath}): ${preview(job.command, 80)}`).join("; ")}`,
    });
  }
  await shell.dispose({ keepBackground: true });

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
    elapsed_ms: result.elapsedMs,
  });
  if (!config.json && result.summary) writeOut(`${result.summary}\n`);
  transcript?.close();
  return exitCode;
}
