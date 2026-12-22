/**
 * Which tasks' end-of-run note a change to `missingPaths` alters: every task's instruction through two versions of
 * src/agent/task-paths.ts, printed task by task with the paths each names that the other doesn't. A named-task A/B's
 * tasks are chosen with it before any run (bench/plans/README.md), from development tasks alone.
 *
 *   node bench/plans/note-diff.ts <base task-paths.ts> <after task-paths.ts> <tasks folder> [held-out task,...]
 *
 * The tasks folder holds <task>/instruction.md, at any depth (Harbor's cache keeps each under a hash). The held-out
 * tasks named are skipped before their file is read. Any top-level folder counts as existing, as in a task's container,
 * and no named path as made yet: the note as a run that made nothing would get it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const [baseFile, afterFile, dir, heldOut = ""] = process.argv.slice(2);
if (!baseFile || !afterFile || !dir) {
  console.error("usage: node bench/plans/note-diff.ts <base task-paths.ts> <after task-paths.ts> <tasks folder> [held-out,...]");
  process.exit(2);
}
const skip = new Set(heldOut.split(",").filter(Boolean));
const base = await import(baseFile);
const after = await import(afterFile);
const exists = (path: string): boolean => path.split("/").length === 2;

function* instructions(folder: string): Generator<string> {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) {
      if (skip.has(name)) continue;
      yield* instructions(path);
    } else if (name === "instruction.md") yield path;
  }
}

const rows = new Map<string, string>();
let read = 0;
for (const file of instructions(dir)) {
  const task = basename(dirname(file));
  if (skip.has(task) || rows.has(task)) continue;
  read += 1;
  const text = readFileSync(file, "utf8");
  const before: string[] = base.missingPaths(text, exists);
  const now: string[] = after.missingPaths(text, exists);
  const dropped = before.filter((p) => !now.includes(p));
  const added = now.filter((p) => !before.includes(p));
  if (dropped.length || added.length) rows.set(task, `${task}\tbase only: ${JSON.stringify(dropped)}\tafter only: ${JSON.stringify(added)}`);
}
for (const task of [...rows.keys()].sort()) console.log(rows.get(task));
console.log(`${read} tasks read, ${rows.size} whose note differs`);
