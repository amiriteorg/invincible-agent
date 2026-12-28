/**
 * Smart routing: which of a person's models a run is on, when they leave the choice to the agent (`--model auto`).
 *
 * The routes are in their order, the everyday model first and the strongest last. A run starts on the first, on the
 * strongest when it only plans or reviews, and changes for two reasons alone, both facts and not guesses about the task:
 * - the route in use can't serve (its key is refused or out of credit, its rate limit holds, its endpoint is down): the
 *   same model on another key if there is one, else the next stronger, else a weaker one. What failed rests a while, so
 *   the next run doesn't ask it again at once;
 * - the work isn't getting there (TroubleWatch): the next stronger one, for the rest of the run.
 * Every change costs the conversation's prompt cache, so there is none for less.
 */
import { ProviderError } from "../providers/types.ts";
import { RetriesExhaustedError } from "../providers/retry.ts";

/** One route as the policy sees it; `settings` is the session's, and not read here. */
export interface Route<Settings = unknown> {
  id: string;
  model: string;
  /** For a person: "deepseek-flash (DeepSeek)". */
  label: string;
  /** Its endpoint, and its endpoint with its key: what rests when one of them fails. */
  endpoint: string;
  account: string;
  /** It takes images. */
  images: boolean;
  settings: Settings;
}

export interface Need<Settings = unknown> {
  /** The conversation holds images: a route that takes them is preferred. */
  images: boolean;
  /** Whether a request on it may start (a spend ceiling its price could cross); false leaves it out. */
  fits(route: Route<Settings>): boolean;
}

const MINUTE = 60_000;
/** A key refused or out of credit, or a model its endpoint doesn't know: a person has to act, so it rests longest. */
const REST_BROKEN = 10 * MINUTE;
const REST_LIMITED = MINUTE;
const REST_DOWN = 2 * MINUTE;

const OUT_OF_CREDIT = /credit balance|insufficient[ _](?:balance|quota|credits?|funds)|exceeded your current quota|payment required|billing/i;

interface Failure {
  /** What rests: the key, the whole endpoint, or this route alone. */
  rests: "account" | "endpoint" | "route";
  ms: number;
  why: string;
}

/** What a failed request says of the route it was on, or null where another route would do no better. */
export function failureOf(error: unknown): Failure | null {
  if (!(error instanceof ProviderError)) return null;
  const last = error instanceof RetriesExhaustedError ? error.last : error;
  const http = last.status !== undefined ? ` (HTTP ${last.status})` : "";
  if (last.status === 402 || (last.kind !== "context_overflow" && OUT_OF_CREDIT.test(last.body ?? last.message))) {
    return { rests: "account", ms: REST_BROKEN, why: `is out of credit${http}` };
  }
  switch (last.kind) {
    case "auth":
      return { rests: "account", ms: REST_BROKEN, why: `refused its key${http}` };
    case "rate_limit":
      return { rests: "account", ms: Math.min(REST_BROKEN, Math.max(REST_LIMITED, last.retryAfterMs ?? 0)), why: `is at its rate limit${http}` };
    case "server":
      return { rests: "endpoint", ms: REST_DOWN, why: `is failing${http}` };
    case "network":
      return { rests: "endpoint", ms: REST_DOWN, why: "can't be reached" };
    case "stream":
    case "timeout":
      return { rests: "endpoint", ms: REST_DOWN, why: "stopped answering" };
    case "not_found":
      return { rests: "route", ms: REST_BROKEN, why: `doesn't have the model${http}` };
    case "bad_request":
      return { rests: "route", ms: REST_BROKEN, why: `refused the request${http}` };
    default:
      return null;
  }
}

/** What rests, by key, endpoint or route, and until when: one for a process, so its sessions learn from each other. */
export type Rests = Map<string, number>;

export class Router<Settings = unknown> {
  private readonly routes: readonly Route<Settings>[];
  private readonly rests: Rests;
  private readonly now: () => number;
  private at = 0;
  /** The last run moved up and didn't finish: the next one starts no lower. */
  private floor = 0;

  constructor(routes: readonly Route<Settings>[], rests: Rests = new Map(), now: () => number = Date.now) {
    if (!routes.length) throw new Error("Smart routing needs a route.");
    this.routes = routes;
    this.rests = rests;
    this.now = now;
  }

  get size(): number {
    return this.routes.length;
  }

  get current(): Route<Settings> {
    return this.routes[this.at]!;
  }

  private awake(r: Route<Settings>): boolean {
    const now = this.now();
    return [`account ${r.account}`, `endpoint ${r.endpoint}`, `route ${r.id}`].every((key) => (this.rests.get(key) ?? 0) <= now);
  }

