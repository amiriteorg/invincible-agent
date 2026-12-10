/**
 * The held-out sample of SWE-bench Verified (bench/splits/swebv-heldout.json): 100 tasks drawn by a fixed seed from the
 * dataset's 500, once the tasks anyone has looked at are taken out. "Best" rests on it, so this checks the draw can be
 * made again from the file alone, and that it holds none of the tasks it excludes.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ROOT } from "./helpers/run.ts";

interface Heldout {
  about: string;
  dataset: { name: string; harbor_dataset: string; version: string; tasks: number };
  date: string;
  seed: { text: string; sha256: string; draw: string };
  excluded: Record<string, string[]>;
  sample: string[];
}

const read = (...path: string[]): string => readFileSync(join(ROOT, ...path), "utf8");
const heldout = (): Heldout => JSON.parse(read("bench", "splits", "swebv-heldout.json")) as Heldout;
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
/** The dataset's 500 instance IDs, from the rig's pinned order. */
const dataset = (): string[] =>
  read("bench", "datasets", "swe-bench-verified.order")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

describe("the SWE-bench Verified held-out sample", () => {
  it("names the pinned dataset, its seed and its rule, and that nobody reads its trials before the report", () => {
    const h = heldout();
    assert.deepEqual(Object.keys(h).sort(), ["about", "dataset", "date", "excluded", "sample", "seed"]);
    const pin = JSON.parse(read("bench", "datasets", "swe-bench-verified.json")) as {
      benchmark: string;
      harbor_dataset: string;
      version: string;
      tasks: number;
    };
    assert.deepEqual(h.dataset, { name: pin.benchmark, harbor_dataset: pin.harbor_dataset, version: pin.version, tasks: pin.tasks });
    assert.match(h.dataset.version, /^sha256:[0-9a-f]{64}$/);
    assert.match(h.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(h.seed.text, "swebv-heldout-2026-12-10");
    assert.equal(h.seed.sha256, sha256(h.seed.text));
    assert.ok(h.seed.draw.trim());
    assert.match(h.about, /Nobody reads these 100 tasks' trials before the report/);
  });

  it("holds 100 unique tasks of the dataset, none of those it excludes", () => {
    const h = heldout();
    const all = dataset();
    assert.equal(all.length, 500);
    assert.equal(new Set(all).size, 500);
    assert.equal(h.sample.length, 100);
    assert.deepEqual(h.sample, [...new Set(h.sample)].sort(), "sorted, each once");
    assert.deepEqual(
      h.sample.filter((t) => !all.includes(t)),
      [],
      "all in the dataset",
    );
    const excluded = Object.keys(h.excluded);
    assert.deepEqual(
      excluded.filter((t) => !all.includes(t)),
      [],
      "exclusions are the dataset's tasks",
    );
    for (const [task, why] of Object.entries(h.excluded)) assert.ok(why.length && why.every((w) => w.trim()), `${task}: why`);
    assert.deepEqual(
      h.sample.filter((t) => excluded.includes(t)),
      [],
      "disjoint from the exclusions",
    );
  });

  it("is the draw its seed makes: the 100 candidates with the smallest sha256(seed + newline + task)", () => {
    const h = heldout();
    const excluded = new Set(Object.keys(h.excluded));
    const candidates = dataset().filter((t) => !excluded.has(t));
    const drawn = candidates
      .map((t) => ({ t, key: sha256(`${h.seed.sha256}\n${t}`) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .slice(0, 100)
      .map((x) => x.t)
      .sort();
    assert.deepEqual(drawn, h.sample);
  });

  it("excludes every task of the oracle runs", () => {
    const h = heldout();
    const files = readdirSync(join(ROOT, "bench", "results")).filter((f) => /^swebv-oracle-.*\.json$/.test(f));
    assert.ok(files.length > 0, "the oracle runs' records");
    // Harbor's task names: swe-bench/<instance id>.
    const oracle = new Set(
      files.flatMap((f) => (JSON.parse(read("bench", "results", f)) as { trials: { task: string }[] }).trials.map((t) => t.task.replace(/^swe-bench\//, ""))),
    );
    assert.ok(oracle.size > 0);
    assert.deepEqual(
      [...oracle].filter((t) => !(t in h.excluded)),
      [],
      "each oracle task is excluded",
    );
  });
});
