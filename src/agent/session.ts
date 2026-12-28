/**
 * The loop. One session is one conversation (a headless run, or an ACP session with many prompts); each `run` takes
 * a request and works until the model finishes, the turns or time run out, or it is cancelled.
 *
 * What keeps a run going on open models:
 * - tool calls written as text are recovered; malformed calls are repaired or answered with a precise error;
 * - an empty or garbled reply is retried once, then nudged once; a reply cut off by the output limit is continued;
 * - a model that stops with plan steps open, or with changes it never ran anything to check, is asked once to finish
 *   or to say why it can't (again only after it has done more work);
 * - every tool result carries the remaining budget (turns, time);
 * - read-only calls of a turn run in parallel, everything else in order;
 * - the history is compacted before it outgrows the window, when the provider says it has, or when the user asks.
 */
import {
  addUsage,
  emptyUsage,
  promptTokens,
  ProviderError,
  type ChatMessage,
  type ModelResponse,
  type Provider,
  type Usage,
  type ImageBlock,
} from "../providers/types.ts";
import { costOf, type Price } from "../providers/models.ts";
import { asksForHistory, readsOnly } from "../tools/approval.ts";
import { openItems } from "../tools/plan.ts";
import type { PreparedCall, ToolRegistry, ToolSpec } from "../tools/registry.ts";
import type { ShellSession } from "../tools/shell.ts";
import { fail, newWorkState, type FileAccess, type PermissionGate, type PlanItem, type ToolContext, type ToolResult, type WorkState } from "../tools/types.ts";
import { extractTextToolCalls } from "../util/textcalls.ts";
import { formatDuration, formatInt, formatUsd, plural, preview, truncateMiddle } from "../util/text.ts";
import { missingPaths } from "./task-paths.ts";
import {
  COMPACTED,
  dropOldImages,
  historyChars,
  isGarbled,
  keepFrom,
  pruneToolResults,
  renderTranscript,
  REQUEST_KEPT_CHARS,
  TokenEstimator,
  UNSEEN_IMAGE,
} from "./context.ts";
import { newCounters, type CheckSummary, type Counters, type EventSink, type RunStatus, type UsageTotals } from "./events.ts";
import { isUnifiedDiff, patchInCommand } from "../tools/patch-apply.ts";
import { replayedReasoningChars } from "../providers/openai.ts";
import { endpointOf, handOver } from "../providers/handover.ts";
import { gateFailed, gateRequest, gateStale, GATE_NO_VERIFY, SUMMARY_SYSTEM, summaryAsk, summaryRequest, systemPrompt } from "./prompt.ts";
import type { ProjectInstructions } from "./instructions.ts";
import { TroubleWatch, type Need, type Route, type Router } from "./router.ts";

export interface SessionOptions {
  provider: Provider;
  tools: ToolRegistry;
  shell: ShellSession;
  /** The working directory, absolute and real. */
  root: string;
  allowOutside: boolean;
  files: FileAccess;
  permissions: PermissionGate;
  maxTurns: number;
  contextWindow: number;
  /** Tokens of the window kept free for the reply. */
  reserveTokens: number;
  /** The longest reply a request may get (max_tokens), for its worst-case cost under a spend ceiling; reserveTokens if not given. */
  maxOutputTokens?: number;
  price: Price | null;
  priceSource: "table" | "env" | "none";
  interactive: boolean;
  defaultTimeoutS: number;
  /** The run's time limit in seconds, which the prompt gives (a headless run's --timeout). */
  timeLimitS?: number;
  sink: EventSink;
  stream?: { onText?(delta: string): void; onReasoning?(delta: string): void };
  /** How many times a run may be asked not to stop yet (default 2). */
  maxNudges?: number;
  /** Before a run that used tools finishes, ask once for a check of the result as the task's checker would make it. */
  finalCheck?: boolean;
  /** false: files the edit tools change aren't parsed after (INVINCIBLE_AGENT_SYNTAX_CHECK=off). */
  syntaxCheck?: boolean;
  /** The model takes images: the read tool shows it image files. */
  images?: boolean;
  /** The date the prompt gives (for reproducible tests). */
  date?: string;
  /** MCP servers' notes on their tools, for the system prompt. */
  serverInstructions?: Record<string, string>;
  /** The project's instruction files (AGENTS.md, CLAUDE.md), for the system prompt. */
  instructions?: ProjectInstructions;
  /**
   * A point to keep the session at, mid-run (ACP saves it, so a killed agent loses little): as a turn's tool calls
   * start, and after each one ends. snapshot() then closes the turn, the calls not done marked interrupted.
   */
  onCheckpoint?: () => void;
  /** Commands refused whatever the mode (INVINCIBLE_AGENT_BLOCK). */
  blockRules?: readonly (readonly string[])[];
  /** Masks credentials in what a tool returns, before the model or a record sees it (util/secrets.ts). */
  maskSecrets?: (text: string) => string;
  /** Names the credentials in a text, by kind: for the check before a commit or a push (tools/git-secrets.ts). */
  findSecrets?: (text: string) => string[];
  /** Smart routing (--model auto): it says which model each run is on, and when to change it. */
  router?: Router<ModelSettings>;
}

/** What a session takes from the model it runs on. */
export type ModelSettings = Pick<SessionOptions, "provider" | "contextWindow" | "reserveTokens" | "maxOutputTokens" | "price" | "priceSource" | "images">;

export interface RunOptions {
  signal?: AbortSignal;
  /** The run's time limit. */
  timeoutMs?: number;
  /** When the time limit started counting, if before the run (while its MCP servers started, say). */
  startedAt?: number;
  /** Images the person attached to the request (ACP), for a model that takes images. */
  images?: ImageBlock[];
  /**
   * The run's spend ceiling in USD (a headless run's --max-budget-usd): once its cost has reached this, it stops
   * before the next model request. A request whose cost isn't known stops it too, since the ceiling can't be held.
   */
  maxBudgetUsd?: number;
  /** The run plans or reviews: smart routing starts it on the strongest model. */
  hard?: boolean;
}

/** What a later session needs to carry on from this one (ACP session/load). */
export interface SessionSnapshot {
  messages: ChatMessage[];
  /** Every request the session was given, in order. */
  requests: string[];
  plan: PlanItem[];
  /** The endpoint it was last on (endpointOf); absent in older ones. */
  endpoint?: string;
}

export interface RunResult {
  status: RunStatus;
  /** The model's last words: its summary when it finished. */
  summary: string;
  error?: string;
  turns: number;
  usage: Usage;
  /** null when the price, or a call's usage, isn't known. */
  costUsd: number | null;
  costSource: string;
  counters: Counters;
  /** Failed tool calls by tool and kind ("bash:exit", "edit:no_match" …), most first. */
  toolErrorsBy: Record<string, number>;
  /** The last verify (the done-gate's tool), or null when the run never called it. */
  checks: CheckSummary | null;
  /** Files the run left not parsing (said so by an edit's result, and not parsing since); null when not checked. */
  filesNotParsing: string[] | null;
  elapsedMs: number;
}

interface Outcome {
  id: string;
  name: string;
  content: string;
  isError: boolean;
  /** Not run: the user declined it, or a rule refused it. */
  refused?: boolean;
  images?: ImageBlock[];
}

