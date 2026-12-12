/**
 * The second held-out sample of SWE-bench Verified (bench/splits/swebv-heldout-2.json): drawn as the first was, by a
 * fixed seed, from the tasks the first sample left (its 100 and the 21 it excluded). It tests the improved agent, so
 * this checks the draw can be made again from the file alone, that it shares no task with the first sample, and that
 * its size is the one bench/plans/README.md pre-registers.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
const first = (): Heldout => JSON.parse(read("bench", "splits", "swebv-heldout.json")) as Heldout;
const second = (): Heldout => JSON.parse(read("bench", "splits", "swebv-heldout-2.json")) as Heldout;
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const dataset = (): string[] =>
  read("bench", "datasets", "swe-bench-verified.order")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));

describe("the second SWE-bench Verified held-out sample", () => {
  it("names the first sample's dataset, its own seed and that nobody reads its trials before the report", () => {
    const h = second();
    assert.deepEqual(Object.keys(h).sort(), ["about", "dataset", "date", "excluded", "sample", "seed"]);
    assert.deepEqual(h.dataset, first().dataset);
    assert.equal(h.date, "2026-12-12");
    assert.equal(h.seed.text, "swebv-heldout-2-2026-12-12");
    assert.equal(h.seed.sha256, sha256(h.seed.text));
    assert.match(h.seed.draw, new RegExp(`the ${h.sample.length} candidates with the smallest keys`));
    assert.match(h.about, new RegExp(`Nobody reads these ${h.sample.length} tasks' trials before the report`));
    assert.match(h.about, /none of them is ever mined or used for tuning/);
  });

  it("excludes all of the first sample and the tasks it excluded, and nothing else", () => {
    const h = second();
    const f = first();
    const used = [...f.sample, ...Object.keys(f.excluded)].sort();
    assert.equal(used.length, 121);
    assert.deepEqual(Object.keys(h.excluded).sort(), used);
    for (const [task, why] of Object.entries(h.excluded)) assert.ok(why.length && why.every((w) => w.trim()), `${task}: why`);
  });

  it("holds unique tasks of the dataset, sorted, none of them used by the first sample", () => {
    const h = second();
    const all = new Set(dataset());
    assert.equal(all.size, 500);
    assert.deepEqual(h.sample, [...new Set(h.sample)].sort(), "sorted, each once");
    assert.deepEqual(
      h.sample.filter((t) => !all.has(t)),
      [],
      "all in the dataset",
    );
    assert.deepEqual(
      h.sample.filter((t) => t in h.excluded),
      [],
      "disjoint from the first sample and its exclusions",
    );
  });

  it("is the draw its seed makes: the n candidates with the smallest sha256(seed + newline + task)", () => {
    const h = second();
    const excluded = new Set(Object.keys(h.excluded));
    const drawn = dataset()
      .filter((t) => !excluded.has(t))
      .map((t) => ({ t, key: sha256(`${h.seed.sha256}\n${t}`) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .slice(0, h.sample.length)
      .map((x) => x.t)
      .sort();
    assert.deepEqual(drawn, h.sample);
  });

  it("pre-registers the rule that picks the baselines' versions, not the versions", () => {
    const plan = read("bench", "plans", "README.md");
    const section = plan.slice(plan.indexOf("## swebv-heldout-2"));
    assert.match(section, /Claude Code and Droid:\*\* each at its latest stable release on the run's start date/);
    assert.match(section, /The first test's versions differ\.\*\* It ran Claude Code 2\.1\.337 and Droid 1\.28\.0/);
    assert.match(section, /never pooled/);
  });

  it("is the size the plan pre-registers", () => {
    const plan = read("bench", "plans", "README.md");
    const m = /\*\*The sample:\*\* (\d+) tasks/.exec(plan);
    assert.ok(m, "bench/plans/README.md states the sample's size");
    assert.equal(second().sample.length, Number(m[1]));
  });
});
