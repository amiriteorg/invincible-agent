import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CLI = join(ROOT, "src", "cli.ts");

export interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
  /** stdout's JSON lines, when --json was given. */
  events: Record<string, unknown>[];
}

/** The environment a test run gets: the agent's own variables cleared, retries made quick. */
export function testEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("INVINCIBLE_AGENT_") && !/_API_KEY$/.test(k)) env[k] = v;
  return {
    ...env,
    FAKE_KEY: "sk-test-not-a-real-key-0123456789",
    INVINCIBLE_AGENT_RETRY_BASE: "0.01",
    INVINCIBLE_AGENT_RETRY_MAX_WAIT: "0.05",
    INVINCIBLE_AGENT_RETRY_BUDGET: "5",
    // Scripted conversations end where their script does; the final check has tests of its own.
    INVINCIBLE_AGENT_FINAL_CHECK: "off",
    // A copy of the history would go to the real home folder; its tests say where.
    INVINCIBLE_AGENT_HISTORY_COPIES: "off",
    ...extra,
  };
}

export function runCli(args: string[], options: { env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number } = {}): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, env: options.env ?? testEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the CLI took longer than ${options.timeoutMs ?? 30_000} ms\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, options.timeoutMs ?? 30_000);
    child.on("error", reject);
    // A run that never reads its stdin (--help, a usage error) can exit before its input is written: the pipe's other
    // end is closed then, and the write fails with EPIPE (or ECONNRESET). That says nothing of the run, whose code and
    // output do; left unhandled, it was an uncaught exception that failed whichever test was running.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && error.code !== "ECONNRESET") reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const events = stdout
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      resolve({ code, stdout, stderr, events });
    });
    child.stdin.end(options.input ?? "");
  });
}

export function tempDir(prefix = "ia-test-"): { path: string; cleanup(): void } {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) };
}

/**
 * A temporary folder that can hold Unix sockets. macOS allows a socket's path 104 bytes (Linux 108), and a long TMPDIR
 * leaves no room: listen fails with EINVAL. The folder is made in TMPDIR when its path leaves 40 bytes for a socket's
 * name, else in /tmp.
 */
export function shortTempDir(prefix = "ia-test-"): { path: string; cleanup(): void } {
  let path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  if (path.length > 62) {
    rmSync(path, { recursive: true, force: true });
    path = realpathSync(mkdtempSync(join("/tmp", prefix)));
  }
  return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) };
}

/** The common flags for a run against a fake model; `key`, the flags that give it its key (FAKE_KEY's by default). */
export const modelArgs = (url: string, provider: "openai" | "anthropic" = "openai", key: readonly string[] = ["--api-key-env", "FAKE_KEY"]): string[] => [
  "--provider",
  provider,
  "--base-url",
  url,
  "--model",
  "fake-model",
  ...key,
];

/** Asserts the exit code, showing what went wrong (the final event, stderr, failed checks in the script) if not. */
export function expectExit(run: CliRun, code: number, model?: { errors: Error[] }): void {
  if (model?.errors.length) throw model.errors[0];
  if (run.code === code) return;
  const last = run.events[run.events.length - 1];
  throw new Error(`exit code ${run.code}, expected ${code}\nfinal: ${JSON.stringify(last)}\nstderr: ${run.stderr}`);
}
