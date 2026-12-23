import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { writesMaskedSecret } from "../util/secrets.ts";
import { formatDuration, preview } from "../util/text.ts";
import { blockedBy, blockedNote, destroyedNote, destructive, historyIn, insideRoot, readsOnly, type ScriptReader } from "./approval.ts";
import { goingOut, goingOutRefusal, goingOutTitle } from "./git-secrets.ts";
import { missingCommands, notFoundHint, notFoundProbe } from "./notfound.ts";
import { applyPatch } from "./patch.ts";
import { patchInCommand } from "./patch-apply.ts";
import { MAX_COMMAND_OUTPUT, type CommandResult } from "./shell.ts";
import { fail, ok, type Tool, type ToolContext, type WorkState } from "./types.ts";

export interface BashToolOptions {
  /** Seconds a command may run when the call doesn't say (default 120). */
  defaultTimeoutS?: number;
  /** The most a call may ask for (default 3600). */
  maxTimeoutS?: number;
  /**
   * The longest a call waits for a command given a longer timeout (default 120): one still running then goes on in the
   * background, so a single command can't hold up the run (a 20-minute OCR pass on one CPU, say).
   */
  foregroundWaitS?: number;
}

/** Commands that only look at things: running only these doesn't count as checking the work. */
const LOOK_ONLY = new Set(
  "ls cat head tail less more pwd echo printf wc grep egrep fgrep rg ag find fd tree file stat which type whereis du df cd true date env printenv id whoami uname hostname ps sort uniq cut tr nl diff cmp xxd od hexdump jq basename dirname realpath readlink column awk".split(
    " ",
  ),
);
const GIT_LOOK = new Set("status diff log show branch remote ls-files blame rev-parse describe".split(" "));

