/**
 * ACP sessions kept on disk for session/load: where, how they're written, and what is refused.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionStore, sessionsDir, type StoredSession } from "../src/sessions.ts";
import { tempDir } from "./helpers/run.ts";

const session = (id: string): StoredSession => ({
  version: 1,
  id,
  cwd: "/work",
  mode: "auto",
  created: "2026-12-06T03:00:00.000Z",
  updated: "2026-12-06T03:01:00.000Z",
  history: { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }], requests: ["hi"], plan: [] },
  updates: [{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } }],
});

describe("kept sessions", () => {
  it("live where INVINCIBLE_AGENT_SESSIONS says, else in the XDG state folder; nowhere for off", () => {
    assert.equal(sessionsDir({ INVINCIBLE_AGENT_SESSIONS: "off" }), null);
    assert.equal(sessionsDir({ INVINCIBLE_AGENT_SESSIONS: "/somewhere/sessions" }), "/somewhere/sessions");
    assert.equal(sessionsDir({ XDG_STATE_HOME: "/state" }), "/state/invincible-agent/sessions");
    assert.equal(sessionsDir({}), join(homedir(), ".local", "state", "invincible-agent", "sessions"));
  });

  it("are written whole, for their owner only, and read back as they were", () => {
    const dir = tempDir();
    try {
      const store = new SessionStore(join(dir.path, "deep", "sessions"));
      const id = randomUUID();
      store.save(session(id));
      store.save({ ...session(id), mode: "ask" });
      assert.deepEqual(store.load(id), { ...session(id), mode: "ask" });
      assert.deepEqual(readdirSync(store.dir), [`${id}.json`], "no temporary file left");
      assert.equal(statSync(join(store.dir, `${id}.json`)).mode & 0o777, 0o600);
      assert.equal(statSync(store.dir).mode & 0o777, 0o700);
    } finally {
      dir.cleanup();
    }
  });

  it("are named by their id only, and a damaged or foreign file is said to be one", () => {
    const dir = tempDir();
    try {
      const store = new SessionStore(dir.path);
      writeFileSync(join(dir.path, "secret.json"), JSON.stringify(session(randomUUID())));
      assert.equal(store.load("../secret"), null, "an id that isn't one never names a file");
      assert.equal(store.load("secret"), null);
      assert.equal(store.load(randomUUID()), null, "none by that id");
      assert.throws(() => store.save({ ...session(randomUUID()), id: "../escape" }), /not a session id/);
      const damaged = randomUUID();
      writeFileSync(join(dir.path, `${damaged}.json`), '{"version": 1, "id"');
      assert.throws(() => store.load(damaged), /the file of session .* is damaged/);
      const foreign = randomUUID();
      writeFileSync(join(dir.path, `${foreign}.json`), JSON.stringify({ ...session(foreign), version: 2 }));
      assert.throws(() => store.load(foreign), /isn't one this agent wrote/);
      const another = randomUUID();
      writeFileSync(join(dir.path, `${another}.json`), JSON.stringify(session(randomUUID())));
      assert.throws(() => store.load(another), /isn't one this agent wrote/, "a file under another session's id");
    } finally {
      dir.cleanup();
    }
  });
});
