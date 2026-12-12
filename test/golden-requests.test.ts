/**
 * The first request IA sends for each measured family, pinned: DeepSeek and Gemini on Chat Completions, Claude on
 * Messages. A change to what a family gets (a profile's delta, a new tool, a reasoning field, a cache mark) shows here as
 * a diff to the golden file, made on purpose. The system prompt and the tools' descriptions and schemas are pinned by
 * hash (the machine's own lines in the prompt's Environment section first made the same everywhere), everything else
 * as sent. UPDATE_GOLDEN=1 rewrites the files.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { startFakeModel, type FakeModel, type RecordedRequest } from "./helpers/fake-model.ts";
import { expectExit, ROOT, runCli, tempDir, testEnv } from "./helpers/run.ts";

const GOLDEN = join(ROOT, "test", "golden", "requests");
const sha = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;

/** The prompt with the machine's own Environment lines made the same everywhere. */
const machineFree = (prompt: string): string =>
  prompt
    .replace(/^- Working directory: .*$/m, "- Working directory: <cwd>")
    .replace(/^- Platform: .*$/m, "- Platform: <platform>")
    .replace(/^- Shell: .*$/m, "- Shell: <shell>")
    .replace(/^- CPUs: .*$/m, "- CPUs: <cpus>")
    .replace(/^- Memory: .*\n/m, "")
    .replace(/^- Date: .*$/m, "- Date: <date>")
    .replace(/^- Git repository: .*$/m, "- Git repository: <git>");

/** Objects with their keys sorted, so a golden file's order is stable. */
const sorted = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, x]) => [k, sorted(x)]),
        )
      : v;

function pinned(r: RecordedRequest): unknown {
  const body = structuredClone(r.body) as Record<string, unknown>;
  // Chat Completions: the system prompt is the first message; Messages: the `system` blocks.
  const messages = (body.messages ?? []) as Record<string, unknown>[];
  for (const m of messages) if (m.role === "system" && typeof m.content === "string") m.content = sha(machineFree(m.content));
  if (Array.isArray(body.system)) for (const b of body.system as Record<string, unknown>[]) if (typeof b.text === "string") b.text = sha(machineFree(b.text));
  for (const t of (body.tools ?? []) as Record<string, unknown>[]) {
    const f = (t.function ?? t) as Record<string, unknown>;
    if (typeof f.description === "string") f.description = sha(f.description);
    for (const k of ["parameters", "input_schema"]) if (f[k] !== undefined) f[k] = sha(JSON.stringify(f[k]));
  }
  const keep = ["content-type", "accept", "anthropic-version", "anthropic-beta"];
  const headers: Record<string, unknown> = Object.fromEntries(keep.filter((h) => r.headers[h] !== undefined).map((h) => [h, r.headers[h]]));
  for (const h of ["authorization", "x-api-key"]) if (r.headers[h] !== undefined) headers[h] = "<key>";
  return sorted({ path: r.path, headers, body });
}

/**
 * The study's own models (docs/cross-model.md): each family's golden file pins what that model is sent. And DeepSeek with
 * its thinking switched off (INVINCIBLE_AGENT_THINKING=off) or its reasoning effort at low (INVINCIBLE_AGENT_EFFORT=low),
 * fields the metering proxy takes because a golden file carries them (bench/meter).
 */
const CASES: { family: string; file?: string; style: "openai" | "anthropic"; model: string; env?: Record<string, string> }[] = [
  { family: "deepseek", style: "openai", model: "deepseek-flash" },
  { family: "deepseek", file: "deepseek-thinking-off", style: "openai", model: "deepseek-flash", env: { INVINCIBLE_AGENT_THINKING: "off" } },
  { family: "deepseek", file: "deepseek-effort-low", style: "openai", model: "deepseek-flash", env: { INVINCIBLE_AGENT_EFFORT: "low" } },
  { family: "gemini", style: "openai", model: "models/gemini-4-neon" },
  { family: "anthropic", style: "anthropic", model: "claude-opus-5-5" },
];

describe("the first request for each family", () => {
  const fakes: FakeModel[] = [];
  const dir = tempDir();
  after(async () => {
    for (const f of fakes) await f.close();
    dir.cleanup();
  });

  for (const c of CASES) {
    const name = c.file ?? c.family;
    it(`${name} (${c.model}): as the golden file pins it`, async () => {
      const fake = await startFakeModel(c.style, [{ text: "Done." }, { text: "Done." }]);
      fakes.push(fake);
      const run = await runCli(
        ["-p", "Say done.", "--cwd", dir.path, "--provider", c.style, "--base-url", fake.url, "--model", c.model, "--api-key-env", "FAKE_KEY", "--json"],
        { env: testEnv({ FAKE_KEY: "k", ...c.env }) },
      );
      expectExit(run, 0, fake);
      const start = run.stdout
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as { type: string; family?: string })
        .find((e) => e.type === "start");
      assert.equal(start?.family, c.family, "the run names the family whose profile it uses");
      const got = `${JSON.stringify(pinned(fake.requests[0]!), null, 1)}\n`;
      const file = join(GOLDEN, `${name}.json`);
      if (process.env.UPDATE_GOLDEN === "1" || !existsSync(file)) {
        mkdirSync(GOLDEN, { recursive: true });
        writeFileSync(file, got);
        if (process.env.UPDATE_GOLDEN !== "1") assert.fail(`${file} didn't exist: written now; check it in`);
        return;
      }
      assert.equal(got, readFileSync(file, "utf8"), `the first request for ${name} changed: if on purpose, UPDATE_GOLDEN=1 rewrites ${file}`);
    });
  }
});
