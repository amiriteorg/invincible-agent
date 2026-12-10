/**
 * ACP sessions kept on disk for session/load: where, how they're written, and what is refused.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { keptUsage, page, SessionStore, sessionsDir, type StoredSession } from "../src/sessions.ts";
import { tempDir } from "./helpers/run.ts";

const session = (id: string): StoredSession => ({
  version: 1,
  id,
  cwd: "/work",
  mode: "auto",
  created: "2026-12-06T03:00:00.000Z",
  updated: "2026-12-06T03:01:00.000Z",
  history: {
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ],
    requests: ["hi"],
    plan: [],
  },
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

  it("keep their usage ahead of the history, and only a sound one is taken back", () => {
    const dir = tempDir();
    try {
      const store = new SessionStore(dir.path);
      const id = randomUUID();
      store.save({ ...session(id), usage: { used: 4010, costUsd: 0.00612 } });
      const text = readFileSync(join(dir.path, `${id}.json`), "utf8");
      assert.ok(text.indexOf('"usage"') < text.indexOf('"history"'), "in the head, which a list reads");
      const kept = store.load(id)!;
      assert.deepEqual(keptUsage(kept), { used: 4010, costUsd: 0.00612 });
      assert.deepEqual(keptUsage({ ...kept, usage: { used: 10, costUsd: null } }), { used: 10, costUsd: null }, "a cost that wasn't known stays unknown");
      assert.equal(keptUsage(session(id)), null, "a file from before usage was kept has none");
      const request = {
        model: "deepseek-flash",
        at: "2026-12-06T19:00:00.000Z",
        input_tokens: 600,
        cache_read_tokens: 400,
        cache_write_tokens: 0,
        output_tokens: 100,
        reasoning_tokens: 0,
        cost_usd: 0.001,
      };
      assert.deepEqual(
        keptUsage({ ...kept, usage: { used: 1100, costUsd: 0.001, requests: [request] } }),
        { used: 1100, costUsd: 0.001, requests: [request] },
        "each request's usage, kept",
      );
      assert.deepEqual(
        keptUsage({ ...kept, usage: { used: 1100, costUsd: 0.001, requests: [{ ...request, output_tokens: -1 }] } }),
        { used: 1100, costUsd: 0.001 },
        "a damaged list of requests is dropped, the totals kept",
      );
      for (const damaged of [
        { ...request, model: "" },
        { ...request, at: "yesterday-ish" },
      ]) {
        assert.deepEqual(
          keptUsage({ ...kept, usage: { used: 1100, costUsd: 0.001, requests: [damaged] } }),
          { used: 1100, costUsd: 0.001 },
          JSON.stringify(damaged),
        );
      }
      for (const usage of [{ used: "10", costUsd: 0 }, { used: -1, costUsd: 0 }, { used: 10, costUsd: -1 }, { used: 10, costUsd: "1" }, { used: 10 }, null]) {
        assert.equal(keptUsage({ ...kept, usage } as unknown as StoredSession), null, JSON.stringify(usage));
      }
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

describe("kept sessions, looked after", () => {
  const DAY = 86_400_000;
  const age = (path: string, days: number): void => {
    const when = (Date.now() - days * DAY) / 1000;
    utimesSync(path, when, when);
  };

  it("are listed the latest first, with their first request as a title, reading only the head of each file", () => {
    const dir = tempDir();
    try {
      const store = new SessionStore(dir.path);
      const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
      store.save({ ...session(a), updated: "2026-12-06T01:00:00.000Z", title: "Fix the build" });
      store.save({ ...session(b), cwd: "/other", updated: "2026-12-06T03:00:00.000Z" });
      // A head that parses, and a history that doesn't: listed, but it won't load.
      writeFileSync(
        join(dir.path, `${c}.json`),
        `{"version":1,"id":"${c}","cwd":"/work \\"quoted\\"","mode":"auto","created":"x","updated":"2026-12-06T02:00:00.000Z","title":"t","history":{damaged`,
      );
      writeFileSync(join(dir.path, `${randomUUID()}.json`), "not a session");
      writeFileSync(join(dir.path, "notes.txt"), "not a session either");
      assert.deepEqual(store.list(), [
        { id: b, cwd: "/other", updated: "2026-12-06T03:00:00.000Z" },
        { id: c, cwd: '/work "quoted"', updated: "2026-12-06T02:00:00.000Z", title: "t" },
        { id: a, cwd: "/work", updated: "2026-12-06T01:00:00.000Z", title: "Fix the build" },
      ]);
      assert.throws(() => store.load(c), /damaged/);
    } finally {
      dir.cleanup();
    }
  });

  it("come a page at a time, with a cursor only this agent makes", () => {
    const items = [1, 2, 3, 4, 5];
    const first = page(items, null, 2);
    assert.deepEqual(first.items, [1, 2]);
    const second = page(items, first.next, 2);
    assert.deepEqual(second.items, [3, 4]);
    const last = page(items, second.next, 2);
    assert.deepEqual(last, { items: [5], next: null });
    assert.deepEqual(page(items, null, 10), { items, next: null });
    assert.throws(() => page(items, "not-a-cursor", 2), /not a cursor this agent gave/);
  });

  it("are deleted by their id only", () => {
    const dir = tempDir();
    try {
      const store = new SessionStore(dir.path);
      const id = randomUUID();
      store.save(session(id));
      assert.equal(store.delete(id), true);
      assert.equal(store.delete(id), false, "none left to delete");
      writeFileSync(join(dir.path, "keep.json"), "{}");
      assert.equal(store.delete("../keep"), false, "an id that isn't one never names a file");
      assert.deepEqual(readdirSync(dir.path), ["keep.json"]);
    } finally {
      dir.cleanup();
    }
  });

  it("not written to in the days kept are removed at start, links left alone; 0 keeps them all", () => {
    const dir = tempDir();
    try {
      const store = new SessionStore(join(dir.path, "sessions"));
      const [old, recent, outside] = [randomUUID(), randomUUID(), randomUUID()];
      store.save(session(old));
      store.save(session(recent));
      age(join(store.dir, `${old}.json`), 31);
      age(join(store.dir, `${recent}.json`), 29);
      const half = join(store.dir, `${randomUUID()}.json.4242.tmp`);
      writeFileSync(half, "{");
      age(half, 31);
      const target = join(dir.path, "target.json");
      writeFileSync(target, "not to be touched");
      age(target, 400);
      symlinkSync(target, join(store.dir, `${outside}.json`));
      assert.equal(store.prepare(0).removed, 0, "0 keeps them all");
      const { removed } = store.prepare(30);
      assert.equal(removed, 1);
      assert.deepEqual(readdirSync(store.dir).sort(), [`${outside}.json`, `${recent}.json`].sort());
      assert.equal(readFileSync(target, "utf8"), "not to be touched");
    } finally {
      dir.cleanup();
    }
  });

  it("are removed only from a folder that is the agent's own, and it says why not", () => {
    const dir = tempDir();
    try {
      const old = (folder: string): string => {
        const store = new SessionStore(folder);
        const id = randomUUID();
        store.save(session(id));
        age(join(folder, `${id}.json`), 31);
        return `${id}.json`;
      };
      // A folder with someone's other files: as root with INVINCIBLE_AGENT_SESSIONS=/tmp, it could be anyone's.
      const mixed = join(dir.path, "mixed");
      const kept = old(mixed);
      writeFileSync(join(mixed, "README"), "someone else's");
      age(join(mixed, "README"), 400);
      assert.deepEqual(new SessionStore(mixed).prepare(30), {
        removed: 0,
        warning: `the sessions folder ${mixed} isn't the agent's own (it holds other files too): no session is removed from it when old.`,
      });
      assert.deepEqual(readdirSync(mixed).sort(), ["README", kept].sort());
      // A folder of another user's (the agent's uid as another number).
      const theirs = join(dir.path, "theirs");
      const theirsKept = old(theirs);
      const asSomeoneElse = new SessionStore(theirs, (process.getuid?.() ?? 0) + 1);
      assert.match(asSomeoneElse.prepare(30).warning ?? "", /isn't the agent's own \(it isn't yours\)/);
      assert.deepEqual(readdirSync(theirs), [theirsKept]);
      assert.equal(new SessionStore(theirs).prepare(0).warning, null, "nothing to say when nothing would be removed");
      // In the agent's own folder, an old file someone else owns (a stub owner: only root can make one) stays.
      const own = join(dir.path, "own");
      const [mine, someone] = [old(own), old(own)];
      const uid = process.getuid?.() ?? 0;
      const store = new SessionStore(own, uid, (path) => (path.endsWith(someone) ? uid + 1 : uid));
      assert.deepEqual(store.prepare(30), { removed: 1, warning: null });
      assert.deepEqual(readdirSync(own), [someone], `${mine}, the user's own, was removed; someone else's wasn't`);
    } finally {
      dir.cleanup();
    }
  });

  it("are in a folder tightened to 0700 when it is the agent's own, and left as it is otherwise", () => {
    const dir = tempDir();
    try {
      const own = join(dir.path, "own");
      new SessionStore(own).save(session(randomUUID()));
      chmodSync(own, 0o755);
      assert.equal(new SessionStore(own).prepare(30).warning, null);
      assert.equal(statSync(own).mode & 0o777, 0o700, "an existing folder of its own is tightened");

      const mixed = join(dir.path, "mixed");
      mkdirSync(mixed);
      writeFileSync(join(mixed, "notes.txt"), "someone else's");
      chmodSync(mixed, 0o755);
      assert.match(new SessionStore(mixed).prepare(30).warning ?? "", /open to others \(mode 755\), and was left so: it holds other files too/);
      assert.equal(statSync(mixed).mode & 0o777, 0o755);

      const shared = join(dir.path, "shared");
      mkdirSync(shared);
      chmodSync(shared, 0o1777);
      assert.match(new SessionStore(shared).prepare(30).warning ?? "", /was left so: it's a shared folder \(sticky\)/);
      assert.equal(statSync(shared).mode & 0o7777, 0o1777, "a folder like /tmp keeps its mode");

      assert.deepEqual(new SessionStore(join(dir.path, "none")).prepare(30), { removed: 0, warning: null }, "nothing to do without a folder");
    } finally {
      dir.cleanup();
    }
  });
});
