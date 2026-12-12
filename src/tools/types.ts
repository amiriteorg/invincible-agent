import type { JsonSchema } from "../util/schema.ts";
import type { ShellSession } from "./shell.ts";
import type { ImageBlock } from "../providers/types.ts";

/** How ACP shows a tool call. */
export type ToolKind = "read" | "edit" | "search" | "execute" | "think" | "other";

export type PlanStatus = "pending" | "in_progress" | "completed";

export interface PlanItem {
  text: string;
  status: PlanStatus;
}

/** What the loop knows of the work so far, kept by the tools: the plan, and what changed and what ran since. */
export interface WorkState {
  plan: PlanItem[];
  /** A counter bumped by each tool call: when the last file change and the last run of something happened. */
  seq: number;
  lastEditSeq: number;
  lastRunSeq: number;
  /** Files changed with the file tools since the last run (relative to the working directory where possible). */
  editedSinceRun: Set<string>;
  /** Files changed with the file tools in the whole run. */
  edited: Set<string>;
  /** The last verify call's outcome, or null before one. */
  lastVerify: VerifyRecord | null;
  /** Files changed with the file tools since the last verify. */
  editedSinceVerify: Set<string>;
  /** Files a call's result said don't parse, until one says they parse again (the syntax check after an edit). */
  syntaxBroken: Set<string>;
  /**
   * Whether the run's task asks for the repository's history to change (approval.ts, asksForHistory). In a run with no
   * one to ask, a command that rewrites or prunes the history is then refused once and runs when it comes again;
   * otherwise it is refused every time, however it comes.
   */
  historyAsked: boolean;
  /** Commands that rewrite or prune git history, refused once already in a run whose task asks for it: they run next time. */
  historyRefused: Set<string>;
}

/** What a verify call found: its requirements passed, failed, or not checked (a check that can't fail, or refused). */
export interface VerifyRecord {
  /** The tool-call counter when it ran: later than the last edit, it checked the work as it is. */
  seq: number;
  passed: number;
  failed: string[];
  unchecked: string[];
}

export function newWorkState(): WorkState {
  return {
    plan: [],
    seq: 0,
    lastEditSeq: 0,
    lastRunSeq: 0,
    editedSinceRun: new Set(),
    edited: new Set(),
    lastVerify: null,
    editedSinceVerify: new Set(),
    syntaxBroken: new Set(),
    historyAsked: false,
    historyRefused: new Set(),
  };
}

/** Reads and writes text files: the local disk, or the ACP client's buffers when it offers them. */
export interface FileAccess {
  readonly viaClient: boolean;
  readText(abs: string): Promise<string>;
  writeText(abs: string, content: string): Promise<void>;
}

/** `secret`: a command that would commit or push what looks like a credential (asked about each time, or refused). */
export type Permission = "edit" | "command" | "outside" | "secret";

/** Asks whether an action may go ahead (ACP's session/request_permission); headless runs allow everything. */
export interface PermissionGate {
  /**
   * `title` names the action for a person; `detail` is the call's input. Resolves true to go ahead. `extra` is
   * what the client may show (a diff). `readOnly`: a command that can only read, inside the working directory
   * (accept-edits mode runs it without asking). `destructive`: what a command destroys ("rm -r", "git push --force"),
   * and whether it reaches past the session's own folder (a remote, a path outside it, a disk, the machine): ACP asks
   * before one in every mode but auto, and in auto before one that reaches past the folder.
   */
  ask(
    kind: Permission,
    request: {
      toolCallId: string;
      title: string;
      toolKind: ToolKind;
      rawInput: unknown;
      diff?: { path: string; oldText: string | null; newText: string };
      readOnly?: boolean;
      destructive?: { what: string; beyond: boolean; history?: true };
    },
  ): Promise<boolean>;
}

export interface ToolContext {
  /** The working directory, absolute and real (symlinks resolved). */
  root: string;
  allowOutside: boolean;
  shell: ShellSession;
  files: FileAccess;
  permissions: PermissionGate;
  /**
   * False in a run with no one to ask (headless): a command that rewrites or prunes git history is then refused, every
   * time unless the task asks for it (WorkState.historyAsked), once first if it does.
   */
  interactive?: boolean;
  state: WorkState;
  signal: AbortSignal;
  /** The call being run, for permission requests. */
  callId: string;
  /** When the run must end (epoch ms), if it has a time limit: a command's timeout never runs past it. */
  deadline?: number;
  /** The model takes images: the read tool shows it an image file. */
  images?: boolean;
  /** Commands refused whatever the mode (INVINCIBLE_AGENT_BLOCK): each rule the words a command starts with. */
  blockRules?: readonly (readonly string[])[];
  /** Secrets are masked in what tools return: the model may hold "[secret masked: …]" in place of a value. */
  masksSecrets?: boolean;
  /** Names the credentials in a text, by kind, never by value: for the check before a commit or a push. */
  findSecrets?: (text: string) => string[];
  /** false: files the edit tools change aren't parsed after (INVINCIBLE_AGENT_SYNTAX_CHECK=off). */
  syntaxCheck?: boolean;
  /** A line for the run's record (a `notice` event; a thought in ACP): a destructive command run, say. */
  onNotice?(kind: string, message: string): void;
  /** The plan changed (ACP shows it). */
  onPlan?(items: PlanItem[]): void;
}

export interface ToolResult {
  /** What the model is told. */
  content: string;
  /** Images the model is shown after the content (the read tool's, for a model that takes images). */
  images?: ImageBlock[];
  isError: boolean;
  /** For ACP and the transcript. */
  exitCode?: number;
  diff?: { path: string; oldText: string | null; newText: string };
  /** One diff for each file a call changed, when it changed several (apply_patch). */
  diffs?: { path: string; oldText: string | null; newText: string }[];
  locations?: { path: string; line?: number }[];
  /** A failed call, by kind (exit, timeout, no_match …), for the run's count of tool errors by tool and kind. */
  errorKind?: string;
  /** Files the call changed and left not parsing (the syntax check after an edit), for the run's count. */
  syntaxErrors?: number;
}

export interface Tool {
  name: string;
  description: string;
  parameters: JsonSchema;
  /** Safe to run beside other read-only calls of the same turn. */
  readOnly: boolean;
  kind: ToolKind;
  /** Other names a model may call it by. */
  aliases?: readonly string[];
  /** Other names a model may give a parameter (lower case, without `_` or `-`), mapped to the real one. */
  argAliases?: Readonly<Record<string, string>>;
  /** Tool-specific clean-up of the arguments before they are validated (repairs are said in `repairs`). */
  normalize?(args: Record<string, unknown>, repairs: string[]): Record<string, unknown>;
  /** A short title for a person ("Read src/a.ts", "Run npm test"). */
  title(args: Record<string, unknown>): string;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export const ok = (content: string, extra: Partial<ToolResult> = {}): ToolResult => ({ content, isError: false, ...extra });
export const fail = (content: string, extra: Partial<ToolResult> = {}): ToolResult => ({ content, isError: true, ...extra });
