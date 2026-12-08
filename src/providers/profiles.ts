/**
 * Model profiles: what Invincible-agent does differently for a model family (docs/cross-model.md, part B). Every
 * family's profile is empty for now, so every model gets today's behaviour: the same tools and prompt, reasoning as
 * reasoning.ts sets it, caching as each provider does it. A change for one family lands in its profile here, measured
 * by a trap A/B on that family's model, with the golden request it changes (test/golden/requests).
 */

/** The families measured: Anthropic's Claude, DeepSeek, Google's Gemini; any other model is "other". */
export type Family = "anthropic" | "deepseek" | "gemini" | "other";

export interface ModelProfile {
  family: Family;
}

const PROFILES: Readonly<Record<Family, ModelProfile>> = {
  anthropic: { family: "anthropic" },
  deepseek: { family: "deepseek" },
  gemini: { family: "gemini" },
  other: { family: "other" },
};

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
