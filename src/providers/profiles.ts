/**
 * Model profiles: what Invincible-agent does differently for a model family (docs/cross-model.md, part B). A family's
 * profile holds its base reasoning settings; the run's flags (--thinking, --effort, --thinking-budget) override them,
 * each its own field. Tools, prompt and caching are the same for every family for now. A change for one family lands in
 * its profile here, measured by a trap A/B on that family's model, with the golden request it changes
 * (test/golden/requests).
 */
import { NO_REASONING, type Reasoning } from "./reasoning.ts";

/** The families measured: Anthropic's Claude, DeepSeek, Google's Gemini; any other model is "other". */
export type Family = "anthropic" | "deepseek" | "gemini" | "other";

export interface ModelProfile {
  family: Family;
  /**
   * The family's base reasoning settings, sent unless the run's flags set them: each flag overrides its own field.
   * Where they don't suit a model of the family (an effort it lacks), the run sends the flags' settings alone.
   */
  reasoning: Reasoning;
}

/**
 * Each family's normal settings (the cross-model study's, ruled 8 Dec 2026), pinned by test/golden/requests:
 * - Anthropic: effort high (output_config). Claude's current models think adaptively whatever is sent, and Opus 5.5's
 *   own default effort is medium, a level below what Anthropic advises for agentic coding.
 * - DeepSeek: nothing, as measured so far (the 6 Dec run and the repeats).
 * - Gemini: nothing. Gemini 4 can't stop reasoning, and Neon's default level is high.
 */
const PROFILES: Readonly<Record<Family, ModelProfile>> = {
  anthropic: { family: "anthropic", reasoning: { thinking: null, effort: "high", budgetTokens: null } },
  deepseek: { family: "deepseek", reasoning: NO_REASONING },
  gemini: { family: "gemini", reasoning: NO_REASONING },
  other: { family: "other", reasoning: NO_REASONING },
};

/** The run's reasoning settings: each one its flags give, else its profile's. */
export function withProfile(given: Reasoning, profile: ModelProfile): Reasoning {
  return {
    thinking: given.thinking ?? profile.reasoning.thinking,
    effort: given.effort ?? profile.reasoning.effort,
    budgetTokens: given.budgetTokens ?? profile.reasoning.budgetTokens,
  };
}

/** A model's family: by its id first (a gateway may serve any), else by its endpoint's host. */
export function familyOf(model: string, baseUrl: string): Family {
  const id = model.toLowerCase();
  if (/claude/.test(id)) return "anthropic";
  if (/gemini/.test(id)) return "gemini";
  if (/deepseek/.test(id)) return "deepseek";
  let host = "";
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    // no host to go by
  }
  if (/(^|\.)anthropic\.com$/.test(host)) return "anthropic";
  if (/(^|\.)generativelanguage\.googleapis\.com$/.test(host)) return "gemini";
  if (/(^|\.)deepseek\.com$/.test(host)) return "deepseek";
  return "other";
}

export function profileFor(model: string, baseUrl: string): ModelProfile {
  return PROFILES[familyOf(model, baseUrl)];
}
