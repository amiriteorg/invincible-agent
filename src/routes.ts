/**
 * The models a person has keys for (INVINCIBLE_AGENT_ROUTES), each with its own endpoint and key:
 *
 *   [{"model": "deepseek-flash", "baseUrl": "https://api.deepseek.com", "keyEnv": "DEEPSEEK_API_KEY"},
 *    {"model": "claude-sonnet-5-5", "baseUrl": "https://api.anthropic.com", "keyEnv": "ANTHROPIC_API_KEY"}]
 *
 * Their order is the one smart routing goes by: the everyday model first, the strongest last. A key is never in the
 * list, only the name of the variable that holds it. Anything wrong is an Error naming the route, never a value a key
 * could have been put in by mistake.
 */

export interface RouteSpec {
  /** What `--model`, or a client, chooses it by: the model's id unless given. No two are the same. */
  id: string;
  /** The endpoint's name for a person: its host unless given. */
  name: string;
  model: string;
  baseUrl: string;
  /** The API it speaks; as `--provider` when left out. */
  api?: "openai" | "anthropic";
  /** The variable that holds its key; a known host's usual one when left out. */
  keyEnv?: string;
  /** Its price, as INVINCIBLE_AGENT_PRICE gives one. */
  price?: string;
}

/** The choice that leaves the model to smart routing. */
export const SMART = "auto";
/** Enough for any person's keys, and a bound on what one session holds ready. */
const MOST = 24;
const FIELDS = new Set(["id", "name", "model", "baseUrl", "api", "keyEnv", "price"]);
const ID = /^[\w.:/@+-]{1,200}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function readRoutes(raw: string): RouteSpec[] {
  const where = "INVINCIBLE_AGENT_ROUTES";
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${where} isn't valid JSON.`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error(`${where} must be a list with a route in it: [{"model": "…", "baseUrl": "…"}].`);
  if (parsed.length > MOST) throw new Error(`${where} holds ${parsed.length} routes, more than the ${MOST} it may.`);
  const routes = parsed.map((entry, i) => route(entry, `${where}, route ${i + 1}`));
  const seen = new Set<string>();
  for (const { id } of routes) {
    if (seen.has(id)) throw new Error(`${where} has two routes with the id "${id}": give one of them another ("id").`);
    seen.add(id);
  }
  return routes;
}

function route(entry: unknown, where: string): RouteSpec {
  if (!isObject(entry)) throw new Error(`${where} isn't an object.`);
  const unknown = Object.keys(entry).filter((key) => !FIELDS.has(key));
  if (unknown.length) {
    throw new Error(
      `${where} has a field this agent doesn't know (${unknown.map((k) => k.slice(0, 40)).join(", ")}). A key goes in a variable, named by "keyEnv".`,
    );
  }
  const text = (field: string): string | undefined => {
    const value = entry[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw new Error(`${where}: "${field}" must be a string.`);
    return value.trim() || undefined;
  };
  const model = text("model");
  if (!model || !ID.test(model)) throw new Error(`${where}: "model" must be a model's id.`);
  const id = text("id") ?? model;
  if (!ID.test(id)) throw new Error(`${where}: "id" may hold letters, digits and . _ : / @ + - only.`);
  if (id === SMART) throw new Error(`${where}: "${SMART}" is the choice that leaves the model to smart routing: give this route another "id".`);
  const baseUrl = text("baseUrl");
  let host = "";
  try {
    const url = new URL(baseUrl ?? "");
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("not http");
    // A URL can carry a password, and a base URL is shown.
    if (url.username || url.password) throw new Error("credentials");
    host = url.host;
  } catch {
    throw new Error(`${where}: "baseUrl" must be an http(s) URL, with no key or password in it.`);
  }
  const api = text("api");
  if (api !== undefined && api !== "openai" && api !== "anthropic") throw new Error(`${where}: "api" must be openai or anthropic.`);
  const keyEnv = text("keyEnv");
  if (keyEnv !== undefined && !ENV_NAME.test(keyEnv)) throw new Error(`${where}: "keyEnv" must be the name of the variable that holds the key, not the key.`);
  const price = text("price");
  return {
    id,
    name: text("name")?.replace(/\s+/g, " ").slice(0, 60) ?? host,
    model,
    baseUrl: baseUrl!,
    ...(api ? { api } : {}),
    ...(keyEnv ? { keyEnv } : {}),
    ...(price ? { price } : {}),
  };
}
