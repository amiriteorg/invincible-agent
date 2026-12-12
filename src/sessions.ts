/**
 * ACP sessions kept on disk, so that a client can load one later (session/load): what the model needs to carry on,
 * and what the client was shown, to show it again. One file per session, readable by its owner only: it holds
 * command output and file contents, like a transcript. They are listed (session/list) from the head of each file, and
 * the ones not written to in a while are removed when the agent starts.
 */
import {
  chmodSync,
  closeSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk/unstable";
import type { SessionSnapshot } from "./agent/session.ts";
import type { PermissionMode } from "./config.ts";

export interface StoredSession {
  version: 1;
  id: string;
  /** The session's folder, its real path. */
  cwd: string;
  mode: PermissionMode;
  /** The session's model when the client chose one of --models (session/set_config_option). */
  model?: string;
  created: string;
  updated: string;
  /** The first request, on one line, for session/list. A session without a prompt has none. */
  title?: string;
  /** What usage_update last told the client. Files written before it was kept have none: their cost is unknown. */
  usage?: SessionUsage;
  /** Written in the middle of a prompt (as a tool call started or ended): if it's still set when loaded, the prompt was cut off. */
  running?: true;
  /** Everything above comes before this in the file, so a list reads only the head. */
  history: SessionSnapshot;
  /** What the client was sent, in order, with streamed text joined, and the user's prompts. */
  updates: SessionUpdate[];
}

/** One model request's tokens, as the endpoint counted them, and its cost in USD (null when its price wasn't known). */
export interface RequestUsage {
  /** The model that answered it, and when (ISO, UTC): its price is that model's at that hour. */
  model: string;
  at: string;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cost_usd: number | null;
}

/** A session's usage as usage_update gives it: the tokens in context after its last model request, and its cost so far. */
export interface SessionUsage {
  used: number;
  /** In USD; null once a request's price wasn't known. */
  costUsd: number | null;
  /** Every model request's own usage, in order, so the total can be checked against the tokens. Older files have none. */
  requests?: RequestUsage[];
}

const TOKEN_FIELDS = ["input_tokens", "cache_read_tokens", "cache_write_tokens", "output_tokens", "reasoning_tokens"] as const;
const count = (n: unknown): boolean => Number.isFinite(n) && (n as number) >= 0;

/** A kept session's usage, if its file has a sound one; its requests only if every one is sound. */
export function keptUsage(session: StoredSession): SessionUsage | null {
  const u = session.usage;
  if (!u || typeof u !== "object" || !count(u.used)) return null;
  if (u.costUsd !== null && !count(u.costUsd)) return null;
  const requests =
    Array.isArray(u.requests) &&
    u.requests.every(
      (r) =>
        r &&
        typeof r === "object" &&
        typeof r.model === "string" &&
        r.model !== "" &&
        typeof r.at === "string" &&
        !Number.isNaN(Date.parse(r.at)) &&
        TOKEN_FIELDS.every((k) => count(r[k])) &&
        (r.cost_usd === null || count(r.cost_usd)),
    );
  return { used: u.used, costUsd: u.costUsd, ...(requests ? { requests: u.requests!.map((r) => ({ ...r })) } : {}) };
}

/**
 * Where sessions are kept: INVINCIBLE_AGENT_SESSIONS, else $XDG_STATE_HOME/invincible-agent/sessions (with
 * ~/.local/state for an unset XDG_STATE_HOME). "off" keeps none, and session/load isn't offered.
 */
export function sessionsDir(env: NodeJS.ProcessEnv): string | null {
  const set = env.INVINCIBLE_AGENT_SESSIONS?.trim();
  if (set === "off") return null;
  if (set) return resolve(set);
  return join(env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state"), "invincible-agent", "sessions");
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** A session id as this agent hands them out (a UUID). Nothing else ever names a file. */
export const isSessionId = (id: string): boolean => new RegExp(`^${UUID}$`).test(id);

/** A session's file, or one a save left half-written. */
const SESSION_FILE = new RegExp(`^(${UUID})\\.json(\\.\\d+\\.tmp)?$`);

/** A session as session/list shows it: what comes before the history in its file. */
export interface SessionSummary {
  id: string;
  cwd: string;
  updated: string;
  title?: string;
}

/** One page of a list, and the cursor for the next, if there is more. */
export function page<T>(items: readonly T[], cursor: string | null | undefined, size: number): { items: T[]; next: string | null } {
  let start = 0;
  if (cursor) {
    start = Number(/^at:(\d+)$/.exec(Buffer.from(cursor, "base64url").toString("utf8"))?.[1] ?? Number.NaN);
    if (!Number.isSafeInteger(start)) throw new Error("not a cursor this agent gave");
  }
  const end = start + size;
  return { items: items.slice(start, end), next: end < items.length ? Buffer.from(`at:${end}`).toString("base64url") : null };
}

export class SessionStore {
  readonly dir: string;
  /** The user the agent runs as: the folder and the files it removes must be theirs. (A parameter for tests.) */
  private readonly uid: number | undefined;
  /** Who owns a file, its link not followed. (A parameter for tests: only root can give a file to another user.) */
  private readonly ownerOf: (path: string) => number;

  constructor(dir: string, uid: number | undefined = process.getuid?.(), ownerOf: (path: string) => number = (path) => lstatSync(path).uid) {
    this.dir = dir;
    this.uid = uid;
    this.ownerOf = ownerOf;
  }

  /**
   * At the agent's start, in a folder that is the agent's own only: removes the sessions not written to in `keepDays`
   * days (0 keeps them all), and tightens the folder to 0700 (making it does that only for a new one). Says how many
   * it removed, and why it left the folder as it was, if it did.
   */
  prepare(keepDays: number, now = Date.now()): { removed: number; warning: string | null } {
    let stat;
    try {
      stat = statSync(this.dir);
    } catch {
      return { removed: 0, warning: null };
    }
    const loose = (stat.mode & 0o077) !== 0;
    const why = this.notOwn(stat.mode, stat.uid);
    if (why !== null) {
      // Neither swept nor tightened: what's in it, and who may read it, isn't the agent's to decide.
      if (loose)
        return {
          removed: 0,
          warning: `the sessions folder ${this.dir} is open to others (mode ${(stat.mode & 0o777).toString(8)}), and was left so: ${why}. Each session's file is its owner's only, and none is removed from it when old.`,
        };
      return {
        removed: 0,
        warning: keepDays > 0 ? `the sessions folder ${this.dir} isn't the agent's own (${why}): no session is removed from it when old.` : null,
      };
    }
    const removed = this.sweep(keepDays, now);
    if (loose) chmodSync(this.dir, 0o700);
    return { removed, warning: null };
  }

  /** Why the folder isn't the agent's own (someone else's, a shared one, or one with other files), or null if it is. */
  private notOwn(mode: number, uid: number): string | null {
    if (uid !== this.uid) return "it isn't yours";
    if (mode & 0o1000) return "it's a shared folder (sticky)";
    if (readdirSync(this.dir).some((name) => !SESSION_FILE.test(name))) return "it holds other files too";
    return null;
  }

  /** Removes the user's own session files (and half-written ones) not written to in `days` days. Never follows a link. */
  private sweep(days: number, now: number): number {
    if (days <= 0) return 0;
    let removed = 0;
    for (const name of readdirSync(this.dir)) {
      const match = SESSION_FILE.exec(name);
      if (!match) continue;
      const path = join(this.dir, name);
      try {
        const stat = lstatSync(path);
        if (!stat.isFile() || this.ownerOf(path) !== this.uid || now - stat.mtimeMs <= days * 86_400_000) continue;
        unlinkSync(path);
        if (!match[2]) removed++;
      } catch {
        // gone already, or not ours to remove
      }
    }
    return removed;
  }

  /** The sessions kept, the latest first, read from the head of each file. A file that isn't a session is passed over. */
  list(): SessionSummary[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    const sessions: SessionSummary[] = [];
    for (const name of names) {
      const match = SESSION_FILE.exec(name);
      if (!match || match[2]) continue;
      const summary = this.summary(match[1]!);
      if (summary) sessions.push(summary);
    }
    return sessions.sort((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id));
  }

  /** What comes before the history in a session's file: JSON.stringify escapes every quote in a string, so the first `,"history":` is the key. */
  private summary(id: string): SessionSummary | null {
    let head: string;
    try {
      const fd = openSync(join(this.dir, `${id}.json`), "r");
      try {
        const buffer = Buffer.alloc(64 * 1024);
        head = buffer.toString("utf8", 0, readSync(fd, buffer, 0, buffer.length, 0));
      } finally {
        closeSync(fd);
      }
    } catch {
      return null;
    }
    const end = head.indexOf(',"history":');
    if (end === -1) return null;
    let meta: Partial<StoredSession>;
    try {
      meta = JSON.parse(`${head.slice(0, end)}}`) as Partial<StoredSession>;
    } catch {
      return null;
    }
    if (meta.version !== 1 || meta.id !== id || typeof meta.cwd !== "string" || typeof meta.updated !== "string") return null;
    return { id, cwd: meta.cwd, updated: meta.updated, ...(typeof meta.title === "string" && meta.title ? { title: meta.title } : {}) };
  }

  /** Removes a session's file. False when there was none by that id. */
  delete(id: string): boolean {
    if (!isSessionId(id)) return false;
    try {
      unlinkSync(join(this.dir, `${id}.json`));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  /** Writes the session whole: a new file, readable by its owner only, renamed over the old one. */
  save(session: StoredSession): void {
    if (!isSessionId(session.id)) throw new Error(`not a session id: ${session.id}`);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = join(this.dir, `${session.id}.json`);
    const temp = `${path}.${process.pid}.tmp`;
    // In this order, whatever the caller's: session/list reads what comes before the history.
    const { version, id, cwd, mode, model, created, updated, title, usage, running, history, updates } = session;
    const ordered = {
      version,
      id,
      cwd,
      mode,
      ...(model !== undefined ? { model } : {}),
      created,
      updated,
      ...(title !== undefined ? { title } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(running ? { running } : {}),
      history,
      updates,
    };
    const fd = openSync(temp, "w", 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify(ordered));
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  }

  /** The session, or null when there's none by that id. A file that isn't one this agent wrote throws. */
  load(id: string): StoredSession | null {
    if (!isSessionId(id)) return null;
    let text: string;
    try {
      text = readFileSync(join(this.dir, `${id}.json`), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let session: StoredSession;
    try {
      session = JSON.parse(text) as StoredSession;
    } catch {
      throw new Error(`the file of session ${id} is damaged`);
    }
    const history = session?.history;
    if (
      session?.version !== 1 ||
      session.id !== id ||
      typeof session.cwd !== "string" ||
      !Array.isArray(session.updates) ||
      !Array.isArray(history?.messages) ||
      !Array.isArray(history.requests) ||
      !Array.isArray(history.plan)
    ) {
      throw new Error(`the file of session ${id} isn't one this agent wrote`);
    }
    return session;
  }
}