/** What a call that wasn't allowed to run fails with. */
const REFUSED = new Set(["declined", "blocked", "history", "secret", "masked_secret", "no_time"]);

/** Images kept in the history, and their base64 in all: older ones are dropped, with a note to read the file again. */
const IMAGES_KEPT = 4;
/** Images held before the older ones go, down to IMAGES_KEPT at once: one edit of the history per five images, not per image. */
const IMAGES_HELD = 8;
const IMAGE_BYTES_KEPT = 12 * 1024 * 1024;

export const usageTotals = (u: Usage): UsageTotals => ({
  input_tokens: u.inputTokens,
  cache_read_tokens: u.cacheReadTokens,
  cache_write_tokens: u.cacheWriteTokens,
  output_tokens: u.outputTokens,
  reasoning_tokens: u.reasoningTokens,
});

/** A tool result the model gets whole; a longer one, its head and tail, the whole of it in a file it can read. */
const RESULT_CAP = 40_000;

/** How many times the done-gate asks a run to check its result before it lets the run end anyway. */
const GATE_ROUNDS = 3;
/** At most this many of the files changed so far are named after a compaction; the rest are counted. */
const CHANGED_NAMED = 30;

/** A call's result in a snapshot taken before it ended: if the agent stops then, that is what the model will read. */
const interrupted = (call: { id: string; name: string }): ChatMessage => ({
  role: "tool",
  toolCallId: call.id,
  name: call.name,
  content: "[Interrupted: the agent stopped before this call finished. Its effect is unknown: check before running it again.]",
  isError: true,
});

export class AgentSession {
  readonly messages: ChatMessage[] = [];
  readonly state: WorkState = newWorkState();
  readonly system: string;
  private readonly specs: ToolSpec[];
  private readonly options: SessionOptions;
  private readonly estimator = new TokenEstimator();
  private readonly fixedChars: number;
  private counters: Counters = newCounters();
  private usage: Usage = emptyUsage();
  private cost = 0;
  private costUnknown = false;
  private costFromProvider = false;
  private uncounted = 0;
  /** The run's spend ceiling in USD (RunOptions.maxBudgetUsd), if it has one. */
  private ceiling: number | undefined;
  private turn = 0;
  private running = false;
  /** Every request the session was given, in order. */
  private readonly requests: string[] = [];

  constructor(options: SessionOptions) {
    this.options = options;
    this.system = systemPrompt({
      cwd: options.root,
      platform: `${process.platform} (${process.arch})`,
      shell: options.shell.shellName,
      date: options.date ?? new Date().toISOString().slice(0, 10),
      interactive: options.interactive,
      defaultTimeoutS: options.defaultTimeoutS,
      ...(options.timeLimitS ? { timeLimitS: options.timeLimitS } : {}),
      ...(options.serverInstructions ? { serverInstructions: options.serverInstructions } : {}),
      ...(options.instructions ? { instructions: options.instructions } : {}),
    });
    this.specs = options.tools.specs();
    this.fixedChars = this.system.length + JSON.stringify(this.specs).length;
  }

  get busy(): boolean {
    return this.running;
  }

  /** The model requests, over the session's life, whose usage the provider didn't give. */
  get uncountedRequests(): number {
    return this.uncounted;
  }

  snapshot(): SessionSnapshot {
    // In the middle of a turn: its calls follow, those done with their results, the rest marked interrupted, so the
    // history is one the next request takes.
    const turn = this.inFlight ? this.inFlight.calls.map((call) => this.inFlight!.done.get(call.id) ?? interrupted(call)) : [];
    return structuredClone({
      messages: [...this.messages, ...turn],
      requests: this.requests,
      plan: this.state.plan,
      endpoint: endpointOf(this.options.provider),
    });
  }

  /** The tool calls of the turn being run, and the results of those done: for a snapshot taken meanwhile. */
  private inFlight: { calls: { id: string; name: string }[]; done: Map<string, ChatMessage> } | null = null;

  /**
   * Carries on from a snapshot, before the session's first run. Its thinking blocks are treated as after an edited
   * history (dropped where the endpoint binds them: the model reading them now may not be the one that wrote them).
   */
  restore(snapshot: SessionSnapshot): void {
    if (this.running || this.messages.length || this.requests.length) throw new Error("A session takes a snapshot only before its first run.");
    const copy = structuredClone(snapshot);
    this.messages.push(...copy.messages);
    this.requests.push(...copy.requests);
    this.state.plan = copy.plan;
    if (copy.endpoint !== undefined && copy.endpoint !== endpointOf(this.options.provider)) handOver(this.messages, this.options.provider);
    this.historyEdited();
  }

  /**
   * Another model for the runs after this one (an ACP client switching the session's model): its provider, window and
   * price. The history's thinking blocks are treated as after an edited history, as on a restore: dropped where the new
   * endpoint binds them, since the model reading them now isn't the one that wrote them. With a `router`, smart routing
   * takes over from there.
   */
  switchModel(next: ModelSettings, router?: Router<ModelSettings>): void {
    if (this.running) throw new Error("A session changes its model only between runs.");
    this.useModel(next);
    this.route = null;
    if (router) this.options.router = router;
    else delete this.options.router;
  }

  /** Puts the conversation on another model, at another endpoint maybe, as it can be read there. */
  private useModel(next: ModelSettings): void {
    const moved = endpointOf(this.options.provider) !== endpointOf(next.provider);
    Object.assign(this.options, next);
    if (moved) handOver(this.messages, next.provider);
    if (!next.images) dropOldImages(this.messages, 0, Infinity, 0, UNSEEN_IMAGE);
    this.historyEdited();
  }

  /** Smart routing's route in use, by id; null before its first run. */
  private route: string | null = null;
  private readonly trouble = new TroubleWatch();
  /** Why the run is stuck, once a call's result says so (smart routing only). */
  private stuck: string | null = null;
  /** Requests that failed for good since one was answered: at most one for each route. */
  private failedInARow = 0;

  private need(): Need<ModelSettings> {
    return {
      images: this.messages.some((m) => m.role !== "assistant" && Boolean(m.images?.length)),
      fits: ({ settings }) => {
        if (this.ceiling === undefined) return true;
        const worst = this.worstCost(this.estimatedTokens(), settings);
        return worst !== null && this.cost + worst <= this.ceiling;
      },
    };
  }

  private take(next: Route<ModelSettings>, cause: "start" | "failure" | "trouble", message: string): void {
    if (this.route === next.id) return;
    this.useModel(next.settings);
    if (cause !== "start") this.counters.route_changes++;
    this.options.sink.emit({
      type: "route",
      turn: this.turn,
      route: next.id,
      model: next.model,
      base_url: next.endpoint,
      from: this.route,
      cause,
      context_window: next.settings.contextWindow,
      message: `Smart routing: ${message}`,
    });
    this.route = next.id;
  }

  /** After a request failed for good: true when another route takes it over. */
  private moveOn(error: unknown): boolean {
    const router = this.options.router;
    if (!router || ++this.failedInARow >= router.size) return false;
    const next = router.afterFailure(error, this.need());
    if (!next) return false;
    this.take(next.route, "failure", `${next.why}. Going on with ${next.route.label}.`);
    return true;
  }

