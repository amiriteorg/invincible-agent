/**
 * Options from the command line and the environment, checked. Anything wrong here is a usage error (exit code 2),
 * found before a model is called.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { readMcpConfigs, type McpServerConfig } from "./mcp/config.ts";
import { modelInfo, type Price } from "./providers/models.ts";
import { profileFor, withProfile, type ModelProfile } from "./providers/profiles.ts";
import { readKeyFile, subscriptionCredential } from "./providers/credentials.ts";

export { subscriptionCredential };
import { checkReasoning, EFFORTS, type Effort, type Reasoning } from "./providers/reasoning.ts";
import { DEFAULT_RETRY, type RetryPolicy } from "./providers/retry.ts";
import { readRoutes, SMART, type RouteSpec } from "./routes.ts";
import { sessionsDir } from "./sessions.ts";
import { historyCopiesDir } from "./tools/history-copy.ts";

export class UsageError extends Error {}

/** "plan": only reading runs; the agent plans until the user switches the mode (ACP). */
export type PermissionMode = "auto" | "ask" | "accept-edits" | "plan";

export interface AgentConfig {
  provider: "openai" | "anthropic";
  model: string;
  baseUrl: string;
  /** What IA does differently for the model's family (empty for every family so far: today's behaviour). */
  profile: ModelProfile;
  /** The variable the key came from (it is hidden from the shell), or null without one: no key, or a key file. */
  apiKeyEnv: string | null;
  apiKey: string | undefined;
  /** A file whose contents are the key, read at each model request (--api-key-file), or null. */
  apiKeyFile: string | null;
  cwd: string;
  maxTurns: number;
  timeoutS: number | null;
  /** The run's spend ceiling in USD (--max-budget-usd), for headless runs; null for none. */
  maxBudgetUsd: number | null;
  allowOutside: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  /**
   * What --context-window and --max-output-tokens gave, which hold for every model (null where the model's own apply),
   * and what the reasoning flags gave, over each model's profile.
   */
  given: { contextWindow: number | null; maxOutputTokens: number | null; reasoning: Reasoning };
  /** The models an ACP client may switch the session to (--models), the configured one first; not with `routes`. */
  models: string[];
  /**
   * The person's models, each with its own endpoint and key (INVINCIBLE_AGENT_ROUTES), in smart routing's order: the
   * everyday one first. Empty without that variable.
   */
  routes: ModelRoute[];
  /** What a run starts with: a route's id, or "auto" for smart routing. Null without routes. */
  choice: string | null;
  temperature: number | undefined;
  /** Thinking, effort and a thinking budget: the flags' over the profile's (reasoningFor). What's unset isn't sent. */
  reasoning: Reasoning;
  price: Price | null;
  priceSource: "table" | "env" | "none";
  bashTimeoutS: number;
  /** Ask once, before a headless run that used tools finishes, for a check of the result as the task's checker will make it. */
  finalCheck: boolean;
  /** Parse a file write, edit or apply_patch changed, and say when it doesn't parse (INVINCIBLE_AGENT_SYNTAX_CHECK). */
  syntaxCheck: boolean;
  /** Read the project's instruction files (AGENTS.md, CLAUDE.md) into the system prompt (INVINCIBLE_AGENT_INSTRUCTIONS). */
  instructions: boolean;
  /** Mask credentials in what tools return (INVINCIBLE_AGENT_MASK_SECRETS); null: the mode's default, on in ACP, off headless. */
  maskSecrets: boolean | null;
  /** ACP: take MCP servers a client offers over the connection itself (--mcp-over-acp, INVINCIBLE_AGENT_MCP_OVER_ACP). */
  mcpOverAcp: boolean;
  /** The read tool shows the model images: on for models known to take them in tool results, or as INVINCIBLE_AGENT_IMAGES says. */
  images: boolean;
  retry: RetryPolicy;
  idleTimeoutMs: number;
  json: boolean;
  transcript: string | undefined;
  mode: PermissionMode;
  /** A note for the person running it (no key found, say). */
  warnings: string[];
  /**
   * Settings a session needs that aren't set, by variable (ACP only, with allowUnset): the model, or the base URL the
   * model needs. While any is, the model and base URL are stand-ins that are never sent. Absent or empty: none.
   */
  unset?: string[];
  /** Variables kept out of the shell's environment: the key's own, and every key variable the provider table knows. */
  hiddenEnv: string[];
  /** Variables passed through to the shell even so (--pass-env). */
  passEnv: string[];
  /** MCP servers for a headless run (--mcp-config). */
  mcpServers: McpServerConfig[];
  /** Commands refused in every mode (INVINCIBLE_AGENT_BLOCK): each rule the words a command starts with. */
  blockRules: string[][];
  /** Where ACP sessions are kept for session/load (INVINCIBLE_AGENT_SESSIONS), or null for none. */
  sessionsDir: string | null;
  /** Kept sessions not written to in this many days are removed when ACP starts; 0 keeps them all. */
  sessionsKeepDays: number;
  /** Where a headless run keeps a copy of the git history it could lose (INVINCIBLE_AGENT_HISTORY_COPIES), or null for none. */
  historyCopiesDir: string | null;
}

