/**
 * Model families and their profiles (src/providers/profiles.ts): a model's family by its id first, else by its
 * endpoint's host; a run's config carries its family's profile, and a switch of model switches it.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { configForModel, resolveConfig } from "../src/config.ts";
import { familyOf, profileFor } from "../src/providers/profiles.ts";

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

  it("give every family today's behaviour for now: a profile with its family and nothing else", () => {
    for (const [model, family] of [["claude-haiku-5-5", "anthropic"], ["gemini-4-neon", "gemini"], ["deepseek-flash", "deepseek"], ["qwen3-coder", "other"]] as const) {
      assert.deepEqual(profileFor(model, "http://127.0.0.1:9"), { family });
    }
  });

  it("follow the run's model: in its config, and after a switch of model", () => {
    const config = resolveConfig({ model: "deepseek-flash", provider: "openai", "base-url": "http://127.0.0.1:9" }, {});
    assert.equal(config.profile.family, "deepseek");
    assert.equal(configForModel(config, "gemini-4-neon", {}).profile.family, "gemini");
    assert.equal(configForModel(config, "deepseek-flash", {}).profile.family, "deepseek");
  });
});
