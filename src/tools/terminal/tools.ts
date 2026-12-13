/**
 * terminal_start, terminal_send, terminal_close: programs that need a real terminal, driven by keystrokes, read as
 * a screen. For what bash can't do: REPLs, editors, full-screen programs, anything that asks on its terminal (a
 * password, a confirmation, ssh), a VM's console.
 */
import { writesMaskedSecret } from "../../util/secrets.ts";
import { formatDuration, preview, truncateMiddle } from "../../util/text.ts";
import { blockedBy, blockedNote, destroyedNote, destructive } from "../approval.ts";
import { historyCheck } from "../bash.ts";
import { fail, ok, type Tool, type ToolContext } from "../types.ts";
import { describeInput, keyBytes, textToBytes } from "./keys.ts";
import type { PtySession, WaitOutcome } from "./pty.ts";

const DEFAULT_ROWS = 40;
const DEFAULT_COLS = 120;
const SETTLE_MS = 500;

/** A terminal's state and screen, for the model. */
export function renderTerminal(session: PtySession, outcome?: { kind: WaitOutcome; pattern?: string; waitedMs: number }): string {
  const cursor = session.screen.cursorPosition;
  const status = session.done ? `exited with code ${session.exitCode}` : "running";
  const parts = [
    `[${session.id} · ${preview(session.command || "interactive shell", 60)} · ${status} · ${session.rows}×${session.cols}, cursor at row ${cursor.row}, col ${cursor.col}${session.screen.alternate ? " · full-screen" : ""}]`,
  ];
  if (outcome?.kind === "timeout" && outcome.pattern !== undefined)
    parts.push(`[${outcome.pattern} did not appear within ${formatDuration(outcome.waitedMs)}]`);
  else if (outcome?.kind === "timeout") parts.push(`[the output was still changing after ${formatDuration(outcome.waitedMs)}]`);
  const scrolled = session.takeScrolled();
  if (scrolled.length) {
    parts.push(
      `[${scrolled.length} line${scrolled.length === 1 ? "" : "s"} scrolled off the top since you last looked:]`,
      truncateMiddle(scrolled.join("\n"), 8000).text,
      "[the screen now:]",
    );
  }
  const screen = session.screen.text();
  parts.push(screen || "(the screen is blank)");
  if (session.done && session.helperErrors.trim() && !screen) parts.push(`[the terminal helper said: ${preview(session.helperErrors, 300)}]`);
  return parts.join("\n");
}

/**
 * How many times wait_for's text is in `text`: written as typed, or as a regular expression. Models write prompts
 * literally ("deploy@box:~$ ", "(yes/no)?"), where a regular expression's $ or ? would never match; and the screen
 * drops a line's trailing spaces, so the literal text is looked for without them.
 */
export function occurrences(text: string, wanted: string): number {
  const literal = wanted.trimEnd();
  let found = 0;
  if (literal) for (let at = text.indexOf(literal); at !== -1 && found < 1000; at = text.indexOf(literal, at + literal.length)) found++;
  let re: RegExp | null = null;
  try {
    re = new RegExp(wanted, "gm");
  } catch {
    re = null;
  }
  if (re) {
    // Only matches of something: a pattern that also matches nothing (x?, a*) would match everywhere.
    let matched = 0;
    for (const m of text.matchAll(re)) if (m[0].length > 0 && ++matched >= 1000) break;
    found = Math.max(found, matched);
  }
  return found;
}

/**
 * When wait_for is met: after keystrokes, by what they produced (in the output since, or once more on the screen
 * than before), so a prompt already on the screen doesn't count; with no keystrokes, by the screen as it is.
 */
export function waitMatcher(wanted: string, screenBefore: string | null): (view: { screen: string; output: string }) => boolean {
  const before = screenBefore === null ? 0 : occurrences(screenBefore, wanted);
  return ({ screen, output }) => occurrences(output, wanted) > 0 || occurrences(screen, wanted) > before;
}

