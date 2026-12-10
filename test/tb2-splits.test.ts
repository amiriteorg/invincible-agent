/**
 * The head-to-head's task splits for Terminal-Bench 2.0 (bench/splits/tb2-2.0.json), fixed before any head-to-head
 * result so that no split can be chosen after the fact. This checks they are consistent with each other, with the rig's
 * dataset manifest (bench/datasets/registry.json, 89 tasks at one commit) and its task order, and with the 9 Dec
 * batches' list (bench/plans/heldout-donegate.sh). Which tasks are dev is the file's record, cited in dev_where.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ROOT } from "./helpers/run.ts";

interface Splits {
  about: string;
  dataset: { name: string; version: string; commit: string };
  date: string;
  dev: string[];
  selected: string[];
  heldout: string[];
  untouched: string[];
  dev_where: Record<string, string[]>;
}

const read = (...path: string[]): string => readFileSync(join(ROOT, ...path), "utf8");
const splits = (): Splits => JSON.parse(read("bench", "splits", "tb2-2.0.json")) as Splits;

/** The 89 tasks of the manifest's terminal-bench 2.0, and the one commit they are pinned to. */
function manifest(): { names: string[]; commit: string } {
  const registry = JSON.parse(read("bench", "datasets", "registry.json")) as {
    name: string;
    version: string;
    tasks: { name: string; git_commit_id: string }[];
  }[];
  const tb2 = registry.find((d) => d.name === "terminal-bench" && d.version === "2.0");
  assert.ok(tb2, "the manifest has terminal-bench 2.0");
  const commits = [...new Set(tb2.tasks.map((t) => t.git_commit_id))];
  assert.equal(commits.length, 1, "its tasks are pinned to one commit");
  return { names: tb2.tasks.map((t) => t.name).sort(), commit: commits[0]! };
}

const sorted = (xs: Iterable<string>): string[] => [...xs].sort();
const minus = (a: string[], b: string[]): string[] => a.filter((x) => !b.includes(x));

describe("the TB2 task splits", () => {
  it("are the four lists and their record, for the manifest's dataset at its commit", () => {
    const s = splits();
    assert.deepEqual(Object.keys(s).sort(), ["about", "dataset", "date", "dev", "dev_where", "heldout", "selected", "untouched"]);
    const { names, commit } = manifest();
    assert.equal(names.length, 89);
    assert.deepEqual(s.dataset, { name: "terminal-bench", version: "2.0", commit });
    assert.match(s.dataset.commit, /^[0-9a-f]{40}$/);
    assert.match(s.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(s.about.trim());
    // The rig's task order holds the same 89.
    const order = read("bench", "datasets", "terminal-bench-2.0.order")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    assert.deepEqual(sorted(order), names);
    for (const key of ["dev", "selected", "heldout", "untouched"] as const) {
      const list = s[key];
      assert.ok(Array.isArray(list) && list.every((x) => typeof x === "string"), `${key}: task names`);
      assert.deepEqual(list, sorted(new Set(list)), `${key}: sorted, each once`);
      assert.deepEqual(minus(list, names), [], `${key}: only the dataset's tasks`);
    }
  });

  it("split the 89 into dev and heldout, with selected inside heldout and untouched the rest of it", () => {
    const s = splits();
    const { names } = manifest();
    assert.deepEqual(
      s.dev.filter((t) => s.heldout.includes(t)),
      [],
      "dev and heldout are disjoint",
    );
    assert.deepEqual(sorted([...s.dev, ...s.heldout]), names, "together, every task");
    assert.deepEqual(minus(s.selected, s.heldout), [], "every selected task is held out");
    assert.deepEqual(s.untouched, sorted(minus(s.heldout, s.selected)), "untouched is heldout minus selected");
    assert.deepEqual(
      s.untouched.filter((t) => s.selected.includes(t)),
      [],
    );
  });

  it("say where each dev task was read, and account for each of the 9 Dec batches' tasks", () => {
    const s = splits();
    assert.deepEqual(Object.keys(s.dev_where).sort(), s.dev, "dev_where names exactly the dev tasks");
    for (const [task, where] of Object.entries(s.dev_where)) {
      assert.ok(Array.isArray(where) && where.length > 0 && where.every((w) => typeof w === "string" && w.trim()), `${task}: where it was read`);
    }
    // The 9 Dec batches' tasks: each is selected (held out) or dev, and selected holds no other.
    const plan = /^TASKS=\(([^)]*)\)/m.exec(read("bench", "plans", "heldout-donegate.sh"));
    assert.ok(plan, "the plan's TASKS");
    const nineDec = sorted(plan[1]!.split(/\s+/).filter(Boolean));
    assert.equal(nineDec.length, 15);
    assert.deepEqual(minus(s.selected, nineDec), [], "selected: only the 9 Dec tasks");
    assert.deepEqual(minus(nineDec, [...s.selected, ...s.dev]), [], "each 9 Dec task is selected or dev");
    // Those that are dev are named in about, so a reader of the 9 Dec numbers sees which weren't held out.
    for (const task of minus(nineDec, s.selected)) assert.ok(new RegExp(`(?<![\\w-])${task}(?![\\w-])`).test(s.about), `about names ${task}`);
  });
});
