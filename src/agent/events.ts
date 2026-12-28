/**
 * What a run reports, as events: on stdout as JSON lines (--json), in the transcript (--transcript, with more
 * detail), on stderr for a person, and over ACP. The JSON forms are a contract the benchmark rig reads; fields are
 * added, never renamed or removed.
 */
import { closeSync, fchmodSync, openSync, writeSync } from "node:fs";
import type { PlanItem } from "../tools/types.ts";
import { formatDuration, formatInt, preview } from "../util/text.ts";

/** Everything that went wrong and was recovered from, or not, in a run. */
export interface Counters {
  tool_calls: number;
  tool_errors: number;
  tool_crashes: number;
  /** Tool calls whose arguments were invalid JSON and were repaired. */
  json_repaired: number;
  /** Tool calls whose arguments came as an object instead of a JSON string. */
  args_as_object: number;
  /** Tool calls recovered from the model's text. */
  text_tool_calls: number;
  /** Tool names repaired ("functions.bash", "run_shell_command"). */
  names_repaired: number;
  /** Text-editor calls (view/create/str_replace) translated to read, write, edit. */
  editor_translated: number;
  /** The way the model chose to change files, by call: edit (old and new strings), write (a whole file), apply_patch
   * with the *** Begin Patch format, apply_patch with a unified diff, and apply_patch typed into bash. */
  edits_with_edit: number;
  edits_with_write: number;
  edits_with_patch: number;
  edits_with_diff: number;
  edits_with_patch_in_bash: number;
  /** Files an edit left not parsing (the syntax check after write, edit and apply_patch), one for each time said. */
  syntax_errors_after_edit: number;
  /** Argument names or values repaired. */
  args_repaired: number;
  unknown_tools: number;
  bad_json: number;
  schema_errors: number;
  /** Tool calls cut off by the output limit, not run. */
  truncated_calls: number;
  retries: number;
  rate_limited: number;
  server_errors: number;
  network_errors: number;
  stream_errors: number;
  empty_replies: number;
  garbled_replies: number;
  length_continuations: number;
  max_tokens_reduced: number;
  stop_nudges: number;
  /** Times the done-gate asked the model to check its result with verify before it finished. */
  gate_rounds: number;
  /** Calls to verify, the done-gate's tool. */
  verify_calls: number;
  /** The same call with the same result three or more times in a row. */
  repeated_calls: number;
  compactions: number;
  context_overflows: number;
  /** Times smart routing moved a run to another model: after a failure, or because the work was stuck. */
  route_changes: number;
  /** Reasoning sent back to a Chat Completions endpoint (reasoning_content), in characters, summed over requests. */
  reasoning_chars_replayed: number;
}

export const newCounters = (): Counters => ({
  tool_calls: 0,
  tool_errors: 0,
  tool_crashes: 0,
  json_repaired: 0,
  args_as_object: 0,
  text_tool_calls: 0,
  names_repaired: 0,
  editor_translated: 0,
  edits_with_edit: 0,
  edits_with_write: 0,
  edits_with_patch: 0,
  edits_with_diff: 0,
  edits_with_patch_in_bash: 0,
  syntax_errors_after_edit: 0,
  args_repaired: 0,
  unknown_tools: 0,
  bad_json: 0,
  schema_errors: 0,
  truncated_calls: 0,
  retries: 0,
  rate_limited: 0,
  server_errors: 0,
  network_errors: 0,
  stream_errors: 0,
  empty_replies: 0,
  garbled_replies: 0,
  length_continuations: 0,
  max_tokens_reduced: 0,
  stop_nudges: 0,
  gate_rounds: 0,
  verify_calls: 0,
  repeated_calls: 0,
  compactions: 0,
  context_overflows: 0,
  route_changes: 0,
  reasoning_chars_replayed: 0,
});

/**
 * The last verify of a run: how many requirements passed, and which failed or went unchecked. current: no file changed
 * after it, so it checked the result as the run left it.
 */