/** Whether a command only inspects (ls, cat, grep, git status …) rather than running or building something. */
export function looksOnly(command: string): boolean {
  const segments = command
    .split(/&&|\|\||[;|\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!segments.length) return true;
  return segments.every((segment) => {
    const words = segment.split(/\s+/).filter((w) => !/^\w+=/.test(w) && w !== "sudo" && w !== "command" && w !== "builtin");
    const first = (words[0] ?? "").replace(/^\(+/, "");
    if (!first) return true;
    if (first === "git") return GIT_LOOK.has(words[1] ?? "");
    if (first === "sed") return words.includes("-n") && !words.some((w) => w.startsWith("-i"));
    return LOOK_ONLY.has(first);
  });
}

/** Files whose content is code: only running something checks a change to one. */
const CODE =
  /\.(?:py|pyx|js|mjs|cjs|ts|tsx|jsx|go|rs|c|cc|cpp|cxx|h|hh|hpp|java|kt|kts|scala|rb|php|cs|fs|swift|m|mm|sh|bash|zsh|pl|pm|lua|r|jl|ex|exs|erl|hs|ml|clj|dart|zig|nim|sql|vue|svelte|mk|cmake|gradle)$|(?:^|\/)(?:Makefile|Dockerfile|CMakeLists\.txt|Rakefile|Gemfile)$/i;

/**
 * A command ran. Something that runs (a test, a build, the program) checks every change so far. A command that only
 * looks (cat, grep, diff) checks the changed files it names, if they aren't code: a data or text file shown back is
 * checked, a source file only by running something.
 */
function noteRun(state: WorkState, command: string): void {
  if (!looksOnly(command)) {
    state.lastRunSeq = state.seq;
    state.editedSinceRun.clear();
    return;
  }
  for (const file of [...state.editedSinceRun]) {
    const name = file.split("/").pop() ?? file;
    if (!CODE.test(file) && (command.includes(file) || command.includes(name))) state.editedSinceRun.delete(file);
  }
  if (!state.editedSinceRun.size) state.lastRunSeq = state.seq;
}

/** A command given as an argument list (["bash", "-lc", "…"], ["ls", "-la"]) as one command line. */
function commandFromArray(parts: unknown[]): string | null {
  if (!parts.length || !parts.every((p) => typeof p === "string")) return null;
  const words = parts as string[];
  if (words.length >= 3 && /^(?:\/\S*\/)?(?:ba|z|da)?sh$/.test(words[0]!) && /^-\w*c\w*$/.test(words[1]!)) return words.slice(2).join(" ");
  return words.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(" ");
}

/** A command that outlasted the wait: what it printed so far, and how to follow it. */
function formatMoved(result: CommandResult, timeoutS: number, waitS: number): string {
  const id = result.movedTo!;
  const waitFor = Math.max(1, Math.min(600, timeoutS - waitS));
  return [
    result.output.trimEnd() || "(no output yet)",
    `[still running after ${formatDuration(waitS * 1000)}, so it goes on in the background as job ${id}, killed at its timeout (${timeoutS} s) if it hasn't ended. Wait for it with bash_output {"id": "${id}", "wait_seconds": ${waitFor}} (that returns as soon as it ends), meanwhile do other work, or stop it with bash_kill {"id": "${id}"}. Its cd and variables won't carry over to later commands.]`,
  ].join("\n");
}

function format(result: CommandResult, ctx: ToolContext, timeoutS: number, maxTimeoutS: number): string {
  const lines: string[] = [result.output.trimEnd() || "(no output)"];
  if (result.timedOut) {
    lines.push(
      `[timed out after ${timeoutS} s: the command and every process it started were killed. If it needs longer, pass a larger timeout (up to ${maxTimeoutS} s); if it never ends on its own (a server, a watcher, an interactive program), start it with run_in_background and check it with bash_output.]`,
    );
  } else if (result.flooded) {
    lines.push(
      `[the command wrote more than ${MAX_COMMAND_OUTPUT / 1024 / 1024} MB of output and was killed: send its output to a file and look at it with head, tail or grep]`,
    );
  } else if (result.cancelled) lines.push("[cancelled: the command was killed]");
  else if (result.exitCode === null) lines.push(`[killed by ${result.signal ?? "a signal"}]`);
  else lines.push(`[exit code ${result.exitCode}${result.durationMs >= 10_000 ? `, ${formatDuration(result.durationMs)}` : ""}]`);
  if (result.leftRunning) lines.push(`[processes this command started are still running; their output goes to ${result.logPath}]`);
  if (result.cwd !== ctx.root) lines.push(`[cwd: ${result.cwd}]`);
  return lines.join("\n");
}

/**
 * How a command failed, for the count of tool errors by kind: a timeout, too much output, cancelled, killed by a signal,
 * a command not found (127), a shell syntax error (2, as a quoting slip gives), or another non-zero exit.
 */
function commandFailure(result: CommandResult): string {
  if (result.timedOut) return "timeout";
  if (result.flooded) return "flooded";
  if (result.cancelled) return "cancelled";
  if (result.exitCode === null) return "signal";
  if (result.exitCode === 127) return "command_not_found";
  if (result.exitCode === 2 && /syntax error|unexpected EOF|unterminated quoted string/i.test(result.output)) return "shell_syntax";
  return "exit";
}

/** What a headless run whose task asks for the history to change says the first time a command would rewrite or prune it. */
export const historyRefusal = (what: string): string =>
  `Refused, this once: ${what} rewrites or prunes the repository's git history, which can't be got back once old commits are pruned. Do that only if the task asks for it in so many words: if it does, run the same command again, and it will run. Otherwise leave the history as it is.`;

/** What a headless run whose task doesn't ask for the history to change says of every command that would rewrite or prune it. */
export const historyKept = (what: string): string =>
  `Refused: ${what} rewrites or prunes the repository's git history, which can't be got back once old commits are pruned, and the task doesn't ask for that. Nothing that does it will run in this run: not this command again, nor a script or other commands that do the same. Leave the history as it is; if you think the task needs it, say so in your summary.`;

/** What a headless run says the first time a command would remove a repository that was there before it. */
export const repositoryRefusal = (what: string): string =>
  `Refused, this once: ${what} removes a git repository that was there before this run, and its whole history with it, which can't be got back here. Do that only if the task asks for it: if it does, run the same command again, and it will run. Otherwise leave the repository where it is.`;

/** A script a command line runs, read for the history check: a file of 1 MB at most, or null. */
const readScript: ScriptReader = (path) => {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size <= 1_000_000 ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
};

/**
 * The history rule for a command a headless run would run, however it runs (bash, a terminal, a line typed into one,
 * a check verify runs): the refusal to return, or null to go on. A command that rewrites or prunes the repository's
 * history, by itself or by a script it runs, is refused every time when the task doesn't ask for that (12 Dec 2026:
 * models repeated each refused command until it ran, or ran the same git commands from a script they wrote). When the
 * task asks, it is refused once with the reason, and runs when the same command comes again, so it runs only when the
 * model means it. A whole repository that was there before the run is refused once whatever the task says: a task that
 * wants a folder gone seldom names its history. Runs with someone to ask (ACP) are asked about destructive commands
 * instead.
 */
export function historyCheck(command: string, cwd: string, ctx: ToolContext): string | null {
  if (ctx.interactive !== false) return null;
  const history = historyIn(command, cwd, ctx.root, readScript, performance.timeOrigin);
  if (!history) return null;
  if (history.history && !ctx.state.historyAsked) return historyKept(history.what);
  if (ctx.state.historyRefused.has(command)) return null;
  ctx.state.historyRefused.add(command);
  return history.history ? historyRefusal(history.what) : repositoryRefusal(history.what);
}

export function bashTools(options: BashToolOptions = {}): Tool[] {
  const defaultTimeoutS = options.defaultTimeoutS ?? 120;
  const maxTimeoutS = Math.max(defaultTimeoutS, options.maxTimeoutS ?? 3600);
  const foregroundWaitS = options.foregroundWaitS ?? 120;

  /** Seconds left before the run's deadline, less a margin (to report back and finish), or null without one. */
  const secondsLeft = (ctx: ToolContext): number | null => {
    if (!ctx.deadline) return null;
    const left = (ctx.deadline - Date.now()) / 1000;
    return left - Math.min(5, left * 0.1);
  };

  const bash: Tool = {
    name: "bash",
    description: [
      "Run a shell command in the working directory and get its output (stdout and stderr together) and exit code.",
      "The shell keeps its state between calls: the current directory, variables, functions and aliases persist (cd once, then use relative paths).",
      "Commands are non-interactive: stdin is empty and there is no terminal, so never start editors, pagers or prompts; use flags such as -y, --no-pager, git commit -m.",
      `A command is killed, with everything it started, after timeout seconds (default ${defaultTimeoutS}).`,
      `With a longer timeout, a command still running after ${formatDuration(foregroundWaitS * 1000)} goes on in the background: the call returns its output so far and a job id to follow with bash_output.`,
      "Start servers, watchers and other long-running processes with run_in_background: true, then check them with bash_output and stop them with bash_kill.",
      "Long output keeps its head and tail; filter it (grep, tail, head) when you need a specific part.",
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command to run (bash syntax)." },
        timeout: {
          type: "integer",
          minimum: 1,
          maximum: maxTimeoutS,
          description: `Seconds before it is killed (default ${defaultTimeoutS}, at most ${maxTimeoutS}).`,
        },
        run_in_background: { type: "boolean", description: "Start it and return at once with a job id, for servers and other long-running processes." },
      },
      required: ["command"],
      additionalProperties: false,
    },
    readOnly: false,
    kind: "execute",
    aliases: [
      "shell",
      "sh",
      "run",
      "runcommand",
      "runshellcommand",
      "runterminalcmd",
      "execute",
      "executecommand",
      "executebash",
      "exec",
      "terminal",
      "cmd",
      "command",
      "bashtool",
      "runbash",
      "shellexec",
      "localshell",
      "containerexec",
      "executeshell",
      "runcmd",
    ],
    argAliases: {
      cmd: "command",
      script: "command",
      code: "command",
      shellcommand: "command",
      commandline: "command",
      commands: "command",
      bashcommand: "command",
      input: "command",
      timeoutseconds: "timeout",
      timeoutsecs: "timeout",
      timeoutsec: "timeout",
      timeouts: "timeout",
      timeoutms: "timeout",
      background: "run_in_background",
      runbackground: "run_in_background",
      isbackground: "run_in_background",
      inbackground: "run_in_background",
      async: "run_in_background",
      detach: "run_in_background",
    },
    normalize(args, repairs) {
      const out = { ...args };
      if (Array.isArray(out.command)) {
        const joined = commandFromArray(out.command);
        if (joined !== null) {
          out.command = joined;
          repairs.push("joined a command given as a list of arguments");
        }
      }
      // Claude Code's Bash takes milliseconds: 120000 means two minutes, not 33 hours. Only a value that can
      // only be milliseconds is read so (above the maximum in seconds, at least 10,000, whole seconds); 5400 is
      // an hour and a half, lowered to the maximum.
      const t = typeof out.timeout === "string" ? Number(out.timeout) : out.timeout;
      if (typeof t === "number" && t > maxTimeoutS && t >= 10_000 && t % 1000 === 0 && t <= maxTimeoutS * 1000) {
        out.timeout = Math.ceil(t / 1000);
        repairs.push(`read timeout ${t} as milliseconds (${out.timeout} s)`);
      }
      delete out.restart;
      delete out.description;
      return out;
    },
    title: (args) => `Run ${preview(String(args.command ?? ""), 80)}`,
    async run(args, ctx) {
      const command = String(args.command);
      if (!command.trim()) return fail("The command is empty.", { errorKind: "empty" });
      // With secrets masked, a placeholder the model holds would go into a file (sed -i, a heredoc) in place of the value.
      const masked = ctx.masksSecrets ? writesMaskedSecret(command) : null;
      if (masked) return fail(masked, { errorKind: "masked_secret" });
      // apply_patch typed as a command, as models trained on Codex-style edits run it: there's no such program, so the
      // agent applies the patch itself, asking about each file as an edit.
      const patch = patchInCommand(command);
      if (patch) return applyPatch(patch.text, ctx, patch.cd ? resolve(ctx.shell.cwd, patch.cd) : ctx.shell.cwd);
      const rule = blockedBy(command, ctx.blockRules ?? []);
      if (rule) return fail(blockedNote(rule), { errorKind: "blocked" });
      // A command that can only read, inside the working directory: accept-edits mode runs it without asking. One that
      // destroys what can't be got back: ACP asks first, in auto only when it reaches past the session's folder.
      const readOnly = readsOnly(command) && (ctx.allowOutside || insideRoot(command, ctx.shell.cwd, ctx.root));
      const danger = destructive(command, ctx.shell.cwd, ctx.root);
      // The repository's history rewritten or pruned, with no one to ask (historyCheck).
      const history = historyCheck(command, ctx.shell.cwd, ctx);
      if (history) return fail(history, { errorKind: "history" });
      // A commit or a push that would send out what looks like a credential: asked about each time (ACP), refused
      // where there is no one to ask (headless). The one question about this command.
      const secrets = ctx.findSecrets ? await goingOut(command, ctx.shell.cwd, ctx.root, ctx.findSecrets, ctx.signal) : null;
      const allowed = secrets
        ? await ctx.permissions.ask("secret", {
            toolCallId: ctx.callId,
            title: goingOutTitle(command, secrets),
            toolKind: "execute",
            rawInput: args,
            ...(danger ? { destructive: danger } : {}),
          })
        : await ctx.permissions.ask("command", {
            toolCallId: ctx.callId,
            title: `Run ${preview(command, 200)}`,
            toolKind: "execute",
            rawInput: args,
            ...(readOnly ? { readOnly } : {}),
            ...(danger ? { destructive: danger } : {}),
          });
      if (!allowed && secrets) return fail(goingOutRefusal(secrets), { errorKind: "secret" });
      if (!allowed)
        return fail("The user declined to run this command. Don't run it again; choose another approach or explain what you need.", { errorKind: "declined" });
      // The record keeps every destructive command run, asked about or not.
      if (danger) ctx.onNotice?.("destructive", destroyedNote(danger, command));
      if (args.run_in_background === true) {
        const job = ctx.shell.startBackground(command);
        job.seq = ctx.state.seq;
        // A moment to catch a command that fails at once (not found, port in use).
        const first = await ctx.shell.readJob(job, 1500, ctx.signal);
        noteRun(ctx.state, command);
        const status = job.done ? `It already exited with code ${job.exitCode ?? job.signal}.` : "It is running.";
        if (job.done) job.endShown = true;
        return ok(
          [
            `Started job ${job.id} (pid ${job.pid}). ${status} Read its new output with bash_output {"id": "${job.id}"} (wait_seconds waits for more), stop it with bash_kill {"id": "${job.id}"}.`,
            first.output.trim() ? `Output so far:\n${first.output.trimEnd()}` : "No output yet.",
          ].join("\n"),
        );
      }
      let timeoutS = typeof args.timeout === "number" ? args.timeout : defaultTimeoutS;
      const left = secondsLeft(ctx);
      if (left !== null) {
        if (left <= 0)
          return fail("There is no time left in this run to start a command. Finish now with a summary of what was done.", { errorKind: "no_time" });
        timeoutS = Math.max(1, Math.min(timeoutS, Math.floor(left)));
      }
      const wait = timeoutS > foregroundWaitS ? { detachAfterMs: foregroundWaitS * 1000 } : {};
      const result = await ctx.shell.run(command, { timeoutMs: timeoutS * 1000, signal: ctx.signal, ...wait });
      if (result.movedTo) {
        // Not finished, so it checks nothing yet: reading its output later does (bash_output).
        const job = ctx.shell.job(result.movedTo);
        if (job) job.seq = ctx.state.seq;
        return ok(formatMoved(result, timeoutS, foregroundWaitS));
      }
      noteRun(ctx.state, command);
      const failed = result.timedOut || result.cancelled || result.flooded || result.exitCode !== 0;
      let content = format(result, ctx, timeoutS, maxTimeoutS);
      // A command that wasn't found: what is there instead, and how it could be installed.
      if (result.exitCode === 127 && !result.timedOut && !result.cancelled) {
        const names = missingCommands(result.output);
        if (names.length) {
          try {
            const probe = await ctx.shell.run(notFoundProbe(names), { timeoutMs: 5000, signal: ctx.signal });
            content += `\n${notFoundHint(names, probe.output)}`;
          } catch {
            // no hint, then
          }
        }
      }
      if (!failed) return ok(content, { exitCode: 0 });
      return fail(content, { ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}), errorKind: commandFailure(result) });
    },
  };

  const idParam = { type: "string" as const, description: "The job id that bash returned for a run_in_background command (bg1, bg2 …)." };
  const idAliases = { bashid: "id", shellid: "id", jobid: "id", processid: "id", taskid: "id", job: "id", pid: "id", backgroundid: "id" };

  const unknownJob = (id: string, ctx: ToolContext): string => {
    const jobs = ctx.shell.jobList;
    return `There is no background job "${id}". ${jobs.length ? `Jobs: ${jobs.map((j) => `${j.id} (${j.done ? "exited" : "running"}: ${preview(j.command, 60)})`).join("; ")}.` : "No job has been started with run_in_background."}`;
  };

  const bashOutput: Tool = {
    name: "bash_output",
    description:
      "Read the new output of a background job started with bash run_in_background, and whether it is still running or how it exited. wait_seconds waits until it exits or that many seconds pass (use it instead of sleep).",
    parameters: {
      type: "object",
      properties: {
        id: idParam,
        wait_seconds: { type: "integer", minimum: 0, maximum: 600, description: "Wait up to this many seconds for the job to finish first (default 0)." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    readOnly: true,
    kind: "execute",
    aliases: ["bashoutput", "getoutput", "readoutput", "checkoutput", "joboutput", "backgroundoutput", "getjoboutput", "shelloutput"],
    argAliases: { ...idAliases, wait: "wait_seconds", waitsecs: "wait_seconds", block: "wait_seconds", timeout: "wait_seconds", waittime: "wait_seconds" },
    title: (args) => `Output of ${String(args.id ?? "?")}`,
    async run(args, ctx) {
      const job = ctx.shell.job(String(args.id));
      if (!job) return fail(unknownJob(String(args.id), ctx), { errorKind: "unknown_job" });
      let waitS = typeof args.wait_seconds === "number" ? args.wait_seconds : 0;
      const left = secondsLeft(ctx);
      if (left !== null) waitS = Math.max(0, Math.min(waitS, Math.floor(left)));
      const read = await ctx.shell.readJob(job, waitS * 1000, ctx.signal);
      // A job started before the latest change says nothing about it.
      if ((job.seq ?? 0) > ctx.state.lastEditSeq) noteRun(ctx.state, job.command);
      const age = formatDuration(Date.now() - job.startedAt);
      const status = !job.done
        ? `[${job.id} is still running, for ${age} now]`
        : job.timedOut
          ? `[${job.id} was killed at its timeout; started ${age} ago]`
          : `[${job.id} exited${job.exitCode !== null ? ` with code ${job.exitCode}` : ` (killed by ${job.signal})`}; started ${age} ago]`;
      if (job.done) job.endShown = true;
      return ok(`${read.output.trimEnd() || "(no new output)"}\n${status}`);
    },
  };

  const bashKill: Tool = {
    name: "bash_kill",
    description: "Stop a background job started with bash run_in_background, and every process it started.",
    parameters: { type: "object", properties: { id: idParam }, required: ["id"], additionalProperties: false },
    readOnly: false,
    kind: "execute",
    aliases: ["killshell", "killbash", "kill", "stop", "killprocess", "stopprocess", "killjob", "stopjob", "killbackground"],
    argAliases: idAliases,
    title: (args) => `Stop ${String(args.id ?? "?")}`,
    async run(args, ctx) {
      const job = ctx.shell.job(String(args.id));
      if (!job) return fail(unknownJob(String(args.id), ctx), { errorKind: "unknown_job" });
      const wasDone = job.done;
      await ctx.shell.killJob(job);
      job.endShown = true;
      const read = await ctx.shell.readJob(job, 0);
      const tail = read.output.trimEnd();
      return ok(
        `${wasDone ? `${job.id} had already exited (code ${job.exitCode ?? job.signal}).` : `Stopped ${job.id}.`}${tail ? `\nIts last output:\n${tail}` : ""}`,
      );
    },
  };

  /**
   * The done-gate's tool: each requirement with a command that exits 0 only if it holds, run here as bash would run it
   * (masked secrets, blocked commands and the permission asked about first), each in a subshell so a cd or a variable
   * doesn't carry over. A requirement passes by its command's exit code, never by the model's word, and a command that
   * can't fail checks nothing.
   */
  const verify: Tool = {
    name: "verify",
    description: [
      "Check your result against the task's requirements: give each requirement with a shell command that exits 0 only if it holds.",
      "Each command runs in the working directory, as bash runs it, and its requirement passes or fails by the exit code; a failure's output comes back.",
      "A check must test the result (parse an output, compare it, run the program), not show it: true, exit 0 or an echo alone can't fail, so they count as unchecked.",
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        checks: {
          type: "array",
          description: "The requirements and their checks, 1 to 30.",
          items: {
            type: "object",
            properties: {
              requirement: { type: "string", description: "The requirement, in the task's words." },
              command: { type: "string", description: "A shell command that exits 0 only if the requirement holds." },
              timeout: { type: "integer", minimum: 1, maximum: maxTimeoutS, description: `Seconds before it is killed (default ${defaultTimeoutS}).` },
            },
            required: ["requirement", "command"],
            additionalProperties: false,
          },
        },
      },
      required: ["checks"],
      additionalProperties: false,
    },
    readOnly: false,
    kind: "execute",
    aliases: ["verifyrequirements", "checkrequirements", "runchecks"],
    argAliases: { requirements: "checks", tests: "checks" },
    title: (args) =>
      `Verify ${Array.isArray(args.checks) ? args.checks.length : 0} requirement${Array.isArray(args.checks) && args.checks.length === 1 ? "" : "s"}`,
    async run(args, ctx) {
      const checks = (Array.isArray(args.checks) ? args.checks : []) as { requirement?: unknown; command?: unknown; timeout?: unknown }[];
      if (!checks.length) return fail("Give at least one check: a requirement, and a command that exits 0 only if it holds.", { errorKind: "bad_args" });
      if (checks.length > 30)
        return fail(`Give at most 30 checks in a call, not ${checks.length}: the requirements that matter most first.`, { errorKind: "bad_args" });
      const lines: string[] = [];
      let passed = 0;
      const failed: string[] = [];
      const unchecked: string[] = [];
      const notChecked = (n: number, requirement: string, why: string): void => {
        unchecked.push(requirement);
        lines.push(`${n}. UNCHECKED: ${requirement} (${why})`);
      };
      for (const [i, check] of checks.entries()) {
        const n = i + 1;
        const requirement = String(check.requirement ?? "").trim() || `check ${n}`;
        const command = String(check.command ?? "");
        if (ctx.signal.aborted) {
          notChecked(n, requirement, "not run: cancelled");
          continue;
        }
        if (!command.trim()) {
          notChecked(n, requirement, "no command");
          continue;
        }
        if (cantFail(command)) {
          notChecked(n, requirement, "it can't fail: give a command that exits non-zero when the requirement doesn't hold");
          continue;
        }
        const masked = ctx.masksSecrets ? writesMaskedSecret(command) : null;
        const rule = blockedBy(command, ctx.blockRules ?? []);
        if (masked || rule) {
          notChecked(n, requirement, `refused: ${masked ?? blockedNote(rule!)}`);
          continue;
        }
        const history = historyCheck(command, ctx.shell.cwd, ctx);
        if (history) {
          notChecked(n, requirement, history);
          continue;
        }
        const readOnly = readsOnly(command) && (ctx.allowOutside || insideRoot(command, ctx.shell.cwd, ctx.root));
        const danger = destructive(command, ctx.shell.cwd, ctx.root);
        const allowed = await ctx.permissions.ask("command", {
          toolCallId: ctx.callId,
          title: `Check ${preview(command, 200)}`,
          toolKind: "execute",
          rawInput: { requirement, command },
          ...(readOnly ? { readOnly } : {}),
          ...(danger ? { destructive: danger } : {}),
        });
        if (!allowed) {
          notChecked(n, requirement, "refused: the user declined to run it");
          continue;
        }
        if (danger) ctx.onNotice?.("destructive", destroyedNote(danger, command));
        let timeoutS = typeof check.timeout === "number" && check.timeout >= 1 ? Math.min(Math.floor(check.timeout), maxTimeoutS) : defaultTimeoutS;
        const left = secondsLeft(ctx);
        if (left !== null) {
          if (left <= 0) {
            notChecked(n, requirement, "not run: no time left");
            continue;
          }
          timeoutS = Math.max(1, Math.min(timeoutS, Math.floor(left)));
        }
        const result = await ctx.shell.run(`(\n${command}\n)`, { timeoutMs: timeoutS * 1000, signal: ctx.signal });
        noteRun(ctx.state, command);
        if (result.exitCode === 0 && !result.timedOut && !result.cancelled && !result.flooded) {
          passed++;
          lines.push(`${n}. PASS: ${requirement}`);
          continue;
        }
        failed.push(requirement);
        const how = result.timedOut
          ? `timed out after ${timeoutS} s`
          : result.flooded
            ? "too much output"
            : result.cancelled
              ? "cancelled"
              : result.exitCode === null
                ? `killed by ${result.signal ?? "a signal"}`
                : `exit ${result.exitCode}`;
        const output = result.output.trimEnd();
        const tail = output.length > 1500 ? `…${output.slice(-1500)}` : output;
        lines.push(`${n}. FAIL (${how}): ${requirement}${tail ? `\n${tail.replace(/^/gm, "   ")}` : ""}`);
      }
      ctx.state.lastVerify = { seq: ctx.state.seq, passed, failed, unchecked };
      ctx.state.editedSinceVerify.clear();
      const total = checks.length;
      const head = `${total} check${total === 1 ? "" : "s"}: ${passed} passed, ${failed.length} failed${unchecked.length ? `, ${unchecked.length} unchecked` : ""}.`;
      return ok([head, ...lines].join("\n"));
    },
  };

  return [bash, bashOutput, bashKill, verify];
}

/** A command that can't fail, so it checks nothing: true, :, exit or exit 0, or an echo on its own. */
function cantFail(command: string): boolean {
  return /^(?:true|:|exit(?:\s+0)?|echo(?:\s+[^|&;<>`$()]*)?)$/.test(command.trim().replace(/;\s*$/, "").trim());
}
