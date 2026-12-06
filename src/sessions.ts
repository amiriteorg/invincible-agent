/**
 * ACP sessions kept on disk, so that a client can load one later (session/load): what the model needs to carry on,
 * and what the client was shown, to show it again. One file per session, readable by its owner only: it holds
 * command output and file contents, like a transcript.
 */
import { closeSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import type { SessionSnapshot } from "./agent/session.ts";
import type { PermissionMode } from "./config.ts";

export interface StoredSession {
  version: 1;
  id: string;
  /** The session's folder, its real path. */
  cwd: string;
  mode: PermissionMode;
  created: string;
  updated: string;
  history: SessionSnapshot;
  /** What the client was sent, in order, with streamed text joined, and the user's prompts. */
  updates: SessionUpdate[];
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

/** A session id as this agent hands them out (a UUID). Nothing else ever names a file. */
export const isSessionId = (id: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);

export class SessionStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** Writes the session whole: a new file, readable by its owner only, renamed over the old one. */
  save(session: StoredSession): void {
    if (!isSessionId(session.id)) throw new Error(`not a session id: ${session.id}`);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = join(this.dir, `${session.id}.json`);
    const temp = `${path}.${process.pid}.tmp`;
    const fd = openSync(temp, "w", 0o600);
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify(session));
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
    if (session?.version !== 1 || session.id !== id || typeof session.cwd !== "string" || !Array.isArray(session.updates) || !Array.isArray(history?.messages) || !Array.isArray(history.requests) || !Array.isArray(history.plan)) {
      throw new Error(`the file of session ${id} isn't one this agent wrote`);
    }
    return session;
  }
}