  /** The work is stuck: true when a stronger route takes it over. */
  private moveUp(why: string): boolean {
    this.stuck = null;
    this.trouble.reset();
    this.lastSignature = "";
    const next = this.options.router?.stepUp(this.need());
    if (!next) return false;
    this.take(next, "trouble", `${why}. Moving up to ${next.label}.`);
    return true;
  }

  /** What a call's result says of how the work goes. A call the user declined, or a rule refused, says nothing of it. */
  private watch(p: PreparedCall, result: ToolResult): void {
    if (!p.ok) return;
    const name = p.tool.name;
    if (name === "verify") {
      const v = this.state.lastVerify;
      if (!result.isError && v) this.stuck ??= this.trouble.check("verify", v.failed.length > 0, true);
    } else if (name === "bash" && result.exitCode !== undefined) {
      const command = String(p.args.command ?? "");
      this.stuck ??= this.trouble.check(command, result.exitCode !== 0);
      if (result.exitCode === 0 && !readsOnly(command)) this.trouble.changed();
    } else if (!result.isError && this.state.lastEditSeq === this.state.seq) this.trouble.changed();
    if (this.repeats >= 3) this.stuck ??= `the same call gave the same result ${this.repeats} times`;
  }

  /** The tokens the next request would be, estimated. */
  estimatedTokens(): number {
    return this.estimator.tokens(this.fixedChars + historyChars(this.messages));
  }

  private notice(kind: string, message: string): void {
    this.options.sink.emit({ type: "notice", turn: this.turn, kind, message });
  }

  async run(request: string, options: RunOptions = {}): Promise<RunResult> {
    if (this.running) throw new Error("A run is already in progress in this session.");
    this.running = true;
    // The run's own signal: the caller's cancel, or the time limit, which stops a model call or a command in flight.
    const controller = new AbortController();
    const external = options.signal;
    const onCancel = (): void => controller.abort();
    external?.addEventListener("abort", onCancel, { once: true });
    if (external?.aborted) controller.abort();
    const timer = options.timeoutMs
      ? setTimeout(
          () => {
            this.timedOut = true;
            controller.abort();
          },
          Math.max(0, options.timeoutMs - (Date.now() - (options.startedAt ?? Date.now()))),
        )
      : undefined;
    this.timedOut = false;
    try {
      return await this.loop(request, options, controller.signal);
    } finally {
      clearTimeout(timer);
      external?.removeEventListener("abort", onCancel);
      this.running = false;
    }
  }

  private timedOut = false;
  /** Failed tool calls this run, by tool and kind. */
  private errorKinds: Record<string, number> = {};