export interface ModelRoute {
  id: string;
  /** The endpoint's name for a person. */
  name: string;
  /** The configuration on this route: its model, endpoint, key, price and window; the rest is every route's. */
  config: AgentConfig;
}

export interface CliValues {
  model?: string | undefined;
  provider?: string | undefined;
  "base-url"?: string | undefined;
  "api-key-env"?: string | undefined;
  "api-key-file"?: string | undefined;
  cwd?: string | undefined;
  "max-turns"?: string | undefined;
  timeout?: string | undefined;
  "max-budget-usd"?: string | undefined;
  "allow-outside"?: boolean | undefined;
  "mcp-over-acp"?: boolean | undefined;
  "context-window"?: string | undefined;
  "max-output-tokens"?: string | undefined;
  models?: string | undefined;
  temperature?: string | undefined;
  thinking?: string | undefined;
  effort?: string | undefined;
  "thinking-budget"?: string | undefined;
  json?: boolean | undefined;
  transcript?: string | undefined;
  mode?: string | undefined;
  "pass-env"?: string[] | undefined;
  "mcp-config"?: string[] | undefined;
}

/** Where a key for a known host is usually kept, when no --api-key-env is given. */
const HOST_KEYS: [RegExp, string][] = [
  [/(^|\.)deepseek\.com$/, "DEEPSEEK_API_KEY"],
  [/(^|\.)openrouter\.ai$/, "OPENROUTER_API_KEY"],
  [/(^|\.)moonshot\.(ai|cn)$/, "MOONSHOT_API_KEY"],
  [/(^|\.)(z\.ai|bigmodel\.cn)$/, "ZAI_API_KEY"],
  [/dashscope/, "DASHSCOPE_API_KEY"],
  [/(^|\.)opencode\.ai$/, "OPENCODE_API_KEY"],
  [/(^|\.)anthropic\.com$/, "ANTHROPIC_API_KEY"],
  [/(^|\.)together\.(xyz|ai)$/, "TOGETHER_API_KEY"],
  [/(^|\.)fireworks\.ai$/, "FIREWORKS_API_KEY"],
  [/(^|\.)groq\.com$/, "GROQ_API_KEY"],
  [/(^|\.)generativelanguage\.googleapis\.com$/, "GEMINI_API_KEY"],
];

/**
 * The key variables kept out of the shell by default: the provider table's, the standard names for the two API styles
 * spoken here, and this agent's own. A task's commands don't need another provider's key, and a model shouldn't see one.
 */
export const KNOWN_KEY_VARS: readonly string[] = [
  ...new Set([...HOST_KEYS.map(([, name]) => name), "OPENAI_API_KEY", "ANTHROPIC_AUTH_TOKEN", "INVINCIBLE_AGENT_API_KEY"]),
];

const hostOf = (baseUrl: string): string => {
  try {
    return new URL(baseUrl).hostname;
  } catch {
    return "";
  }
};