function secondsLeft(ctx: ToolContext): number | null {
  if (!ctx.deadline) return null;
  const left = (ctx.deadline - Date.now()) / 1000;
  return left - Math.min(5, left * 0.1);
}

const idParam = { type: "string" as const, description: "The terminal's id, as terminal_start returned it (term1, term2 …)." };
const idAliases = { terminalid: "id", sessionid: "id", session: "id", term: "id", terminal: "id", name: "id", target: "id", pane: "id" };

function unknownTerminal(id: string, ctx: ToolContext): string {
  const all = ctx.shell.terminals.list();
  return `There is no terminal "${id}". ${all.length ? `Terminals: ${all.map((t) => `${t.id} (${t.done ? "exited" : "running"}: ${preview(t.command || "shell", 40)})`).join("; ")}.` : "Start one with terminal_start."}`;
}

/** tmux send-keys lists (["ls", "Enter"]) as text with <Key> names. */
function keysToText(keys: unknown[]): string {
  return keys.map((k) => (typeof k !== "string" ? String(k) : keyBytes(k, false) !== null ? `<${k}>` : k)).join("");
}

export const terminalStartTool: Tool = {
  name: "terminal_start",
  description: [
    "Start a program in a real interactive terminal (a pseudo-terminal), for what bash can't do: a REPL (python3, node, psql, gdb), an editor or other full-screen program (vim, nano, less, top, a curses UI), anything that asks on its terminal (passwords, confirmations, ssh), a VM's console.",
    "Returns the terminal's id and its screen. Type into it with terminal_send, stop it with terminal_close.",
    "It starts in bash's current directory with bash's exported variables. For ordinary commands use bash: it is faster and returns all of their output.",
  ].join(" "),
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "The program to run, as a shell command (default: an interactive shell)." },
      rows: { type: "integer", minimum: 10, maximum: 100, description: `Screen height (default ${DEFAULT_ROWS}).` },
      cols: { type: "integer", minimum: 40, maximum: 300, description: `Screen width (default ${DEFAULT_COLS}).` },
    },
    required: [],
    additionalProperties: false,
  },
  readOnly: false,
  kind: "execute",
  aliases: [
    "startterminal",
    "openterminal",
    "newterminal",
    "terminalopen",
    "pty",
    "startpty",
    "interactive",
    "startinteractive",
    "tmuxnewsession",
    "newsession",
  ],
  argAliases: { cmd: "command", program: "command", shell: "command", height: "rows", lines: "rows", width: "cols", columns: "cols" },
  title: (args) => `Terminal: ${preview(String(args.command || "interactive shell"), 80)}`,
  async run(args, ctx) {
    if (!ctx.shell.terminals.backend) {
      return fail(
        "No terminal can be opened here: this system has neither util-linux script, BSD script nor python3's pty module. Use bash, with the program's non-interactive options.",
      );
    }
    const command = typeof args.command === "string" ? args.command : "";
    const masked = ctx.masksSecrets ? writesMaskedSecret(command) : null;
    if (masked) return fail(masked);
    const rule = blockedBy(command, ctx.blockRules ?? []);
    if (rule) return fail(blockedNote(rule));
    const history = historyCheck(command, ctx.shell.cwd, ctx);
    if (history) return fail(history, { errorKind: "history" });
    const danger = destructive(command, ctx.shell.cwd, ctx.root);
    const allowed = await ctx.permissions.ask("command", {
      toolCallId: ctx.callId,
      title: `Start a terminal: ${preview(command || "interactive shell", 200)}`,
      toolKind: "execute",
      rawInput: args,
      ...(danger ? { destructive: danger } : {}),
    });
    if (!allowed) return fail("The user declined to start this terminal. Don't start it again; choose another approach or explain what you need.");
    if (danger) ctx.onNotice?.("destructive", destroyedNote(danger, command));
    let session: PtySession;
    try {
      session = await ctx.shell.terminals.start(
        command,
        typeof args.rows === "number" ? args.rows : DEFAULT_ROWS,
        typeof args.cols === "number" ? args.cols : DEFAULT_COLS,
      );
    } catch (error) {
      return fail(`The terminal could not start: ${(error as Error).message}`);
    }
    const started = Date.now();
    const kind = await session.waitFor({ maxMs: 5000, settleMs: SETTLE_MS, untilVisible: true, signal: ctx.signal });
    ctx.state.lastRunSeq = ctx.state.seq;
    ctx.state.editedSinceRun.clear();
    return ok(renderTerminal(session, { kind, waitedMs: Date.now() - started }));
  },
};

