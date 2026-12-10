/**
 * Fields a provider sends with a tool call, or with its reply, beyond what IA reads (Gemini's thought signatures, in
 * `extra_content`) go back with that call unchanged in every later request: Gemini 4 refuses function calling (4xx)
 * without them. A reply without such fields is sent back exactly as before.
 */
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { openAIMessages, startFakeModel, type FakeModel, type RecordedRequest } from "./helpers/fake-model.ts";
import { expectExit, modelArgs, runCli, tempDir, testEnv } from "./helpers/run.ts";

type Sent = { role: string; content: unknown; tool_calls?: Record<string, unknown>[]; [k: string]: unknown };
const assistants = (r: RecordedRequest): Sent[] => openAIMessages(r).filter((m) => m.role === "assistant") as Sent[];

describe("tool calls' extra fields", () => {
  const fakes: FakeModel[] = [];
  const dir = tempDir();
  after(async () => {
    for (const f of fakes) await f.close();
    dir.cleanup();
  });

  it("go back with their call, and the reply's own beside its content, on every later request", async () => {
    const signature = { google: { thought_signature: "c2lnLTE=" } };
    const check = (r: RecordedRequest): void => {
      const a = assistants(r)[0]!;
      assert.deepEqual(a.tool_calls?.[0]?.extra_content, signature, "the first call carries its signature back");
      assert.equal(a.tool_calls?.[1]?.extra_content, undefined, "the second call had none, and gets none");
      assert.deepEqual((a.tool_calls?.[1]?.function as Record<string, unknown>)?.thought_signature, "fn-sig", "fields inside function go back too");
      assert.deepEqual(a.extra_content, { google: { thought_signature: "dGV4dA==" } }, "the reply's own field goes back on the message");
    };
    const fake = await startFakeModel("openai", [
      {
        extra: { extra_content: { google: { thought_signature: "dGV4dA==" } } },
        toolCalls: [
          { id: "call_a", name: "bash", arguments: { command: "echo one" }, extra: { extra_content: signature } },
          {
            id: "call_b",
            name: "bash",
            arguments: '{"command": "echo two"}',
            extra: { function: { name: "bash", arguments: "", thought_signature: "fn-sig" } },
          },
        ],
      },
      (r) => {
        check(r);
        return { toolCalls: [{ id: "call_c", name: "bash", arguments: { command: "echo three" } }] };
      },
      (r) => {
        check(r);
        return { text: "Done." };
      },
      (r) => {
        check(r);
        return { text: "Done." };
      },
    ]);
    fakes.push(fake);
    const run = await runCli(["-p", "Run three echoes.", "--cwd", dir.path, ...modelArgs(fake.url)], { env: testEnv({ FAKE_KEY: "k" }) });
    expectExit(run, 0, fake);
  });

  it("leave a reply without them as it was: calls with just an id, a type and a function", async () => {
    const fake = await startFakeModel("openai", [
      { toolCalls: [{ id: "call_a", name: "bash", arguments: { command: "echo one" } }] },
      (r) => {
        const a = assistants(r)[0]!;
        assert.deepEqual(Object.keys(a).sort(), ["content", "role", "tool_calls"]);
        assert.deepEqual(Object.keys(a.tool_calls![0]!).sort(), ["function", "id", "type"]);
        assert.deepEqual(Object.keys(a.tool_calls![0]!.function as object).sort(), ["arguments", "name"]);
        return { text: "Done." };
      },
      { text: "Done." },
    ]);
    fakes.push(fake);
    const run = await runCli(["-p", "Run an echo.", "--cwd", dir.path, ...modelArgs(fake.url)], { env: testEnv({ FAKE_KEY: "k" }) });
    expectExit(run, 0, fake);
  });
});