/** The variable a key for this endpoint is usually kept in (the host table's), or null. */
export function hostKeyVar(baseUrl: string): string | null {
  const host = hostOf(baseUrl);
  return HOST_KEYS.find(([re]) => re.test(host))?.[1] ?? null;
}

/** A server on this machine, which needs no key. */
export function localEndpoint(baseUrl: string): boolean {
  return /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/.test(hostOf(baseUrl));
}

/** Every key the agent has: the one in use, and its other routes'. */
export const keysOf = (config: Pick<AgentConfig, "apiKey" | "apiKeyFile"> & Partial<Pick<AgentConfig, "routes">>): string[] =>
  [config, ...(config.routes ?? []).map((route) => route.config)].map(currentKey).filter((key) => key !== undefined);

/** The key now: what the key file holds, when there is one (undefined while it gives no key), else the key. */
export function currentKey(config: Pick<AgentConfig, "apiKey" | "apiKeyFile">): string | undefined {
  if (!config.apiKeyFile) return config.apiKey;
  const read = readKeyFile(config.apiKeyFile);
  return "key" in read ? read.key : undefined;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function positiveInt(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new UsageError(`${name} must be a whole number above 0, not "${raw}".`);
  return n;
}

function positiveNumber(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`${name} must be a number above 0, not "${raw}".`);
  return n;
}

/**
 * Whether the model is shown images (`auto`): Claude's take them in tool results (documented), and so does DeepSeek's
 * deepseek-flash (probed, 2026-12-06), on both its endpoints. Others aren't assumed to, OpenAI's included (not probed:
 * Chat Completions may want a tool message's parts to be text), since a model that refuses them would fail the run.
 * INVINCIBLE_AGENT_IMAGES=on or off decides instead.
 */
function imagesFor(env: NodeJS.ProcessEnv, baseUrl: string, model: string): boolean {
  const set = env.INVINCIBLE_AGENT_IMAGES?.trim();
  if (set && set !== "on" && set !== "off" && set !== "auto") throw new UsageError(`INVINCIBLE_AGENT_IMAGES must be on, off or auto, not "${set}".`);
  if (set === "on" || set === "off") return set === "on";
  let host = "";
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    return false;
  }
  if (/(^|\.)anthropic\.com$/.test(host)) return true;
  return /(^|\.)deepseek\.com$/.test(host) && model === "deepseek-flash";
}

export interface ResolveOptions {
  /**
   * ACP's: a model or base URL that isn't set goes in `unset` rather than failing, with a stand-in that is never sent,
   * so the agent can answer initialize and say what to set when a session needs it.
   */
  allowUnset?: boolean;
}

export function resolveConfig(values: CliValues, env: NodeJS.ProcessEnv = process.env, options: ResolveOptions = {}): AgentConfig {
  const listed = env.INVINCIBLE_AGENT_ROUTES?.trim();
  // An endpoint or a key given on the command line is the one to use.
  const given = ONE_ENDPOINT.some((flag) => values[flag] !== undefined);
  return listed && !given ? routedConfig(values, env, listed) : endpointConfig(values, env, options);
}

/** The flags that name one endpoint, over any list of routes. */
const ONE_ENDPOINT = ["base-url", "provider", "api-key-env", "api-key-file", "models"] as const;
/** The variables that do: a route has its own instead. */
const ONE_ENDPOINT_ENV = [
  "INVINCIBLE_AGENT_ROUTES",
  "INVINCIBLE_AGENT_BASE_URL",
  "INVINCIBLE_AGENT_PROVIDER",
  "INVINCIBLE_AGENT_API_KEY_ENV",
  "INVINCIBLE_AGENT_API_KEY_FILE",
  "INVINCIBLE_AGENT_API_KEY",
  "INVINCIBLE_AGENT_MODELS",
  "INVINCIBLE_AGENT_PRICE",
];

/**
 * The configuration of a list of routes: the one `--model` names, or the first when it is "auto" or not given, with
 * all of them in `routes`. A route that can't be used (its key's variable isn't set, say) is left out, with a warning,
 * so one missing key doesn't stop the others; none left is a usage error.
 */
