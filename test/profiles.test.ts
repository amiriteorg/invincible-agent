/**
 * Model families and their profiles (src/providers/profiles.ts): a model's family by its id first, else by its
 * endpoint's host; a run's config carries its family's profile, and a switch of model switches it.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { configForModel, reasoningFor, resolveConfig } from "../src/config.ts";
import { familyOf, profileFor, withProfile, type ModelProfile } from "../src/providers/profiles.ts";
import { NO_REASONING } from "../src/providers/reasoning.ts";

describe("model families", () => {
  it("go by the model's id first, then by the endpoint's host", () => {
    assert.equal(familyOf("claude-opus-5-5", "https://api.anthropic.com"), "anthropic");
    assert.equal(familyOf("models/gemini-4-neon", "https://generativelanguage.googleapis.com/v1beta/openai"), "gemini");
    assert.equal(familyOf("deepseek-flash", "https://api.deepseek.com"), "deepseek");
    assert.equal(familyOf("anthropic/claude-sonnet-5-5", "https://openrouter.ai/api/v1"), "anthropic", "a gateway serving Claude");
    assert.equal(familyOf("house-model", "https://api.deepseek.com"), "deepseek", "an unknown id at a known host");
    assert.equal(familyOf("house-model", "https://generativelanguage.googleapis.com/v1beta/openai"), "gemini");
    assert.equal(familyOf("gpt-oss-120b", "http://127.0.0.1:8080/v1"), "other");
    assert.equal(familyOf("m", "not a url"), "other");
  });

  it("give each family its normal reasoning settings: Claude effort high; DeepSeek, Gemini and others nothing (the endpoint's default)", () => {
    assert.deepEqual(profileFor("claude-opus-5-5", "https://api.anthropic.com"), {
      family: "anthropic",
      reasoning: { thinking: null, effort: "high", budgetTokens: null },
    });
    for (const [model, family] of [
      ["models/gemini-4-neon", "gemini"],
      ["deepseek-flash", "deepseek"],
      ["qwen3-coder", "other"],
    ] as const) {
      assert.deepEqual(profileFor(model, "http://127.0.0.1:9"), { family, reasoning: NO_REASONING });
    }
  });

  it("send the study's models their family's settings, under the run's flags", () => {
    const base = { provider: "anthropic", "base-url": "https://api.anthropic.com" } as const;
    assert.deepEqual(resolveConfig({ ...base, model: "claude-opus-5-5" }, {}).reasoning, { thinking: null, effort: "high", budgetTokens: null });
    assert.deepEqual(resolveConfig({ ...base, model: "claude-opus-5-5", effort: "low" }, {}).reasoning, { thinking: null, effort: "low", budgetTokens: null });
    // A Claude model that takes no effort setting gets none from its profile, and the run says so.
    const haiku = resolveConfig({ ...base, model: "claude-haiku-4-5" }, {});
    assert.deepEqual(haiku.reasoning, NO_REASONING);
    assert.ok(
      haiku.warnings.some((w) => /The anthropic profile's reasoning settings don't suit claude-haiku-4-5/.test(w)),
      haiku.warnings.join("\n"),
    );
    assert.deepEqual(resolveConfig({ model: "deepseek-flash", provider: "openai", "base-url": "https://api.deepseek.com" }, {}).reasoning, NO_REASONING);
    assert.deepEqual(
      resolveConfig({ model: "models/gemini-4-neon", provider: "openai", "base-url": "https://generativelanguage.googleapis.com/v1beta/openai" }, {}).reasoning,
      NO_REASONING,
    );
  });

  /** A family's profile with base reasoning settings, as a measured delta would give it. */
  const raised: ModelProfile = { family: "anthropic", reasoning: { thinking: null, effort: "high", budgetTokens: null } };

  it("take a profile's reasoning settings unless the run's flags set them, each flag its own field", () => {
    assert.deepEqual(withProfile(NO_REASONING, raised), { thinking: null, effort: "high", budgetTokens: null });
    assert.deepEqual(withProfile({ thinking: "on", effort: null, budgetTokens: null }, raised), { thinking: "on", effort: "high", budgetTokens: null });
    assert.deepEqual(withProfile({ thinking: null, effort: "low", budgetTokens: null }, raised), { thinking: null, effort: "low", budgetTokens: null });
  });

  it("send a profile's settings only where they suit the model, saying so when they don't; flags that don't suit it still fail", () => {
    const opus = reasoningFor(NO_REASONING, raised, "anthropic", "claude-opus-5-5", "api.anthropic.com", 128_000);
    assert.deepEqual(opus, { reasoning: { thinking: null, effort: "high", budgetTokens: null }, notes: [] });
    // Claude Haiku 4.5 takes no effort setting: the profile's is left out, and the run says so.
    const haiku = reasoningFor(NO_REASONING, raised, "anthropic", "claude-haiku-4-5", "api.anthropic.com", 64_000);
    assert.deepEqual(haiku.reasoning, NO_REASONING);
    assert.match(haiku.notes.join("\n"), /The anthropic profile's reasoning settings don't suit claude-haiku-4-5: they aren't sent/);
    // The run's own flags are checked as before.
    assert.throws(
      () => reasoningFor({ thinking: null, effort: "max", budgetTokens: null }, raised, "anthropic", "claude-haiku-4-5", "api.anthropic.com", 64_000),
      /doesn't take an effort setting|takes --effort/,
    );
  });

  it("follow the run's model: in its config, and after a switch of model", () => {
    const config = resolveConfig({ model: "deepseek-flash", provider: "openai", "base-url": "http://127.0.0.1:9" }, {});
    assert.equal(config.profile.family, "deepseek");
    assert.equal(configForModel(config, "gemini-4-neon", {}).profile.family, "gemini");
    assert.equal(configForModel(config, "deepseek-flash", {}).profile.family, "deepseek");
  });
});
