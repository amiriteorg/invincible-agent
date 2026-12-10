/**
 * Reasoning settings: thinking on or off, effort, and a thinking budget (the older Claude models'). Left unset, the
 * endpoint's own default applies and nothing is sent.
 *
 * - Messages API: `thinking` ({type: "adaptive"} for Claude, {type: "enabled"} elsewhere, {type: "enabled",
 *   budget_tokens} with a budget, {type: "disabled"}, or {type: "between_tools"} on Claude Sonnet 5.5) and
 *   `output_config.effort`. DeepSeek's Anthropic endpoint takes the same; it ignores a budget.
 * - Chat Completions: `thinking: {type: "enabled" | "disabled"}` (DeepSeek's toggle) and `reasoning_effort`.
 *
 * What the current Claude models refuse (a budget on 4.7 and later, turning thinking off on the ones that always
 * think, an effort a model lacks) is a usage error here, before a model is called, rather than a 400 mid-run.
 */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface Reasoning {
  thinking: "on" | "off" | null;
  effort: Effort | null;
  /** {type: "enabled", budget_tokens}: implies thinking on. */
  budgetTokens: number | null;
}

export const NO_REASONING: Reasoning = { thinking: null, effort: null, budgetTokens: null };

/** What a Claude model takes, from its id. */
export interface ClaudeThinking {
  /** Thinks with {type: "adaptive"}; the older models think only with a budget. */
  adaptive: boolean;
  /** Takes {type: "enabled", budget_tokens}. */
  budget: boolean;
  /** How its thinking turns off, if it can. */
  off: "disabled" | "between_tools" | null;
  /** Thinking off goes only with effort high or below. */
  offUpToHigh: boolean;
  efforts: readonly Effort[];
}

const ALL = EFFORTS;
const UP_TO_MAX: readonly Effort[] = ["low", "medium", "high", "max"];
const UP_TO_HIGH: readonly Effort[] = ["low", "medium", "high"];
const modern = (off: ClaudeThinking["off"], offUpToHigh = false): ClaudeThinking => ({ adaptive: true, budget: false, off, offUpToHigh, efforts: ALL });
const older = (efforts: readonly Effort[] = []): ClaudeThinking => ({ adaptive: false, budget: true, off: "disabled", offUpToHigh: false, efforts });

/**
 * The Claude models this agent knows the thinking settings of, by id ("claude-opus-5-5", "claude-sonnet-4-20250514",
 * "claude-3-7-sonnet-…"). Null for any other model, newer Claude ones included: their settings are sent as given.
 */
export function claudeThinking(model: string): ClaudeThinking | null {
  if (/^claude-3[-.]/.test(model)) return older();
  const id = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model);
  if (!id) return null;
  const [family, major, minor] = [id[1]!, Number(id[2]), Number(id[3] ?? 0)];
  const version = `${major}.${minor}`;
  if (family === "fable" || family === "mythos") return major === 5 ? modern(null) : null;
  if (family === "opus") {
    if (version === "5.5") return modern(null);
    if (version === "5.0") return modern("disabled", true);
    if (version === "4.8" || version === "4.7") return modern("disabled");
    if (version === "4.6") return { ...modern("disabled"), budget: true, efforts: UP_TO_MAX };
    if (version === "4.5") return older(UP_TO_HIGH);
    return major === 4 ? older() : null;
  }
  if (family === "sonnet") {
    if (version === "5.5") return modern("between_tools", true);
    if (version === "5.0") return modern("disabled");
    if (version === "4.6") return { ...modern("disabled"), budget: true, efforts: UP_TO_MAX };
    return major === 4 ? older() : null;
  }
  if (version === "5.5") return modern("disabled", true);
  return major === 4 ? older() : null;
}

/**
 * Checks reasoning settings against the provider and model before any call. Throws an Error that says what to do
 * instead; returns notes for settings that are taken but do nothing.
 */
export function checkReasoning(r: Reasoning, provider: "openai" | "anthropic", model: string, host: string, maxOutputTokens: number): string[] {
  const notes: string[] = [];
  if (r.budgetTokens !== null) {
    if (provider === "openai") throw new Error("--thinking-budget is for the anthropic provider (the Messages API); Chat Completions endpoints take --effort.");
    if (r.thinking === "off") throw new Error("--thinking-budget goes with thinking on, not --thinking off.");
    if (r.budgetTokens < 1024) throw new Error(`--thinking-budget must be at least 1024 tokens, not ${r.budgetTokens}.`);
    if (r.budgetTokens >= maxOutputTokens)
      throw new Error(`--thinking-budget (${r.budgetTokens}) must be below the reply's max_tokens (${maxOutputTokens}): raise --max-output-tokens.`);
    if (/(^|\.)deepseek\.com$/.test(host))
      notes.push("DeepSeek's Anthropic API ignores a thinking budget (budget_tokens): --thinking-budget only turns thinking on there.");
  }
  if (provider !== "anthropic") return notes;
  const claude = claudeThinking(model);
  if (!claude) return notes;
  if (r.budgetTokens !== null && !claude.budget)
    throw new Error(`${model} doesn't take a thinking budget (budget_tokens): set --effort (${claude.efforts.join(", ")}) instead.`);
  if (r.thinking === "on" && r.budgetTokens === null && !claude.adaptive)
    throw new Error(`${model} thinks only with a budget: add --thinking-budget <tokens> (at least 1024).`);
  if (r.thinking === "off") {
    if (claude.off === null) throw new Error(`${model} always thinks: it can't be turned off. Lower --effort instead.`);
    if (claude.offUpToHigh && (r.effort === "xhigh" || r.effort === "max"))
      throw new Error(`With thinking off, ${model} takes effort up to high, not ${r.effort}.`);
  }
  if (r.effort !== null && !claude.efforts.includes(r.effort)) {
    throw new Error(
      claude.efforts.length ? `${model} takes --effort ${claude.efforts.join(", ")}, not ${r.effort}.` : `${model} doesn't take an effort setting.`,
    );
  }
  return notes;
}

/** The Messages API's fields for these settings. A budget stays below this request's max_tokens. */
export function anthropicReasoning(r: Reasoning, model: string, maxTokens: number): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (r.budgetTokens !== null) fields.thinking = { type: "enabled", budget_tokens: Math.max(1024, Math.min(r.budgetTokens, maxTokens - 1)) };
  else if (r.thinking === "on") fields.thinking = { type: model.startsWith("claude-") ? "adaptive" : "enabled" };
  else if (r.thinking === "off") fields.thinking = { type: claudeThinking(model)?.off === "between_tools" ? "between_tools" : "disabled" };
  if (r.effort !== null) fields.output_config = { effort: r.effort };
  return fields;
}

/** Chat Completions' fields for these settings: DeepSeek's thinking toggle, and reasoning_effort. */
export function openAIReasoning(r: Reasoning): Record<string, unknown> {
  return {
    ...(r.thinking !== null ? { thinking: { type: r.thinking === "on" ? "enabled" : "disabled" } } : {}),
    ...(r.effort !== null ? { reasoning_effort: r.effort } : {}),
  };
}

/** The settings as the start and final events (and so the transcript) record them: null where unset. */
export const reasoningRecord = (r: Reasoning): { thinking: "on" | "off" | null; effort: Effort | null; budget_tokens: number | null } => ({
  thinking: r.budgetTokens !== null ? "on" : r.thinking,
  effort: r.effort,
  budget_tokens: r.budgetTokens,
});