function routedConfig(values: CliValues, env: NodeJS.ProcessEnv, listed: string): AgentConfig {
  let specs: RouteSpec[];
  try {
    specs = readRoutes(listed);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const shared = Object.fromEntries(Object.entries(env).filter(([name]) => !ONE_ENDPOINT_ENV.includes(name)));
  const warnings: string[] = [];
  const failures: UsageError[] = [];
  const routes = specs.flatMap(({ id, name, model, baseUrl, api, keyEnv, price }): ModelRoute[] => {
    try {
      const config = endpointConfig(
        { ...values, model, "base-url": baseUrl, ...(api ? { provider: api } : {}), ...(keyEnv ? { "api-key-env": keyEnv } : {}) },
        { ...shared, ...(keyEnv && env[keyEnv] ? { [keyEnv]: env[keyEnv] } : {}), ...(price ? { INVINCIBLE_AGENT_PRICE: price } : {}) },
      );
      warnings.push(...config.warnings.map((warning) => `${id}: ${warning}`));
      return [{ id, name, config }];
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      failures.push(error);
      warnings.push(`${id} is left out: ${error.message}`);
      return [];
    }
  });
  if (!routes.length) throw failures[0]!;
  const flag = values.model?.trim();
  const asked = flag || env.INVINCIBLE_AGENT_MODEL?.trim() || SMART;
  const chosen = routes.find(({ id }) => id === asked);
  if (!chosen && asked !== SMART) {
    const offered = `${SMART} or one of the routes (${routes.map(({ id }) => id).join(", ")})`;
    if (flag) throw new UsageError(`--model must be ${offered}, not "${asked}".`);
    // A setting that outlived its route doesn't stop the agent.
    warnings.push(`INVINCIBLE_AGENT_MODEL names "${asked}", which isn't ${offered}: starting with ${routes.length > 1 ? SMART : routes[0]!.id}.`);
  }
  // Every route's key is kept from commands, whichever is in use.
  const hiddenEnv = [...new Set(routes.flatMap(({ config }) => config.hiddenEnv))];
  const all = routes.map((route) => ({ ...route, config: { ...route.config, hiddenEnv } }));
  const { config } = all.find(({ id }) => id === (chosen ?? routes[0]!).id)!;
  return { ...config, warnings, routes: all, choice: chosen ? chosen.id : all.length > 1 ? SMART : all[0]!.id };
}

function endpointConfig(values: CliValues, env: NodeJS.ProcessEnv, options: ResolveOptions = {}): AgentConfig {
  const warnings: string[] = [];
  const unset: string[] = [];
  let model = (values.model ?? env.INVINCIBLE_AGENT_MODEL ?? "").trim();
  if (!model) {
    if (!options.allowUnset) throw new UsageError("No model: pass --model <id> or set INVINCIBLE_AGENT_MODEL.");
    unset.push("INVINCIBLE_AGENT_MODEL");
    model = "unset";
  }
  let baseUrl = (values["base-url"] ?? env.INVINCIBLE_AGENT_BASE_URL ?? "").trim();
  const providerRaw = (values.provider ?? env.INVINCIBLE_AGENT_PROVIDER ?? "").trim().toLowerCase();
  let provider: "openai" | "anthropic";
  if (providerRaw === "openai" || providerRaw === "anthropic") provider = providerRaw;
  else if (providerRaw) throw new UsageError(`--provider must be openai or anthropic, not "${providerRaw}".`);
  else provider = /anthropic/i.test(baseUrl) || (/^claude/i.test(model) && !baseUrl) ? "anthropic" : "openai";
  if (!baseUrl) {
    if (provider === "anthropic") baseUrl = "https://api.anthropic.com";
    else if (!options.allowUnset)
      throw new UsageError("No base URL: pass --base-url <url> (an OpenAI-compatible API, e.g. https://api.deepseek.com) or set INVINCIBLE_AGENT_BASE_URL.");
    else {
      // Without a model, whether it needs a URL isn't known yet: then the model is named alone.
      if (unset.length === 0) unset.push("INVINCIBLE_AGENT_BASE_URL");
      baseUrl = "http://127.0.0.1:9";
    }
  }
  if (unset.length > 0) warnings.push(`${unset.join(" and ")} isn't set: no session can start until it is.`);
  let host = "";
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("not http");
    host = url.hostname;
  } catch {
    throw new UsageError(`--base-url must be an http(s) URL, not "${baseUrl}".`);
  }

  let apiKeyEnv: string | null = (values["api-key-env"] ?? env.INVINCIBLE_AGENT_API_KEY_ENV ?? "").trim() || null;
  const keyFile = (values["api-key-file"] ?? env.INVINCIBLE_AGENT_API_KEY_FILE ?? "").trim();
  let apiKey: string | undefined;
  let apiKeyFile: string | null = null;
  if (apiKeyEnv) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) throw new UsageError(`--api-key-env takes the name of an environment variable, not "${apiKeyEnv}".`);
    apiKey = env[apiKeyEnv]?.trim();
    if (!apiKey) throw new UsageError(`The environment variable ${apiKeyEnv} (named by --api-key-env) is not set or empty.`);
  } else if (keyFile) {
    // Not read now: each model request reads it, so a key that changes in the file is sent from the next one on.
    apiKeyFile = resolve(keyFile);
  } else if (env.INVINCIBLE_AGENT_API_KEY?.trim()) {
    // The key itself, set for this agent and its endpoint: the one fixed name a client's form can fill for any endpoint.
    apiKeyEnv = "INVINCIBLE_AGENT_API_KEY";
    apiKey = env.INVINCIBLE_AGENT_API_KEY.trim();
  } else {
    const guess = hostKeyVar(baseUrl);
    if (guess && env[guess]?.trim()) {
      apiKeyEnv = guess;
      apiKey = env[guess]!.trim();
    } else if (!localEndpoint(baseUrl)) {
      warnings.push(
        `No API key: none of --api-key-env, INVINCIBLE_AGENT_API_KEY_ENV, --api-key-file, INVINCIBLE_AGENT_API_KEY_FILE, INVINCIBLE_AGENT_API_KEY${guess ? ` or ${guess}` : ""} gave one. Requests go without a key.`,
      );
    }
  }
  const signIn = apiKey ? subscriptionCredential(apiKey) : null;
  if (signIn) throw new UsageError(`The key in ${apiKeyEnv} ${signIn}`);

  const cwdRaw = values.cwd ?? process.cwd();
  let cwd: string;
  try {
    cwd = realpathSync(resolve(cwdRaw));
    if (!statSync(cwd).isDirectory()) throw new Error("not a folder");
  } catch {
    throw new UsageError(`--cwd must be an existing folder, not "${cwdRaw}".`);
  }

  if (values.transcript !== undefined) {
    const path = resolve(values.transcript);
    const folder = dirname(path);
    if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new UsageError(`--transcript: the folder ${folder} doesn't exist.`);
    if (existsSync(path) && statSync(path).isDirectory()) throw new UsageError(`--transcript must be a file, not a folder: ${path}`);
  }

  const info = modelInfo(model, env);
  const maxBudgetUsd = positiveNumber("--max-budget-usd", values["max-budget-usd"]) ?? null;
  if (maxBudgetUsd !== null && info.priceSource === "none" && unset.length === 0) {
    throw new UsageError("--max-budget-usd needs the model's price, to stop before a request that could cross it: INVINCIBLE_AGENT_PRICE gives one.");
  }
  const temperature = values.temperature !== undefined ? Number(values.temperature) : undefined;
  if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new UsageError(`--temperature must be a number from 0 to 2, not "${values.temperature}".`);
  }
  const givenMaxOutput = positiveInt("--max-output-tokens", values["max-output-tokens"]) ?? null;
  const givenWindow = positiveInt("--context-window", values["context-window"]) ?? null;
  const maxOutputTokens = givenMaxOutput ?? info.maxOutputTokens;
  const listed = (values.models ?? env.INVINCIBLE_AGENT_MODELS ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  const badModel = listed.find((m) => !/^[\w.:/@+-]{1,200}$/.test(m));
  if (badModel !== undefined) throw new UsageError(`--models takes model ids separated by commas, not "${badModel}".`);
  const models = [...new Set([model, ...listed])];
  const thinking = (values.thinking ?? env.INVINCIBLE_AGENT_THINKING ?? "").trim().toLowerCase();
  if (thinking && thinking !== "on" && thinking !== "off") throw new UsageError(`--thinking must be on or off, not "${thinking}".`);
  const images = imagesFor(env, baseUrl, model);
  const finalCheck = env.INVINCIBLE_AGENT_FINAL_CHECK?.trim();
  if (finalCheck && finalCheck !== "on" && finalCheck !== "off") throw new UsageError(`INVINCIBLE_AGENT_FINAL_CHECK must be on or off, not "${finalCheck}".`);
  const syntaxCheck = env.INVINCIBLE_AGENT_SYNTAX_CHECK?.trim();
  if (syntaxCheck && syntaxCheck !== "on" && syntaxCheck !== "off")
    throw new UsageError(`INVINCIBLE_AGENT_SYNTAX_CHECK must be on or off, not "${syntaxCheck}".`);
  const instructions = env.INVINCIBLE_AGENT_INSTRUCTIONS?.trim();
  if (instructions && instructions !== "on" && instructions !== "off")
    throw new UsageError(`INVINCIBLE_AGENT_INSTRUCTIONS must be on or off, not "${instructions}".`);
  const mcpOverAcp = env.INVINCIBLE_AGENT_MCP_OVER_ACP?.trim();
  if (mcpOverAcp && mcpOverAcp !== "on" && mcpOverAcp !== "off") throw new UsageError(`INVINCIBLE_AGENT_MCP_OVER_ACP must be on or off, not "${mcpOverAcp}".`);
  const maskSecrets = env.INVINCIBLE_AGENT_MASK_SECRETS?.trim();
  if (maskSecrets && maskSecrets !== "on" && maskSecrets !== "off")
    throw new UsageError(`INVINCIBLE_AGENT_MASK_SECRETS must be on or off, not "${maskSecrets}".`);
  const effort = (values.effort ?? env.INVINCIBLE_AGENT_EFFORT ?? "").trim().toLowerCase();
  if (effort && !(EFFORTS as readonly string[]).includes(effort)) throw new UsageError(`--effort must be one of ${EFFORTS.join(", ")}, not "${effort}".`);
  const budgetRaw = (values["thinking-budget"] ?? env.INVINCIBLE_AGENT_THINKING_BUDGET ?? "").trim();
  const givenReasoning: Reasoning = {
    thinking: thinking ? (thinking as "on" | "off") : null,
    effort: effort ? (effort as Effort) : null,
    budgetTokens: budgetRaw ? positiveInt("--thinking-budget", budgetRaw)! : null,
  };
  const profile = profileFor(model, baseUrl);
  let reasoning: Reasoning = givenReasoning;
  // The flags are checked against the model and its endpoint, so not against a stand-in: once both are set.
  if (unset.length === 0) {
    try {
      const found = reasoningFor(givenReasoning, profile, provider, model, host, maxOutputTokens);
      reasoning = found.reasoning;
      warnings.push(...found.notes);
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
  }

  const mode = (values.mode ?? env.INVINCIBLE_AGENT_MODE ?? "auto").trim().toLowerCase();
  if (mode !== "auto" && mode !== "ask" && mode !== "accept-edits" && mode !== "plan")
    throw new UsageError(`--mode must be auto, ask, accept-edits or plan, not "${mode}".`);

  const passEnv = values["pass-env"]?.length ? values["pass-env"].map((n) => n.trim()) : (env.INVINCIBLE_AGENT_PASS_ENV ?? "").split(/[\s,]+/).filter(Boolean);
  const badName = passEnv.find((n) => !ENV_NAME.test(n));
  if (badName !== undefined) throw new UsageError(`--pass-env takes names of environment variables, not "${badName}".`);
  const hiddenEnv = [...new Set([...(apiKeyEnv ? [apiKeyEnv] : []), ...KNOWN_KEY_VARS])].filter((n) => !passEnv.includes(n));

  let mcpServers: McpServerConfig[] = [];
  try {
    mcpServers = readMcpConfigs(
      (values["mcp-config"] ?? []).map((path) => resolve(path)),
      env,
    );
  } catch (error) {
    throw new UsageError((error as Error).message);
  }

  const keepRaw = env.INVINCIBLE_AGENT_SESSIONS_KEEP_DAYS?.trim();
  const sessionsKeepDays = keepRaw ? Number(keepRaw) : 30;
  if (!Number.isInteger(sessionsKeepDays) || sessionsKeepDays < 0) {
    throw new UsageError(`INVINCIBLE_AGENT_SESSIONS_KEEP_DAYS must be a whole number of days (0 keeps sessions forever), not "${keepRaw}".`);
  }

  const seconds = (name: string): number | undefined => positiveNumber(name, env[name]);
  const timeoutS = positiveNumber("--timeout", values.timeout) ?? null;
  // Under a time limit the turn cap follows it, a turn a second and at least 200, so turns don't end a run that has
  // time left (one in TB2 reached 200 turns at 55% of its time). Without one, 200 guards against a runaway.
  const maxTurns = positiveInt("--max-turns", values["max-turns"]) ?? (timeoutS ? Math.max(200, Math.ceil(timeoutS)) : 200);
  const retry: RetryPolicy = {
    maxAttempts: positiveInt("INVINCIBLE_AGENT_RETRY_ATTEMPTS", env.INVINCIBLE_AGENT_RETRY_ATTEMPTS) ?? DEFAULT_RETRY.maxAttempts,
    baseDelayMs: (seconds("INVINCIBLE_AGENT_RETRY_BASE") ?? DEFAULT_RETRY.baseDelayMs / 1000) * 1000,
    maxDelayMs: (seconds("INVINCIBLE_AGENT_RETRY_MAX_WAIT") ?? DEFAULT_RETRY.maxDelayMs / 1000) * 1000,
    maxTotalWaitMs: (seconds("INVINCIBLE_AGENT_RETRY_BUDGET") ?? DEFAULT_RETRY.maxTotalWaitMs / 1000) * 1000,
  };

  return {
    provider,
    model,
    baseUrl,
    profile,
    apiKeyEnv,
    apiKey,
    apiKeyFile,
    cwd,
    maxTurns,
    timeoutS,
    maxBudgetUsd,
    allowOutside: values["allow-outside"] === true,
    contextWindow: givenWindow ?? info.contextWindow,
    maxOutputTokens,
    given: { contextWindow: givenWindow, maxOutputTokens: givenMaxOutput, reasoning: givenReasoning },
    models,
    routes: [],
    choice: null,
    temperature,
    reasoning,
    price: info.price,
    priceSource: info.priceSource,
    bashTimeoutS: Math.max(1, Math.round(seconds("INVINCIBLE_AGENT_BASH_TIMEOUT") ?? 120)),
    finalCheck: finalCheck !== "off",
    syntaxCheck: syntaxCheck !== "off",
    instructions: instructions !== "off",
    maskSecrets: maskSecrets ? maskSecrets === "on" : null,
    mcpOverAcp: values["mcp-over-acp"] === true || mcpOverAcp === "on",
    images,
    retry,
    idleTimeoutMs: (seconds("INVINCIBLE_AGENT_STREAM_IDLE_TIMEOUT") ?? 300) * 1000,
    json: values.json === true,
    transcript: values.transcript,
    mode,
    warnings,
    unset,
    hiddenEnv,
    passEnv,
    mcpServers,
    blockRules: (env.INVINCIBLE_AGENT_BLOCK ?? "")
      .split(",")
      .map((rule) => rule.trim().split(/\s+/).filter(Boolean))
      .filter((rule) => rule.length > 0),
    sessionsDir: sessionsDir(env),
    sessionsKeepDays,
    historyCopiesDir: historyCopiesDir(env),
  };
}

/**
 * A run's reasoning settings: the flags' over the model's profile (withProfile), checked for the model. Where the
 * profile's settings don't suit it (an effort the model lacks), the flags' alone, with a note saying so; flags that
 * don't suit it throw, as before, saying why.
 */
export function reasoningFor(
  given: Reasoning,
  profile: ModelProfile,
  provider: "openai" | "anthropic",
  model: string,
  host: string,
  maxOutputTokens: number,
): { reasoning: Reasoning; notes: string[] } {
  const merged = withProfile(given, profile);
  const same = merged.thinking === given.thinking && merged.effort === given.effort && merged.budgetTokens === given.budgetTokens;
  if (!same) {
    try {
      return { reasoning: merged, notes: checkReasoning(merged, provider, model, host, maxOutputTokens) };
    } catch {
      const notes = checkReasoning(given, provider, model, host, maxOutputTokens);
      return { reasoning: given, notes: [`The ${profile.family} profile's reasoning settings don't suit ${model}: they aren't sent.`, ...notes] };
    }
  }
  return { reasoning: given, notes: checkReasoning(given, provider, model, host, maxOutputTokens) };
}

/**
 * The configuration for another of the --models, on the same endpoint (an ACP client switching a session's model): its
 * window, output limit, price and whether it takes images, as known for it, unless given for all. Its reasoning
 * settings must suit it as they suited the first; otherwise this throws, saying why.
 */
export function configForModel(config: AgentConfig, model: string, env: NodeJS.ProcessEnv = process.env): AgentConfig {
  if (model === config.model) return config;
  const info = modelInfo(model, env);
  const maxOutputTokens = config.given.maxOutputTokens ?? info.maxOutputTokens;
  const profile = profileFor(model, config.baseUrl);
  const { reasoning } = reasoningFor(config.given.reasoning, profile, config.provider, model, new URL(config.baseUrl).hostname, maxOutputTokens);
  return {
    ...config,
    model,
    profile,
    reasoning,
    contextWindow: config.given.contextWindow ?? info.contextWindow,
    maxOutputTokens,
    price: info.price,
    priceSource: info.priceSource,
    images: imagesFor(env, config.baseUrl, model),
  };
}

/**
 * What an ACP client may choose for a session's model, by the value it sends: smart routing, then every model. With one
 * model left smart routing comes after it, and is still there: a client's sessions may be on it.
 */
export function choicesOf(config: AgentConfig): { value: string; name: string; description?: string }[] {
  if (!config.routes.length) return config.models.map((model) => ({ value: model, name: model }));
  const smart = {
    value: SMART,
    name: "Smart routing",
    description: "Starts on the first of your models, moves up when the work is stuck, and to another when a key or an endpoint fails.",
  };
  // Two keys for one model are told apart by the endpoint's name.
  const twice = (model: string): boolean => config.routes.filter((route) => route.config.model === model).length > 1;
  const models = config.routes.map(({ id, name, config: { model } }) => ({ value: id, name: twice(model) ? `${model} (${name})` : model, description: name }));
  return models.length > 1 ? [smart, ...models] : [...models, smart];
}

/** The configuration for one of those choices (smart routing's is its first route's); throws where its settings don't suit it. */
export function configForChoice(config: AgentConfig, value: string, env: NodeJS.ProcessEnv = process.env): AgentConfig {
  if (!config.routes.length) return configForModel(config, value, env);
  return (config.routes.find(({ id }) => id === value) ?? config.routes[0]!).config;
}

/** The choice a kept session goes on with: its own while it is offered, a route with that model, or null for neither. */
export function keptChoice(config: AgentConfig, stored: string): string | null {
  if (choicesOf(config).some(({ value }) => value === stored)) return stored;
  return config.routes.find((route) => route.config.model === stored)?.id ?? null;
}