  /** The indexes a run may go to, awake and within its ceiling; those that take its images alone, if any do. */
  private open(need: Need<Settings>, among: readonly number[]): number[] {
    const fit = among.filter((i) => this.awake(this.routes[i]!) && need.fits(this.routes[i]!));
    const seeing = need.images ? fit.filter((i) => this.routes[i]!.images) : fit;
    return seeing.length ? seeing : fit;
  }

  private go(index: number | undefined): Route<Settings> | null {
    if (index === undefined) return null;
    this.at = index;
    return this.current;
  }

  private get all(): number[] {
    return this.routes.map((_, i) => i);
  }

  /** The route a run starts on. `hard`: it plans or reviews, which the strongest does. Every route resting: as if none were. */
  start(need: Need<Settings>, hard = false): Route<Settings> {
    const open = this.open(need, this.all);
    const from = hard ? open.at(-1) : (open.find((i) => i >= this.floor) ?? open.at(-1));
    this.go(from ?? (hard ? this.routes.length - 1 : this.floor));
    return this.current;
  }

  /** Another route is awake to go to, so a failure here needn't be waited out. */
  hasOther(need: Need<Settings>): boolean {
    return (
      this.open(
        need,
        this.all.filter((i) => i !== this.at),
      ).length > 0
    );
  }

  /** The route to go on with after a request failed for good, and why; null when there is none, or it wouldn't help. */
  afterFailure(error: unknown, need: Need<Settings>): { route: Route<Settings>; why: string } | null {
    const failure = failureOf(error);
    if (!failure) return null;
    const left = this.current;
    const key = failure.rests === "account" ? left.account : failure.rests === "endpoint" ? left.endpoint : left.id;
    this.rests.set(`${failure.rests} ${key}`, this.now() + failure.ms);
    const from = this.at;
    const open = this.open(
      need,
      this.all.filter((i) => i !== from),
    );
    const next = open.find((i) => this.routes[i]!.model === left.model) ?? open.find((i) => i > from) ?? open.at(-1);
    const route = this.go(next);
    return route && { route, why: `${left.label} ${failure.why}` };
  }

  /** The next stronger route, for the rest of the run; null on the strongest that may be used. */
  stepUp(need: Need<Settings>): Route<Settings> | null {
    const from = this.current;
    // The same model on another key is no stronger.
    const next = this.open(
      need,
      this.all.filter((i) => i > this.at && this.routes[i]!.model !== from.model),
    )[0];
    const route = this.go(next);
    if (route) this.floor = this.at;
    return route;
  }

  /** The run is over: one that finished leaves the next to start on the everyday model again. */
  ended(finished: boolean): void {
    if (finished) this.floor = 0;
  }
}

/** Fails of one check, with other work between each, before the run is said to be stuck. */
const CHECK_FAILS = 3;
/** The same for verify, the check of the whole task: two are enough. */
const VERIFY_FAILS = 2;
/** Turns in a row in which every tool call failed. */
const FAILED_TURNS = 4;

/**
 * Signs that a run isn't getting there, read from what its tools returned: a check that keeps failing with other work
 * in between, the same call made again and again, or turn after turn in which every call fails.
 */
export class TroubleWatch {
  private changes = 0;
  private failedTurns = 0;
  private readonly fails = new Map<string, { times: number; at: number }>();

  /** Something changed since the last check (a file edited, a command that writes). */
  changed(): void {
    this.changes++;
  }

  /** A check's outcome; what it was, for a person, when it has now failed too often. */
  check(name: string, failed: boolean, verify = false): string | null {
    const key = name.trim().replace(/\s+/g, " ");
    if (!failed) {
      this.fails.delete(key);
      return null;
    }
    const seen = this.fails.get(key);
    // The same failure with nothing changed (a poll, a look at the output again) says nothing new.
    if (seen && seen.at === this.changes) return null;
    const times = (seen?.times ?? 0) + 1;
    this.fails.set(key, { times, at: this.changes });
    const most = verify ? VERIFY_FAILS : CHECK_FAILS;
    if (times < most) return null;
    const what = verify ? "the check of the result" : `\`${key.length > 60 ? `${key.slice(0, 59)}…` : key}\``;
    return `${what} failed ${times} times, with other work in between`;
  }

  /** A turn's calls are done. */
  turn(everyCallFailed: boolean): string | null {
    this.failedTurns = everyCallFailed ? this.failedTurns + 1 : 0;
    return this.failedTurns >= FAILED_TURNS ? `every tool call failed for ${FAILED_TURNS} turns` : null;
  }

  /** From the start: a new run, or another model at the work. */
  reset(): void {
    this.failedTurns = 0;
    this.fails.clear();
  }
}
