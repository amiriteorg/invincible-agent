/**
 * Reasoning settings: what each Claude model takes, what is refused before a model is called, and how the settings
 * become each API's fields.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  anthropicReasoning,
  checkReasoning,
  claudeThinking,
  NO_REASONING,
  openAIReasoning,
  reasoningRecord,
  type Reasoning,
} from "../src/providers/reasoning.ts";

const r = (over: Partial<Reasoning>): Reasoning => ({ ...NO_REASONING, ...over });
const check = (over: Partial<Reasoning>, model: string, provider: "openai" | "anthropic" = "anthropic", host = "api.anthropic.com", max = 32_000): string[] =>
  checkReasoning(r(over), provider, model, host, max);

describe("reasoning settings", () => {
  it("know what each Claude model takes, and leave other models alone", () => {
    const shape = (model: string): string | null => {
      const c = claudeThinking(model);
      return (
        c &&
        `${c.adaptive ? "adaptive" : "budget-only"} budget:${c.budget} off:${c.off}${c.offUpToHigh ? "<=high" : ""} efforts:${c.efforts.join("/") || "none"}`
      );
    };
    assert.equal(shape("claude-fable-5-2"), "adaptive budget:false off:null efforts:low/medium/high/xhigh/max");
    assert.equal(shape("claude-opus-5-5"), "adaptive budget:false off:null efforts:low/medium/high/xhigh/max");
    assert.equal(shape("claude-opus-5"), "adaptive budget:false off:disabled<=high efforts:low/medium/high/xhigh/max");
    assert.equal(shape("claude-opus-4-8"), "adaptive budget:false off:disabled efforts:low/medium/high/xhigh/max");
    assert.equal(shape("claude-opus-4-6"), "adaptive budget:true off:disabled efforts:low/medium/high/max");
    assert.equal(shape("claude-opus-4-5-20251101"), "budget-only budget:true off:disabled efforts:low/medium/high");
    assert.equal(shape("claude-sonnet-5-5"), "adaptive budget:false off:between_tools<=high efforts:low/medium/high/xhigh/max");
    assert.equal(shape("claude-sonnet-4-6"), "adaptive budget:true off:disabled efforts:low/medium/high/max");
    assert.equal(shape("claude-sonnet-4-20250514"), "budget-only budget:true off:disabled efforts:none");
    assert.equal(shape("claude-haiku-5-5"), "adaptive budget:false off:disabled<=high efforts:low/medium/high/xhigh/max");
    assert.equal(shape("claude-haiku-4-5"), "budget-only budget:true off:disabled efforts:none");
    assert.equal(shape("claude-3-7-sonnet-20250219"), "budget-only budget:true off:disabled efforts:none");
    assert.equal(shape("claude-opus-6"), null, "a newer Claude: sent as given");
    assert.equal(shape("deepseek-flash"), null);
  });

  it("are refused before any call when the model would refuse them, saying what to do instead", () => {
    const refused = (over: Partial<Reasoning>, model: string, message: RegExp, provider: "openai" | "anthropic" = "anthropic", max?: number): void => {
      assert.throws(() => check(over, model, provider, "api.anthropic.com", max), message, `${model} ${JSON.stringify(over)}`);
    };
    refused(
      { budgetTokens: 4096 },
      "claude-opus-5-5",
      /claude-opus-5-5 doesn't take a thinking budget \(budget_tokens\): set --effort \(low, medium, high, xhigh, max\) instead/,
    );
    refused({ thinking: "on" }, "claude-haiku-4-5", /claude-haiku-4-5 thinks only with a budget: add --thinking-budget/);
    refused({ thinking: "off" }, "claude-opus-5-5", /claude-opus-5-5 always thinks: it can't be turned off\. Lower --effort instead/);
    refused({ thinking: "off" }, "claude-fable-5-2", /always thinks/);
    refused({ thinking: "off", effort: "max" }, "claude-opus-5", /With thinking off, claude-opus-5 takes effort up to high, not max/);
    refused({ thinking: "off", effort: "xhigh" }, "claude-sonnet-5-5", /takes effort up to high/);
    refused({ effort: "xhigh" }, "claude-sonnet-4-6", /claude-sonnet-4-6 takes --effort low, medium, high, max, not xhigh/);
    refused({ effort: "high" }, "claude-haiku-4-5", /claude-haiku-4-5 doesn't take an effort setting/);
    refused({ budgetTokens: 512 }, "claude-haiku-4-5", /at least 1024 tokens, not 512/);
    refused({ budgetTokens: 32_000 }, "claude-haiku-4-5", /must be below the reply's max_tokens \(32000\): raise --max-output-tokens/);
    refused({ budgetTokens: 4096, thinking: "off" }, "claude-haiku-4-5", /goes with thinking on, not --thinking off/);
    refused({ budgetTokens: 4096 }, "deepseek-flash", /is for the anthropic provider/, "openai");
  });

  it("are taken as given where they fit, with a note where they do nothing", () => {
    assert.deepEqual(check({ thinking: "on", effort: "max" }, "claude-opus-5-5"), []);
    assert.deepEqual(check({ thinking: "off", effort: "high" }, "claude-sonnet-5-5"), []);
    assert.deepEqual(check({ budgetTokens: 8000 }, "claude-haiku-4-5"), []);
    assert.deepEqual(check({ thinking: "off", effort: "xhigh" }, "claude-opus-4-8"), []);
    assert.deepEqual(check({ thinking: "off", effort: "max" }, "deepseek-flash", "openai", "api.deepseek.com"), []);
    assert.deepEqual(check({ thinking: "on", effort: "xhigh" }, "claude-opus-6"), [], "a newer Claude: the endpoint decides");
    assert.deepEqual(check({ budgetTokens: 4096 }, "deepseek-flash", "anthropic", "api.deepseek.com"), [
      "DeepSeek's Anthropic API ignores a thinking budget (budget_tokens): --thinking-budget only turns thinking on there.",
    ]);
  });

  it("become the Messages API's fields: adaptive for Claude, a budget below max_tokens, Sonnet 5.5's between_tools", () => {
    assert.deepEqual(anthropicReasoning(NO_REASONING, "claude-opus-5-5", 32_000), {}, "nothing sent when unset");
    assert.deepEqual(anthropicReasoning(r({ thinking: "on", effort: "high" }), "claude-opus-5-5", 32_000), {
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    });
    assert.deepEqual(anthropicReasoning(r({ thinking: "on" }), "deepseek-flash", 32_000), { thinking: { type: "enabled" } });
    assert.deepEqual(anthropicReasoning(r({ thinking: "off" }), "claude-sonnet-5-5", 32_000), { thinking: { type: "between_tools" } });
    assert.deepEqual(anthropicReasoning(r({ thinking: "off" }), "claude-opus-4-8", 32_000), { thinking: { type: "disabled" } });
    assert.deepEqual(anthropicReasoning(r({ budgetTokens: 8000 }), "claude-haiku-4-5", 32_000), { thinking: { type: "enabled", budget_tokens: 8000 } });
    assert.deepEqual(
      anthropicReasoning(r({ budgetTokens: 8000 }), "claude-haiku-4-5", 6000),
      { thinking: { type: "enabled", budget_tokens: 5999 } },
      "a request whose max_tokens was lowered",
    );
  });

  it("become Chat Completions' fields: DeepSeek's thinking toggle and reasoning_effort", () => {
    assert.deepEqual(openAIReasoning(NO_REASONING), {});
    assert.deepEqual(openAIReasoning(r({ thinking: "on", effort: "max" })), { thinking: { type: "enabled" }, reasoning_effort: "max" });
    assert.deepEqual(openAIReasoning(r({ thinking: "off" })), { thinking: { type: "disabled" } });
  });

  it("are recorded with null where unset, and a budget as thinking on", () => {
    assert.deepEqual(reasoningRecord(NO_REASONING), { thinking: null, effort: null, budget_tokens: null });
    assert.deepEqual(reasoningRecord(r({ budgetTokens: 4096, effort: "high" })), { thinking: "on", effort: "high", budget_tokens: 4096 });
  });
});