export interface CheckSummary {
  passed: number;
  failed: string[];
  unchecked: string[];
  current: boolean;
}

export type RunStatus = "done" | "max_turns" | "timeout" | "cancelled" | "error" | "refusal" | "max_budget";

export interface UsageTotals {
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
}

/** Reasoning settings as events record them (see providers/reasoning.ts). */
export interface ReasoningRecord {
  thinking: "on" | "off" | null;
  effort: string | null;
  budget_tokens: number | null;
}

export type AgentEvent =
  | {
      type: "start";
      version: string;
      provider: string;
      model: string;
      base_url: string;
      /** Smart routing's routes by id, in its order (--model auto): `model` is the first one's. */
      routes?: string[];
      /** The model's family, whose profile the run uses (anthropic, deepseek, gemini or other). */
      family?: string;
      cwd: string;
      max_turns: number;
      timeout_s: number | null;
      /** The spend ceiling in USD (--max-budget-usd), or null. */
      max_budget_usd: number | null;
      context_window: number;
      /** The reasoning settings asked for: null where the endpoint's default applies. */
      reasoning: ReasoningRecord;
      /** The project's instruction files the prompt holds, by path from the working directory (cut short: marked so). */
      instructions: string[];
      /** Instruction files neither read nor named, with why: "AGENTS.md (links outside the repository)". */
      instructions_skipped: string[];
      task: string;
    }
  | { type: "assistant"; turn: number; text: string; reasoning?: string }
  | { type: "tool_call"; turn: number; id: string; name: string; args: unknown; repairs?: string[] }
  | { type: "tool_result"; turn: number; id: string; name: string; is_error: boolean; exit_code?: number; content: string; ms: number }
  | ({ type: "usage"; turn: number; model: string; cost_usd: number | null } & UsageTotals)
  | { type: "retry"; turn: number; attempt: number; wait_ms: number; kind: string; status?: number; reason: string }
  | { type: "notice"; turn: number; kind: string; message: string }
  /**
   * Smart routing (--model auto) put the run on this route: at its start, after the one before failed, or because the
   * work wasn't getting there. `message` says it for a person, and why.
   */
  | {
      type: "route";
      turn: number;
      route: string;
      model: string;
      base_url: string;
      from: string | null;
      cause: "start" | "failure" | "trouble";
      context_window: number;
      message: string;
    }
  | { type: "plan"; turn: number; items: PlanItem[] }
  | {
      type: "final";
      status: RunStatus;
      exit_code: number;
      summary: string;
      error?: string;
      turns: number;
      usage: UsageTotals;
      cost_usd: number | null;
      cost_source: string;
      counters: Counters;
      /** Failed tool calls by tool and kind ("bash:exit", "edit:no_match" …), most first. */
      tool_errors_by: Record<string, number>;
      /** The last verify, or null when the run never called it. */
      checks: CheckSummary | null;
      /** Files the run left not parsing (the syntax check after an edit); null when it wasn't checking. */
      files_not_parsing: string[] | null;
      elapsed_ms: number;
      reasoning: ReasoningRecord;
    }
  // Transcript only: what was sent and what came back, in full.
  | { type: "system"; prompt: string; tools: unknown }
  | { type: "model_request"; turn: number; messages: number; estimated_tokens: number }
  | {
      type: "model_response";
      turn: number;
      finish_reason: string;
      raw_finish_reason: string | null;
      text: string;
      reasoning: string;
      tool_calls: { id: string; name: string; arguments: unknown }[];
    };

const TRANSCRIPT_ONLY = new Set(["system", "model_request", "model_response"]);

export interface EventSink {
  emit(event: AgentEvent): void;
}

export class FanOut implements EventSink {
  private readonly sinks: EventSink[];

  constructor(sinks: EventSink[]) {
    this.sinks = sinks;
  }

  emit(event: AgentEvent): void {
    for (const sink of this.sinks) {
      try {
        sink.emit(event);
      } catch {
        // one broken sink (a closed pipe) must not stop the run
      }
    }
  }
}