  private async loop(request: string, options: RunOptions, signal: AbortSignal): Promise<RunResult> {
    const started = options.startedAt ?? Date.now();
    const deadline = options.timeoutMs ? started + options.timeoutMs : undefined;
    const { maxTurns } = this.options;
    const maxNudges = this.options.maxNudges ?? 2;
    // Whether this task asks for the repository's history to change: the headless history guard reads it (bash.ts).
    this.state.historyAsked = asksForHistory(request);
    this.counters = newCounters();
    this.errorKinds = {};
    this.usage = emptyUsage();
    this.cost = 0;
    this.costUnknown = false;
    this.costFromProvider = false;
    this.ceiling = options.maxBudgetUsd;
    this.turn = 0;
    this.halfNoted = false;
    this.messages.push({ role: "user", content: request, ...(options.images?.length ? { images: options.images } : {}) });
    if (options.images?.length && dropOldImages(this.messages, IMAGES_KEPT, IMAGE_BYTES_KEPT, IMAGES_HELD) > 0) this.historyEdited();
    this.requests.push(request);
    this.stuck = null;
    this.trouble.reset();
    this.failedInARow = 0;
    if (this.options.router) {
      const route = this.options.router.start(this.need(), options.hard);
      this.take(route, "start", options.hard ? `${route.label} plans and reviews.` : `on ${route.label}.`);
    }

    let emptyStreak = 0;
    let lengthStreak = 0;
    let overflows = 0;
    let nudges = 0;
    let workedSinceNudge = true;
    // The done-gate: the tool-call counter when it first asked (-1: not yet), and how many times it has asked.
    let gateSeq = -1;
    let gateRounds = 0;
    let lastText = "";

    const finish = (asked: RunStatus, given: { error?: string } = {}): RunResult => {
      // Stopped by the time limit, not by the caller.
      const status = asked === "cancelled" && this.timedOut ? "timeout" : asked;
      const extra = status === "timeout" && !given.error ? { error: `The time limit (${formatDuration(options.timeoutMs ?? 0)}) was reached.` } : given;
      this.options.router?.ended(status === "done");
      return this.result(status, extra, lastText, started);
    };

    for (;;) {
      if (signal.aborted) return finish("cancelled");
      if (deadline !== undefined && Date.now() >= deadline)
        return finish("timeout", { error: `The time limit (${formatDuration(options.timeoutMs!)}) was reached.` });
      if (this.turn >= maxTurns) return finish("max_turns", { error: `The turn limit (${maxTurns}) was reached.` });
      this.turn++;
      // Under a spend ceiling, no request starts whose worst case could cross it: a compaction's summary, then the
      // turn's own.
      const stop = (await this.maybeCompact(signal, false)) ?? this.budgetStop(this.estimatedTokens());
      if (stop) {
        this.turn--;
        return finish(stop.status, { error: stop.error });
      }

      let response: ModelResponse;
      try {
        response = await this.callModel(signal, deadline);
      } catch (error) {
        if (signal.aborted || (error instanceof ProviderError && error.kind === "cancelled")) return finish("cancelled");
        if (error instanceof ProviderError && error.kind === "context_overflow" && overflows < 3) {
          overflows++;
          this.counters.context_overflows++;
          this.notice("context_overflow", `The provider says the conversation is too long for the model: compacting. (${preview(error.message, 200)})`);
          const stop = await this.maybeCompact(signal, true);
          this.turn--;
          if (stop) return finish(stop.status, { error: stop.error });
          continue;
        }
        if (deadline !== undefined && Date.now() >= deadline)
          return finish("timeout", { error: `The time limit was reached during a model call: ${(error as Error).message}` });
        if (this.moveOn(error)) {
          this.turn--;
          continue;
        }
        return finish("error", { error: (error as Error).message });
      }
      this.failedInARow = 0;
      this.recordUsage(response.usage);

      if (response.finishReason === "context_overflow" && !response.toolCalls.length) {
        // The model ran out of window mid-reply: compact and ask again, a few times at most.
        if (++overflows > 3) return finish("error", { error: "The model's context window stayed full after compacting three times." });
        this.counters.context_overflows++;
        this.notice("context_overflow", "The model's context window is full: compacting.");
        const stop = await this.maybeCompact(signal, true);
        if (stop) return finish(stop.status, { error: stop.error });
        continue;
      }
      overflows = 0;

      let text = response.text;
      let rawCalls: { id: string; name: string; arguments: string | Record<string, unknown>; extra?: Record<string, unknown> }[] = response.toolCalls;
      if (!rawCalls.length && text.trim()) {
        const found = extractTextToolCalls(text, this.options.tools.isTool);
        if (found.calls.length) {
          // (As JSON text, like any call: the registry reads and repairs it.)
          rawCalls = found.calls.map((c, i) => ({
            id: `call_text_${this.turn}_${i + 1}`,
            name: c.name,
            arguments: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments),
          }));
          text = found.text;
          this.counters.text_tool_calls += found.calls.length;
          this.notice("text_tool_calls", `Read ${plural(found.calls.length, "tool call")} the model wrote as text (${found.formats.join(", ")}).`);
        }
      }

      // An empty or garbled reply: retried once as it was, then nudged once, then the run fails.
      if (!rawCalls.length && (!text.trim() || isGarbled(text))) {
        if (response.finishReason === "length" && lengthStreak < 3) {
          lengthStreak++;
          this.counters.length_continuations++;
          this.notice("length", "The reply reached the output limit before saying anything: asking the model to act.");
          this.messages.push({
            role: "user",
            content:
              "Your reply reached the output token limit before you wrote anything (it all went to reasoning). Reason less, and act now: make your next tool call, or give your final answer.",
          });
          continue;
        }
        const garbled = text.trim() !== "";
        if (garbled) this.counters.garbled_replies++;
        else this.counters.empty_replies++;
        emptyStreak++;
        if (emptyStreak === 1) {
          this.notice(garbled ? "garbled_reply" : "empty_reply", `The model's reply was ${garbled ? "garbled" : "empty"}: asking again.`);
          continue;
        }
        if (emptyStreak === 2 && this.moveUp(`the model's replies were ${garbled ? "garbled" : "empty"}`)) {
          emptyStreak = 0;
          continue;
        }
        if (emptyStreak === 2) {
          this.notice(garbled ? "garbled_reply" : "empty_reply", `The model's reply was ${garbled ? "garbled" : "empty"} again: nudging it.`);
          this.messages.push({
            role: "user",
            content: `Your last reply was ${garbled ? "unreadable" : "empty"}. Continue with the task: make your next tool call, or, if the task is complete and verified, reply with your final summary.`,
          });
          continue;
        }
        return finish("error", { error: `The model returned ${garbled ? "garbled" : "empty"} replies three times in a row.` });
      }
      emptyStreak = 0;

      const cutOff = response.finishReason === "length";
      const prepared = rawCalls.map((call) => this.options.tools.prepare({ ...call, id: this.uniqueId(call.id) }, { cutOff }));
      const assistant: ChatMessage = {
        role: "assistant",
        content: text,
        ...(prepared.length
          ? {
              toolCalls: prepared.map((p, i) => ({
                id: p.id,
                name: p.ok ? p.tool.name : safeName(p.name),
                arguments: p.canonicalArgs,
                ...(rawCalls[i]?.extra ? { extra: rawCalls[i]!.extra } : {}),
              })),
            }
          : {}),
        ...(response.reasoning ? { reasoning: response.reasoning } : {}),
        ...(response.reasoningField ? { reasoningField: response.reasoningField } : {}),
        ...(response.thinking.length ? { thinking: response.thinking } : {}),
        ...(response.extra ? { extra: response.extra } : {}),
      };
      this.messages.push(assistant);
      if (text.trim()) {
        lastText = text.trim();
        this.options.sink.emit({ type: "assistant", turn: this.turn, text, ...(response.reasoning ? { reasoning: response.reasoning } : {}) });
      }

      if (prepared.length) {
        lengthStreak = 0;
        workedSinceNudge = true;
        this.inFlight = { calls: assistant.toolCalls!.map((call) => ({ id: call.id, name: call.name })), done: new Map() };
        this.options.onCheckpoint?.();
        let outcomes: Outcome[];
        try {
          outcomes = await this.runCalls(prepared, signal, deadline);
        } finally {
          this.inFlight = null;
        }
        outcomes.forEach((o, i) => {
          const note = i === outcomes.length - 1 ? this.jobEndNotes() + this.budgetNote(deadline, options.timeoutMs, request) : "";
          this.messages.push({
            role: "tool",
            toolCallId: o.id,
            name: o.name,
            content: `${o.content}${note}`,
            ...(o.isError ? { isError: true } : {}),
            ...(o.images?.length ? { images: o.images } : {}),
          });
        });
        // Dropping an older image edits the history before every later thinking block: those can't be sent back.
        if (outcomes.some((o) => o.images?.length) && dropOldImages(this.messages, IMAGES_KEPT, IMAGE_BYTES_KEPT, IMAGES_HELD) > 0) this.historyEdited();
        if (this.options.router) {
          const why = this.stuck ?? this.trouble.turn(outcomes.every((o) => o.isError && !o.refused));
          // The stronger model gets the done-gate's rounds from the start.
          if (why && this.moveUp(why)) gateRounds = 0;
        }
        continue;
      }

      if (response.finishReason === "length" && lengthStreak < 3) {
        lengthStreak++;
        this.counters.length_continuations++;
        this.notice("length", "The reply was cut off by the output limit: asking the model to continue.");
        this.messages.push({
          role: "user",
          content: "Your reply was cut off by the output token limit. Continue exactly where it stopped. To write a long file, write it in parts.",
        });
        continue;
      }
      if (response.finishReason === "refusal" || response.finishReason === "content_filter") {
        return finish("refusal", { error: `The model declined to continue (${response.rawFinishReason ?? response.finishReason}).` });
      }

      // The model means to stop. Not yet, once, if there is unfinished or unchecked work.
      const objection = this.stopObjection();
      if (objection && nudges < maxNudges && workedSinceNudge) {
        nudges++;
        workedSinceNudge = false;
        this.counters.stop_nudges++;
        this.notice("stop_nudge", preview(objection, 300));
        this.messages.push({ role: "user", content: objection });
        continue;
      }
      // The done-gate, before a run that did something ends: its result is checked against the task's requirements by
      // commands verify runs, after the gate first asked and after the last change, until they pass; three rounds at
      // most. Not when there is too little time or too few turns left to act on it.
      const tight = (deadline !== undefined && deadline - Date.now() < 2 * 60_000) || maxTurns - this.turn < 3;
      if (this.options.finalCheck && this.counters.tool_calls > 0 && !tight && gateRounds < GATE_ROUNDS) {
        const ask = this.gateAsk(request, gateSeq);
        if (ask) {
          if (gateSeq < 0) gateSeq = this.state.seq;
          gateRounds++;
          this.counters.gate_rounds++;
          workedSinceNudge = false;
          this.notice("final_check", ask.notice);
          this.messages.push({ role: "user", content: ask.message });
          continue;
        }
      }
      return finish("done");
    }
  }

  private result(status: RunStatus, extra: { error?: string }, summary: string, started: number): RunResult {
    return {
      status,
      summary,
      ...(extra.error ? { error: extra.error } : {}),
      turns: this.turn,
      usage: this.usage,
      costUsd: this.costUnknown ? null : this.cost,
      costSource: this.costUnknown
        ? "unknown"
        : this.costFromProvider
          ? "provider"
          : this.options.priceSource === "none"
            ? "unknown"
            : this.options.priceSource,
      counters: this.counters,
      toolErrorsBy: Object.fromEntries(Object.entries(this.errorKinds).sort(([a, x], [b, y]) => y - x || a.localeCompare(b))),
      checks: this.checkSummary(),
      filesNotParsing: this.options.syntaxCheck === false ? null : [...this.state.syntaxBroken].sort(),
      elapsedMs: Date.now() - started,
    };
  }

  /**
   * What the done-gate asks of a model that means to finish, or null when the run may end: when verify, run after the
   * gate first asked (gateSeq) and after the last change, passed every check. First the request, with the task quoted
   * and what the harness knows for certain (outputs the task names that don't exist, jobs still running); then, by
   * what the last verify found: none since asked, files changed after it, or checks that failed or checked nothing.
   */
  private gateAsk(request: string, gateSeq: number): { message: string; notice: string } | null {
    if (gateSeq < 0) {
      const facts = [this.missingNote(request, false), this.runningNote()].filter(Boolean).join(" ");
      const ask = gateRequest(request);
      return {
        message: facts ? `${facts}\n\n${ask}` : ask,
        notice: `Asking the model to check its result against the task's requirements with verify before it finishes.${facts ? ` ${facts}` : ""}`,
      };
    }
    const v = this.state.lastVerify;
    if (!v || v.seq <= gateSeq)
      return { message: GATE_NO_VERIFY, notice: "The model means to finish without having run verify since it was asked: asking again." };
    if (v.seq <= this.state.lastEditSeq) {
      const files = [...this.state.editedSinceVerify];
      return {
        message: gateStale(files),
        notice: `Files changed after the last verify (${files.length ? files.slice(0, 8).join(", ") : "files"}): asking the model to run it again.`,
      };
    }
    if (v.failed.length || v.unchecked.length) {
      return {
        message: gateFailed(v.failed, v.unchecked),
        notice: `The last verify had ${plural(v.failed.length, "failed check")} and ${plural(v.unchecked.length, "unchecked one")}: asking the model to fix them.`,
      };
    }
    return null;
  }

  /** The last verify, as the run's result gives it: current when no file changed after it. */
  private checkSummary(): CheckSummary | null {
    const v = this.state.lastVerify;
    if (!v) return null;
    return { passed: v.passed, failed: [...v.failed], unchecked: [...v.unchecked], current: v.seq > this.state.lastEditSeq };
  }

  /** Why the model shouldn't stop yet, or null. */
  private stopObjection(): string | null {
    const open = openItems(this.state.plan);
    const unchecked = [...this.state.editedSinceRun];
    if (!open.length && !unchecked.length) return null;
    const parts: string[] = [];
    if (unchecked.length) {
      parts.push(
        `You changed ${unchecked.slice(0, 8).join(", ")}${unchecked.length > 8 ? ` and ${unchecked.length - 8} more` : ""} but haven't run anything since to check the change.`,
      );
    }
    if (open.length)
      parts.push(
        `Your plan still has ${plural(open.length, "open step")}: ${open
          .slice(0, 8)
          .map((i) => `"${i.text}"`)
          .join(", ")}.`,
      );
    parts.push(
      "If the task isn't finished, continue working on it. If it is, verify it now (run the tests or the program and check the output against the task), mark the plan's steps completed, and then give your final summary. If something can't be verified, say why in your summary.",
    );
    return parts.join(" ");
  }

  private readonly usedIds = new Set<string>();

  /** A tool call id not used before in this session (some servers number calls afresh in every reply). */
  private uniqueId(id: string): string {
    let out = id && /^[\w-]{1,64}$/.test(id) ? id : `call_${this.turn}_${this.usedIds.size + 1}`;
    for (let n = 2; this.usedIds.has(out); n++) out = `${id || "call"}_${n}`.replace(/[^\w-]/g, "_").slice(-64);
    this.usedIds.add(out);
    return out;
  }

  /** Whether this run's notes have said that half its time is used (they say it once). */
  private halfNoted = false;

  /** The paths the task names that don't exist, said near the end of a run (`soon`: little budget left); "" if none. */
  private missingNote(request: string, soon: boolean): string {
    const missing = missingPaths(request);
    if (!missing.length) return "";
    const list = missing.join(", ");
    // An output the task asks for, not one its own commands make: told to make a build's output, a model leaves a file
    // in the task's folder that the task didn't ask for.
    if (missing.length === 1) {
      return soon
        ? `The task names ${list}, which doesn't exist yet: if it's an output the task asks you to write, not one its own commands make, write your best result to it now.`
        : `The task names ${list}, which doesn't exist. If the task asks you to write it, write it; if one of the task's own commands makes it (a build's output, say), leave that to the command.`;
    }
    return soon
      ? `The task names ${list}, which don't exist yet: write your best result now to those the task asks you to write, not ones its own commands make.`
      : `The task names ${list}, which don't exist. Write those the task asks you to write; leave those its own commands make (a build's output, say) to the commands.`;
  }

  /** The background jobs still running, said near the end of a run (a test run left going can spoil the checker's); "" if none. */
  private runningNote(): string {
    const running = this.options.shell.jobList.filter((job) => !job.done);
    if (!running.length) return "";
    return `Still running in the background: ${running.map((job) => `${job.id} (${preview(job.command, 60)}, started ${formatDuration(Date.now() - job.startedAt)} ago)`).join(", ")}. Stop with bash_kill any the task doesn't need running at the end.`;
  }

  /**
   * A line for each background job that has ended since the model last heard of it, with its exit and last lines, so
   * that it needn't poll bash_output to learn that a build, a test run or a server has stopped. Each job once.
   */
  private jobEndNotes(): string {
    const shell = this.options.shell;
    return shell.jobList
      .filter((job) => job.done && !job.endShown)
      .map((job) => {
        job.endShown = true;
        const how = job.timedOut ? "killed at its timeout" : job.exitCode !== null ? `exit ${job.exitCode}` : `killed by ${job.signal}`;
        const took = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
        const tail = shell.tailOf(job, 3);
        const output = tail ? ` Its last lines:\n${tail}\n(bash_output {"id": "${job.id}"} shows all of its new output.)` : " No new output.";
        return `\n\n[background job ${job.id} (${preview(job.command, 60)}) ended: ${how} after ${took}.${output}]`;
      })
      .join("");
  }

  private budgetNote(deadline: number | undefined, limitMs: number | undefined, request: string): string {
    const ceiling = this.ceiling;
    const left = this.options.maxTurns - this.turn;
    const parts = [`turn ${this.turn} of ${this.options.maxTurns}`];
    let low = left <= 5;
    let half = false;
    if (deadline !== undefined) {
      const ms = Math.max(0, deadline - Date.now());
      parts.push(`${formatDuration(ms)} left`);
      if (ms < 3 * 60_000) low = true;
      else if (limitMs && ms <= limitMs / 2 && !this.halfNoted) half = true;
    }
    if (ceiling !== undefined && !this.costUnknown) {
      parts.push(`${formatUsd(this.cost)} of ${formatUsd(ceiling)} spent`);
      // Low: most of it spent, or room for one more request at most (the run stops before one that could cross it).
      const worst = this.worstCost(this.estimatedTokens());
      if (this.cost >= ceiling * 0.8 || (worst !== null && this.cost + 2 * worst > ceiling)) low = true;
    }
    if (low) {
      // Near the end, what would otherwise be lost: an output never written, a test run left going.
      const facts = [this.missingNote(request, true), this.runningNote()].filter(Boolean).join(" ");
      return `\n\n[${parts.join(", ")}: little budget is left; make sure the work is verified and finish with your summary soon${facts ? `. ${facts}` : ""}]`;
    }
    if (half) {
      // Midway, a run still polishing (or still exploring) is steered to have something that passes first.
      this.halfNoted = true;
      const advice =
        "half your time is used. If you don't have a working result yet, get the simplest version that meets the task in place now, where the task wants it, and check it; improve it after that";
      this.notice("half_time", `Half the time limit is used: ${parts[1]}.`);
      return `\n\n[${parts.join(", ")}: ${advice}]`;
    }
    return `\n\n[${parts.join(", ")}]`;
  }

  /**
   * Why no request of about `promptTokens` tokens may start under the run's spend ceiling: the cost so far and the
   * most it could cost may cross it, or a cost can't be known (no price, or a response without usage). Null without a
   * ceiling, or within it.
   */
  private budgetStop(promptTokens: number): { status: RunStatus; error: string } | null {
    const ceiling = this.ceiling;
    if (ceiling === undefined) return null;
    const worst = this.costUnknown ? null : this.worstCost(promptTokens);
    if (worst === null) {
      return {
        status: "error",
        error: `A model request's cost can't be known, so the spend ceiling (${formatUsd(ceiling)}) can't be held: the model's price isn't known (INVINCIBLE_AGENT_PRICE gives one), or the endpoint gave no usage.`,
      };
    }
    if (this.cost + worst > ceiling) {
      return {
        status: "max_budget",
        error: `The spend ceiling (${formatUsd(ceiling)}) could be crossed by the next request: the run cost ${formatUsd(this.cost)}, and the next could cost up to ${formatUsd(worst)}.`,
      };
    }
    return null;
  }

  /**
   * The most a request of about `promptTokens` tokens could cost, at this hour's price: its prompt and a fifth more,
   * none of it read from a cache (or all of it written to one, where that costs more), and a reply as long as the
   * limit. Null when the price isn't known.
   */
  private worstCost(promptTokens: number, model: ModelSettings = this.options): number | null {
    const prompt = Math.ceil(promptTokens * 1.2);
    const reply = model.maxOutputTokens ?? model.reserveTokens;
    const uncached = costOf({ inputTokens: prompt, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: reply }, model.price);
    const written = costOf({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: prompt, outputTokens: reply }, model.price);
    return uncached === null || written === null ? null : Math.max(uncached, written);
  }

  private recordUsage(usage: Usage | null): void {
    if (!usage) {
      this.costUnknown = true;
      this.uncounted++;
      return;
    }
    this.usage = addUsage(this.usage, usage);
    let cost: number | null;
    if (usage.costUsd !== undefined) {
      cost = usage.costUsd;
      this.costFromProvider = true;
    } else cost = costOf(usage, this.options.price);
    if (cost === null) this.costUnknown = true;
    else this.cost += cost;
    this.options.sink.emit({ type: "usage", turn: this.turn, model: this.options.provider.model, ...usageTotals(usage), cost_usd: cost });
  }

  private async callModel(
    signal: AbortSignal,
    deadline: number | undefined,
    messages: readonly ChatMessage[] = this.messages,
    system = this.system,
    tools: readonly ToolSpec[] = this.specs,
  ): Promise<ModelResponse> {
    const chars = system.length + JSON.stringify(tools).length + historyChars(messages);
    this.options.sink.emit({ type: "model_request", turn: this.turn, messages: messages.length, estimated_tokens: this.estimator.tokens(chars) });
    // Reasoning sent back with the history (Chat Completions): paid for as input in every request that carries it.
    if (this.options.provider.name === "openai") this.counters.reasoning_chars_replayed += replayedReasoningChars(messages);
    const { router } = this.options;
    const brief = router !== undefined && this.failedInARow + 1 < router.size && router.hasOther(this.need());
    const response = await this.options.provider.complete(
      { system, messages, tools, signal, ...(deadline !== undefined ? { deadline } : {}), ...(brief ? { brief } : {}) },
      {
        onText: (d) => this.options.stream?.onText?.(d),
        onReasoning: (d) => this.options.stream?.onReasoning?.(d),
        onRetry: (info) => {
          this.counters.retries++;
          if (info.kind === "rate_limit") this.counters.rate_limited++;
          else if (info.kind === "server") this.counters.server_errors++;
          else if (info.kind === "network") this.counters.network_errors++;
          else this.counters.stream_errors++;
          this.options.sink.emit({
            type: "retry",
            turn: this.turn,
            attempt: info.attempt,
            wait_ms: info.waitMs,
            kind: info.kind,
            ...(info.status !== undefined ? { status: info.status } : {}),
            reason: preview(info.reason, 300),
          });
        },
        onNotice: (kind, message) => {
          if (kind === "max_tokens_reduced") this.counters.max_tokens_reduced++;
          this.notice(kind, message);
        },
      },
    );
    if (response.usage) this.estimator.observe(chars, promptTokens(response.usage));
    this.options.sink.emit({
      type: "model_response",
      turn: this.turn,
      finish_reason: response.finishReason,
      raw_finish_reason: response.rawFinishReason,
      text: response.text,
      reasoning: response.reasoning,
      tool_calls: response.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
    });
    return response;
  }

  private async runCalls(prepared: PreparedCall[], signal: AbortSignal, deadline: number | undefined): Promise<Outcome[]> {
    this.lastResults.clear();
    const outcomes: Outcome[] = new Array(prepared.length);
    let i = 0;
    while (i < prepared.length) {
      const p = prepared[i]!;
      if (p.ok && p.tool.readOnly) {
        let j = i;
        while (j < prepared.length && prepared[j]!.ok && (prepared[j] as Extract<PreparedCall, { ok: true }>).tool.readOnly) j++;
        const batch = prepared.slice(i, j);
        // They run together; their results are told in the order of the calls, whatever order they finish in.
        const done = await Promise.all(batch.map((call) => this.execute(call, signal, deadline)));
        done.forEach((d, k) => {
          outcomes[i + k] = this.report(batch[k]!, d);
        });
        i = j;
      } else {
        outcomes[i] = this.report(p, await this.execute(p, signal, deadline));
        i++;
      }
    }
    return outcomes;
  }

  /** Runs a call (or refuses it, as prepared), telling that it began. */
  private async execute(p: PreparedCall, signal: AbortSignal, deadline: number | undefined): Promise<{ result: ToolResult; started: number }> {
    this.state.seq++;
    const c = this.counters;
    c.tool_calls++;
    if (p.repairs.json) c.json_repaired++;
    if (p.repairs.argsObject) c.args_as_object++;
    if (p.repairs.name) c.names_repaired++;
    if (p.repairs.translated) c.editor_translated++;
    if (p.repairs.args) c.args_repaired++;
    const name = p.ok ? p.tool.name : p.name || "unknown";
    let args: unknown;
    try {
      args = JSON.parse(p.canonicalArgs);
    } catch {
      args = p.canonicalArgs;
    }
    if (p.ok) countEditFormat(c, p.tool.name, p.args);
    this.options.sink.emit({ type: "tool_call", turn: this.turn, id: p.id, name, args, ...(p.repairs.notes.length ? { repairs: p.repairs.notes } : {}) });
    const started = Date.now();
    let result: ToolResult;
    if (!p.ok) {
      if (p.kind === "unknown_tool") c.unknown_tools++;
      else if (p.kind === "bad_json") c.bad_json++;
      else if (p.kind === "truncated") c.truncated_calls++;
      else c.schema_errors++;
      result = fail(p.error);
    } else if (signal.aborted) {
      result = fail("Cancelled before it ran.");
    } else {
      const ctx: ToolContext = {
        root: this.options.root,
        allowOutside: this.options.allowOutside,
        shell: this.options.shell,
        files: this.options.files,
        permissions: this.options.permissions,
        interactive: this.options.interactive,
        state: this.state,
        signal,
        callId: p.id,
        ...(deadline !== undefined ? { deadline } : {}),
        ...(this.options.images ? { images: true } : {}),
        ...(this.options.blockRules?.length ? { blockRules: this.options.blockRules } : {}),
        ...(this.options.maskSecrets ? { masksSecrets: true } : {}),
        ...(this.options.findSecrets ? { findSecrets: this.options.findSecrets } : {}),
        ...(this.options.syntaxCheck === false ? { syntaxCheck: false } : {}),
        onNotice: (kind, message) => this.notice(kind, message),
        onPlan: (items) => this.options.sink.emit({ type: "plan", turn: this.turn, items }),
      };
      try {
        result = await p.tool.run(p.args, ctx);
      } catch (error) {
        c.tool_crashes++;
        result = fail(`The ${name} tool failed: ${(error as Error).message ?? String(error)}`);
      }
    }
    return { result, started };
  }

  /** Tells a call's result (to the record, and to the model as the outcome returned). */
  private report(p: PreparedCall, { result, started }: { result: ToolResult; started: number }): Outcome {
    const c = this.counters;
    const name = p.ok ? p.tool.name : p.name || "unknown";
    if (result.isError) {
      c.tool_errors++;
      const kind = `${name}:${result.errorKind ?? "other"}`;
      this.errorKinds[kind] = (this.errorKinds[kind] ?? 0) + 1;
    }
    if (name === "verify") c.verify_calls++;
    if (result.syntaxErrors) c.syntax_errors_after_edit += result.syntaxErrors;
    // Credentials masked before anything sees them, the cut below included (it could leave half of one).
    const mask = this.options.maskSecrets;
    if (mask) {
      const masked = (d: NonNullable<ToolResult["diff"]>) => ({ ...d, oldText: d.oldText === null ? null : mask(d.oldText), newText: mask(d.newText) });
      result = {
        ...result,
        content: mask(result.content),
        ...(result.diff ? { diff: masked(result.diff) } : {}),
        ...(result.diffs ? { diffs: result.diffs.map(masked) } : {}),
      };
    }
    let content = this.fitted(result.content);
    // The same call with the same result, again and again: say so, so the model tries something else.
    const signature = `${name}\u0000${p.canonicalArgs}\u0000${content}`;
    if (signature === this.lastSignature) this.repeats++;
    else {
      this.lastSignature = signature;
      this.repeats = 1;
    }
    if (this.repeats >= 3) {
      c.repeated_calls++;
      content += `\n\n[You have now made this exact call ${this.repeats} times in a row and got this exact result each time. Repeating it won't change anything: try a different approach.]`;
    }
    this.lastResults.set(p.id, result);
    this.options.sink.emit({
      type: "tool_result",
      turn: this.turn,
      id: p.id,
      name,
      is_error: result.isError,
      ...(result.exitCode !== undefined ? { exit_code: result.exitCode } : {}),
      content,
      ms: Date.now() - started,
    });
    if (this.inFlight) {
      this.inFlight.done.set(p.id, {
        role: "tool",
        toolCallId: p.id,
        name,
        content,
        ...(result.isError ? { isError: true } : {}),
        ...(result.images?.length ? { images: result.images } : {}),
      });
      this.options.onCheckpoint?.();
    }
    if (this.options.router) this.watch(p, result);
    return {
      id: p.id,
      name,
      content,
      isError: result.isError,
      ...(REFUSED.has(result.errorKind ?? "") ? { refused: true } : {}),
      ...(result.images?.length ? { images: result.images } : {}),
    };
  }

  private lastSignature = "";

  /**
   * A result as the model gets it: whole up to RESULT_CAP; longer, its head and tail, with the whole of it in a file
   * in the shell's scratch folder (outside the work folder, removed with the session), so that nothing in the middle
   * is lost: a build's errors, a log's one line. Already masked, if secrets are.
   */
  private fitted(text: string): string {
    if (text.length <= RESULT_CAP) return text;
    let saved: string | undefined;
    try {
      saved = this.options.shell.keepOutput(text);
    } catch {
      saved = undefined;
    }
    return truncateMiddle(text, RESULT_CAP, saved).text;
  }
  private repeats = 0;

  /** The full results of the latest calls (ACP shows their diffs and locations). */
  readonly lastResults = new Map<string, ToolResult>();

  /**
   * Keeps the next request inside the window: prunes old tool outputs past 80% of the budget, and if that isn't
   * enough (or `force`), has the model summarize the older turns. Under a spend ceiling, a summary whose request could
   * cross it isn't asked for: the run's stop is returned instead.
   */
  private async maybeCompact(signal: AbortSignal, force: boolean): Promise<{ status: RunStatus; error: string } | null> {
    const budget = Math.max(8_000, this.options.contextWindow - this.options.reserveTokens);
    const before = this.estimatedTokens();
    if (!force && before <= budget * 0.8) return null;
    // The history as the request before sent it, and what came since: a summary asked of it reuses the cached prefix.
    const sent = this.messages.slice();
    const pruned = pruneToolResults(this.messages, 6);
    if (pruned.pruned) this.historyEdited();
    const afterPrune = this.estimatedTokens();
    if (!force && afterPrune <= budget * 0.6) {
      this.counters.compactions++;
      this.notice(
        "compaction",
        `Context at about ${formatInt(before)} of ${formatInt(budget)} tokens: removed ${plural(pruned.pruned, "old tool output")} (now about ${formatInt(afterPrune)}).`,
      );
      return null;
    }
    const keepChars = this.estimator.chars(budget * 0.25);
    let start = keepFrom(this.messages, keepChars);
    const older = start === -1 ? this.messages.slice(0) : this.messages.slice(0, start);
    if (start === -1) start = this.messages.length;
    let summary: string | null = null;
    // First on the cached prefix, while the history as sent still fits a request and its worst case the spend ceiling.
    const ask = summaryAsk();
    const inPlace = this.requestTokens(sent) + this.estimator.tokens(ask.length);
    if (!force && inPlace <= budget && !this.budgetStop(inPlace)) {
      summary = await this.summarizeInPlace(sent, ask, signal);
      if (signal.aborted) return null;
    }
    // Else, or when the model gave no summary there: a summarizer's request of the older turns, cut to fit.
    if (summary === null) {
      const content = this.summaryContent(older, budget);
      const stop = this.budgetStop(this.estimator.tokens(SUMMARY_SYSTEM.length + content.length));
      if (stop) return stop;
      try {
        summary = await this.summarize(content, signal);
      } catch (error) {
        if (signal.aborted) return null;
        if (this.moveOn(error)) return this.maybeCompact(signal, force);
        this.notice("compaction_failed", `The summary for compaction failed (${preview((error as Error).message, 200)}): dropping older turns instead.`);
      }
    }
    this.replaceBefore(
      start,
      summary,
      `${COMPACTED} to stay within the model's context window.]`,
      start < this.messages.length ? "The latest turns follow. Continue the task from where it stands." : "Continue the task from where it stands.",
    );
    this.counters.compactions++;
    this.notice(
      "compaction",
      `Context at about ${formatInt(before)} of ${formatInt(budget)} tokens: summarized ${plural(older.length, "older message")} (now about ${formatInt(this.estimatedTokens())}).`,
    );
    return null;
  }

  /**
   * Compacts the conversation now, between runs, at the user's request (ACP's /compact): what came before the model's
   * last reply is summarized, and the reply kept, so the next request follows it as usual. Null when there is nothing
   * to compact (no reply yet, or one request and its reply). A summary that fails, or is empty, leaves the
   * conversation as it was, and throws.
   */
  async compact(signal: AbortSignal, focus = "", budgetLeft?: number): Promise<{ before: number; after: number; summarized: number } | null> {
    if (this.running) throw new Error("A session compacts its conversation only between runs.");
    let last = this.messages.length - 1;
    while (last > 0 && this.messages[last]!.role !== "assistant") last--;
    if (last < 2) return null;
    this.running = true;
    try {
      const before = this.estimatedTokens();
      const older = this.messages.slice(0, last);
      const budget = Math.max(8_000, this.options.contextWindow - this.options.reserveTokens);
      // Under a spend ceiling (`budgetLeft`, what is left of it): not a summary that could cost more.
      const within = (tokens: number): boolean => {
        if (budgetLeft === undefined) return true;
        const worst = this.worstCost(tokens);
        return worst !== null && worst <= budgetLeft;
      };
      let summary: string | null = null;
      // First on the cached prefix (the conversation up to the last reply, as sent), when it fits.
      const ask = summaryAsk(focus);
      const inPlace = this.requestTokens(older) + this.estimator.tokens(ask.length);
      if (inPlace <= budget && within(inPlace)) {
        summary = await this.summarizeInPlace(older, ask, signal);
        if (signal.aborted) throw new Error("cancelled");
      }
      if (summary === null) {
        const content = this.summaryContent(older, budget, focus);
        const tokens = this.estimator.tokens(SUMMARY_SYSTEM.length + content.length);
        if (budgetLeft !== undefined && !within(tokens)) {
          const worst = this.worstCost(tokens);
          if (worst === null) throw new Error("the summary's cost can't be known, so the spend ceiling can't be held");
          throw new Error(`the summary could cost up to ${formatUsd(worst)}, more than the ${formatUsd(Math.max(0, budgetLeft))} left under the spend ceiling`);
        }
        summary = await this.summarize(content, signal);
      }
      if (!summary) throw new Error("the model's summary was empty");
      this.replaceBefore(last, summary, `${COMPACTED} at the user's request.]`, "Your last reply follows, then the user's next request.");
      return { before, after: this.estimatedTokens(), summarized: older.length };
    } finally {
      this.running = false;
    }
  }

  /** The summarizer's request for `older`: their transcript, within the budget, and what the user asked it to keep. */
  private summaryContent(older: readonly ChatMessage[], budget: number, focus = ""): string {
    return summaryRequest(renderTranscript(older, this.estimator.chars(Math.min(budget * 0.6, 200_000))), focus);
  }

  /** A request's prompt, estimated: the system prompt, the tools, and `messages`. */
  private requestTokens(messages: readonly ChatMessage[]): number {
    return this.estimator.tokens(this.fixedChars + historyChars(messages));
  }

  /**
   * The model's summary, asked for at the end of the conversation itself: the system prompt, tools and `messages` of
   * the requests before, as they were sent, then `ask`, so the endpoint's cache of that prefix serves it. Its cost is
   * counted with the others. Null when the model calls a tool or gives no text instead, or the request fails.
   */
  private async summarizeInPlace(messages: readonly ChatMessage[], ask: string, signal: AbortSignal): Promise<string | null> {
    try {
      const response = await this.options.provider.complete(
        { system: this.system, messages: [...messages, { role: "user", content: ask }], tools: this.specs, signal },
        {},
      );
      this.recordUsage(response.usage);
      return response.toolCalls.length ? null : response.text.trim() || null;
    } catch {
      return null;
    }
  }

  /** The model's summary, from the summarizer's request (its cost counted with the others); null if it gave none. */
  private async summarize(content: string, signal: AbortSignal): Promise<string | null> {
    const response = await this.options.provider.complete({ system: SUMMARY_SYSTEM, messages: [{ role: "user", content }], tools: [], signal }, {});
    this.recordUsage(response.usage);
    return response.text.trim() || null;
  }

  /**
   * Replaces the messages before `start` with one: `why`, the requests, the summary of those messages, and `next`,
   * what follows it. The requests are the first one (the task) and the latest ones, the one being worked on above all.
   */
  private replaceBefore(start: number, summary: string | null, why: string, next: string): void {
    const requests = this.requests.length <= 6 ? this.requests : [this.requests[0]!, ...this.requests.slice(-5)];
    const asked = requests.map((r, i) => `${requests.length > 1 ? `${i + 1}. ` : ""}${truncateMiddle(r, REQUEST_KEPT_CHARS).text}`).join("\n\n");
    // What the file tools changed, named: the summary may not hold what is in those files now.
    const changed = [...this.state.edited];
    const files = changed.length
      ? `Files changed so far with the file tools: ${changed.slice(0, CHANGED_NAMED).join(", ")}${changed.length > CHANGED_NAMED ? `, and ${changed.length - CHANGED_NAMED} more` : ""}. Read a file again before you edit it: the summary may not hold what is in it now.`
      : null;
    const content = [
      why,
      `The request${requests.length > 1 ? "s" : ""}:\n${asked}`,
      summary
        ? `Summary of the work so far:\n${summary}`
        : `${plural(start, "earlier message")} were dropped without a summary. Check the current state of the files before continuing.`,
      ...(files ? [files] : []),
      next,
    ].join("\n\n");
    this.messages.splice(0, start, { role: "user", content });
    this.historyEdited();
  }

  /**
   * The history was edited (not only appended to): where the endpoint binds thinking blocks to everything before them
   * (newer Claude models), they can't be sent back any more. Where it doesn't (DeepSeek's Anthropic endpoint, which
   * needs them back), they stay.
   */
  private historyEdited(): void {
    if (!this.options.provider.bindsThinking) return;
    for (let i = 0; i < this.messages.length; i++) {
      const m = this.messages[i]!;
      if (m.role === "assistant" && m.thinking?.length) {
        const { thinking: _dropped, ...rest } = m;
        this.messages[i] = rest;
      }
    }
  }
}

/** The way the model chose to change files, counted by call. */
function countEditFormat(c: Counters, tool: string, args: Record<string, unknown>): void {
  if (tool === "edit") c.edits_with_edit++;
  else if (tool === "write") c.edits_with_write++;
  else if (tool === "apply_patch") {
    if (isUnifiedDiff(String(args.input ?? ""))) c.edits_with_diff++;
    else c.edits_with_patch++;
  } else if (tool === "bash" && patchInCommand(String(args.command ?? ""))) c.edits_with_patch_in_bash++;
}

/** A tool name as history may carry it (OpenAI-compatible endpoints refuse other characters). */
const safeName = (name: string): string => name.replace(/[^\w-]/g, "_").slice(0, 64) || "unknown";