export const terminalSendTool: Tool = {
  name: "terminal_send",
  description: [
    "Type into a terminal started with terminal_start, then return its screen once the output settles, or as soon as wait_for appears, or after wait_seconds.",
    "In input, a newline is Enter. Other keys go in angle brackets: <Enter> <Tab> <Esc> <Backspace> <Up> <Down> <Left> <Right> <Home> <End> <PageUp> <PageDown> <Delete> <F1>…<F12> <Space>, <C-c> for Ctrl-C (any <C-letter>), <M-x> for Alt-x.",
    "Send no input to look at the screen again, waiting up to wait_seconds for more output (for a slow program).",
  ].join(" "),
  parameters: {
    type: "object",
    properties: {
      id: idParam,
      input: { type: "string", description: 'The keystrokes, e.g. "print(6*7)\\n", "<C-c>", "<Esc>:wq<Enter>".' },
      wait_for: {
        type: "string",
        description: "Return as soon as this appears on the screen (a prompt, a word): the text as written, or a regular expression.",
      },
      wait_seconds: { type: "number", minimum: 0, maximum: 600, description: "The most to wait for output (default 2, or 30 with wait_for)." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  readOnly: false,
  kind: "execute",
  aliases: [
    "sendkeys",
    "terminalsendkeys",
    "tmuxsendkeys",
    "terminalinput",
    "terminalwrite",
    "terminaltype",
    "typekeys",
    "keystrokes",
    "sendinput",
    "writeterminal",
    "readscreen",
    "terminalread",
    "screen",
    "capturepane",
    "terminalscreen",
  ],
  argAliases: {
    ...idAliases,
    keys: "input",
    keystrokes: "input",
    text: "input",
    data: "input",
    send: "input",
    chars: "input",
    waitfor: "wait_for",
    expect: "wait_for",
    until: "wait_for",
    pattern: "wait_for",
    wait: "wait_seconds",
    waitsecs: "wait_seconds",
    timeout: "wait_seconds",
    duration: "wait_seconds",
    seconds: "wait_seconds",
    maxwait: "wait_seconds",
  },
  normalize(args, repairs) {
    const out = { ...args };
    if (Array.isArray(out.input)) {
      out.input = keysToText(out.input);
      repairs.push("read a list of keys (tmux send-keys style) as input");
    }
    // Terminus's duration is in seconds already; a number in milliseconds is not.
    if (typeof out.wait_seconds === "number" && out.wait_seconds > 600 && out.wait_seconds % 1000 === 0) {
      out.wait_seconds = out.wait_seconds / 1000;
      repairs.push("read wait_seconds as milliseconds");
    }
    return out;
  },
  title: (args) =>
    typeof args.input === "string" && args.input ? `Type into ${String(args.id)}: ${preview(describeInput(args.input), 80)}` : `Read ${String(args.id)}`,
  async run(args, ctx) {
    const session = ctx.shell.terminals.get(String(args.id));
    if (!session) return fail(unknownTerminal(String(args.id), ctx));
    const input = typeof args.input === "string" ? args.input : "";
    if (input) {
      if (session.done) return fail(`${session.id} has exited; it takes no more input.\n${renderTerminal(session)}`);
      const masked = ctx.masksSecrets ? writesMaskedSecret(input) : null;
      if (masked) return fail(`${masked}\n${renderTerminal(session)}`);
      // Each line typed (to Enter) as a command a shell may run: a rule holds there too, and so does the destructive set.
      const typed = textToBytes(input, false)
        .split(/[\r\n]/)
        .map((line) => line.replace(/[\x00-\x1f\x7f]/g, ""));
      for (const line of typed) {
        const rule = blockedBy(line, ctx.blockRules ?? []);
        if (rule) return fail(`${blockedNote(rule)}\n${renderTerminal(session)}`);
      }
      // The history rule too, line by line. A script a line runs by a relative path is looked for from the run's own
      // folder: the terminal's isn't known here.
      for (const line of typed) {
        const history = historyCheck(line, ctx.shell.cwd, ctx);
        if (history) return fail(`${history}\n${renderTerminal(session)}`, { errorKind: "history" });
      }
      // The folder a terminal's shell is in isn't known here: paths are judged from "/", so a relative one is outside.
      const dangers = typed.map((line) => destructive(line, "/", ctx.root)).filter((d) => d !== null);
      const danger = dangers.find((d) => d.beyond) ?? dangers[0];
      const allowed = await ctx.permissions.ask("command", {
        toolCallId: ctx.callId,
        title: `Type into ${session.id}: ${preview(describeInput(input), 200)}`,
        toolKind: "execute",
        rawInput: args,
        ...(danger ? { destructive: danger } : {}),
      });
      if (!allowed) return fail("The user declined this input. Don't send it again; choose another approach or explain what you need.");
      if (danger) ctx.onNotice?.("destructive", destroyedNote(danger, describeInput(input)));
    }
    const pattern = typeof args.wait_for === "string" && args.wait_for ? args.wait_for : undefined;
    const since = session.outputMark();
    const screenBefore = input ? session.screen.text() : null;
    if (input) {
      try {
        session.write(textToBytes(input, session.screen.applicationCursorKeys));
      } catch (error) {
        return fail(`${(error as Error).message}\n${renderTerminal(session)}`);
      }
      ctx.state.lastRunSeq = ctx.state.seq;
      ctx.state.editedSinceRun.clear();
    }
    let waitS = typeof args.wait_seconds === "number" ? args.wait_seconds : pattern ? 30 : 2;
    const left = secondsLeft(ctx);
    if (left !== null) waitS = Math.max(0, Math.min(waitS, left));
    const started = Date.now();
    const kind = await session.waitFor({
      maxMs: waitS * 1000,
      settleMs: SETTLE_MS,
      since,
      ...(pattern ? { match: waitMatcher(pattern, screenBefore) } : {}),
      signal: ctx.signal,
    });
    return ok(renderTerminal(session, { kind, ...(pattern ? { pattern: `/${pattern}/` } : {}), waitedMs: Date.now() - started }));
  },
};

export const terminalCloseTool: Tool = {
  name: "terminal_close",
  description: "Stop a terminal started with terminal_start, and every process in it. Returns its last screen.",
  parameters: { type: "object", properties: { id: idParam }, required: ["id"], additionalProperties: false },
  readOnly: false,
  kind: "execute",
  aliases: ["closeterminal", "killterminal", "terminalkill", "endterminal", "stopterminal", "terminalstop", "tmuxkillsession", "killsession"],
  argAliases: idAliases,
  title: (args) => `Close ${String(args.id ?? "?")}`,
  async run(args, ctx) {
    const session = ctx.shell.terminals.get(String(args.id));
    if (!session) return fail(unknownTerminal(String(args.id), ctx));
    const wasDone = session.done;
    await ctx.shell.terminals.close(session.id);
    const note = session.closeNote ? ` (${session.closeNote})` : "";
    return ok(`${wasDone ? `${session.id} had already exited (code ${session.exitCode}).` : `Closed ${session.id}${note}.`}\n${renderTerminal(session)}`);
  },
};

export const terminalTools: Tool[] = [terminalStartTool, terminalSendTool, terminalCloseTool];