/** JSON lines on a stream (stdout): the public events. */
export class JsonLines implements EventSink {
  private readonly write: (line: string) => void;

  constructor(write: (line: string) => void) {
    this.write = write;
  }

  emit(event: AgentEvent): void {
    if (TRANSCRIPT_ONLY.has(event.type)) return;
    this.write(`${JSON.stringify(event)}\n`);
  }
}

/**
 * The transcript: every event, in order, numbered, with the milliseconds since the run began (`t_ms`, the only field
 * that differs between two runs given the same model replies and tool output). Written synchronously so that a
 * crash or a kill leaves everything up to that point.
 */
export class Transcript implements EventSink {
  private readonly fd: number;
  private seq = 0;
  private readonly started = Date.now();
  private closed = false;

  constructor(path: string) {
    // Readable by its owner only: it holds command output and file contents. A file that was there keeps no
    // wider mode than this.
    this.fd = openSync(path, "w", 0o600);
    fchmodSync(this.fd, 0o600);
  }

  emit(event: AgentEvent): void {
    writeSync(this.fd, `${JSON.stringify({ seq: ++this.seq, t_ms: Date.now() - this.started, ...event })}\n`);
  }

  /** Once: a second close could close another file that has since taken the same descriptor. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      closeSync(this.fd);
    } catch {
      // closed already
    }
  }
}

/** Progress for a person, on stderr. */
/** The reasoning settings in a few words, for the start line: nothing when none was set. */
function reasoningWords(r: ReasoningRecord): string {
  const words = [
    r.thinking ? `thinking ${r.thinking}` : "",
    r.budget_tokens !== null ? `budget ${formatInt(r.budget_tokens)}` : "",
    r.effort ? `effort ${r.effort}` : "",
  ].filter(Boolean);
  return words.length ? ` · ${words.join(", ")}` : "";
}

export class Pretty implements EventSink {
  private readonly write: (text: string) => void;

  constructor(write: (text: string) => void) {
    this.write = write;
  }

  emit(event: AgentEvent): void {
    switch (event.type) {
      case "start":
        this.write(
          `invincible-agent ${event.version} · ${event.model} (${event.provider}, ${event.base_url})${reasoningWords(event.reasoning)} · ${event.cwd}\n`,
        );
        break;
      case "assistant":
        if (event.text.trim()) this.write(`\n${event.text.trim()}\n\n`);
        break;
      case "tool_call":
        this.write(
          `▸ ${event.name} ${preview(
            typeof event.args === "object" && event.args
              ? Object.values(event.args as Record<string, unknown>)
                  .map(String)
                  .join(" ")
              : String(event.args),
            100,
          )}\n`,
        );
        break;
      case "tool_result": {
        const first = preview(event.content.split("\n").find((l) => l.trim()) ?? "", 100);
        this.write(`  ${event.is_error ? "✗" : "✓"} ${event.exit_code !== undefined ? `exit ${event.exit_code} ` : ""}${event.is_error ? first : ""}\n`);
        break;
      }
      case "retry":
        this.write(`  … retry ${event.attempt} in ${formatDuration(event.wait_ms)}: ${preview(event.reason, 120)}\n`);
        break;
      case "notice":
      case "route":
        this.write(`  ! ${event.message}\n`);
        break;
      case "final":
        this.write(
          `■ ${event.status} after ${event.turns} turns, ${formatDuration(event.elapsed_ms)}; ${formatInt(event.usage.input_tokens + event.usage.cache_read_tokens + event.usage.cache_write_tokens)} tokens in (${formatInt(event.usage.cache_read_tokens)} cached), ${formatInt(event.usage.output_tokens)} out${event.cost_usd !== null ? `, $${event.cost_usd.toFixed(4)}` : ""}${event.error ? `\n  ${event.error}` : ""}\n`,
        );
        break;
      default:
        break;
    }
  }
}
