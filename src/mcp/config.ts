/**
 * MCP servers from config files (`--mcp-config`), in the shape other agents read:
 *
 *   {"mcpServers": {"<name>": {"command": "…", "args": ["…"], "env": {"…": "…"}},
 *                   "<name>": {"type": "http", "url": "https://…", "headers": {"…": "…"}}}}
 *
 * `type` may be left out: a server with a url is HTTP, any other is stdio. A "${NAME}" (or "${NAME:-default}") in a
 * command, an argument, a URL, or an env or header value takes that environment variable's value, so a token can stay
 * out of the file. Anything wrong is an Error naming the file and the server, never a value.
 */
import { readFileSync } from "node:fs";

export type McpServerConfig =
  | { name: string; transport: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | { name: string; transport: "http"; url: string; headers: Record<string, string> }
  /** Left out when connecting (this agent doesn't speak the older SSE transport), and said so. */
  | { name: string; transport: "sse" };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The servers the files name, in order. A name may appear only once across them. */
export function readMcpConfigs(paths: readonly string[], env: NodeJS.ProcessEnv): McpServerConfig[] {
  const servers: McpServerConfig[] = [];
  const named = new Map<string, string>();
  for (const path of paths) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      throw new Error(`--mcp-config: can't read ${path} (${(error as NodeJS.ErrnoException).code ?? "unreadable"}).`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      // Where, not what: the parser's message may quote the file, secrets and all.
      const at = /(line \d+ column \d+|position \d+)/.exec((error as Error).message)?.[1];
      throw new Error(`--mcp-config: ${path} isn't valid JSON${at ? ` (at ${at})` : ""}.`);
    }
    const table = isObject(parsed) ? parsed.mcpServers : undefined;
    if (!isObject(table)) throw new Error(`--mcp-config: ${path} has no "mcpServers" object: {"mcpServers": {"<name>": {"command": "…"} or {"url": "…"}}}.`);
    for (const [name, raw] of Object.entries(table)) {
      if (named.has(name)) throw new Error(`--mcp-config: the MCP server "${name}" is in both ${named.get(name)} and ${path}.`);
      named.set(name, path);
      servers.push(server(name, raw, `--mcp-config: the MCP server "${name}" in ${path}`, env));
    }
  }
  return servers;
}

function server(name: string, raw: unknown, where: string, env: NodeJS.ProcessEnv): McpServerConfig {
  if (!name.trim()) throw new Error(`${where}: a server needs a name.`);
  if (!isObject(raw)) throw new Error(`${where} isn't an object.`);
  const expand = (value: unknown, field: string): string => {
    if (typeof value !== "string") throw new Error(`${where}: ${field} must be a string.`);
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, key: string, fallback: string | undefined) => {
      const set = env[key];
      if (set !== undefined && set !== "") return set;
      if (fallback !== undefined) return fallback;
      throw new Error(`${where}: \${${key}} in its ${field} isn't set.`);
    });
  };
  const strings = (value: unknown, field: string): Record<string, string> => {
    if (value === undefined) return {};
    if (!isObject(value)) throw new Error(`${where}: ${field} must be an object of strings.`);
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, expand(v, `${field} ${key}`)]));
  };
  const type = raw.type ?? (raw.url !== undefined ? "http" : "stdio");
  if (type === "sse") return { name, transport: "sse" };
  if (type === "http" || type === "streamable-http") {
    if (raw.url === undefined) throw new Error(`${where}: an HTTP server needs a "url".`);
    const url = expand(raw.url, "url");
    let ok = false;
    try {
      ok = ["http:", "https:"].includes(new URL(url).protocol);
    } catch {
      // not a URL
    }
    // The URL itself isn't shown: it may hold a token.
    if (!ok) throw new Error(`${where}: its url must be an http(s) URL.`);
    return { name, transport: "http", url, headers: strings(raw.headers, "headers") };
  }
  if (type !== "stdio") throw new Error(`${where}: type must be stdio, http or sse, not ${JSON.stringify(type)}.`);
  if (raw.command === undefined) throw new Error(`${where}: a stdio server needs a "command".`);
  const command = expand(raw.command, "command");
  if (!command.trim()) throw new Error(`${where}: its command is empty.`);
  if (raw.args !== undefined && !Array.isArray(raw.args)) throw new Error(`${where}: args must be a list of strings.`);
  const args = ((raw.args as unknown[] | undefined) ?? []).map((arg, i) => expand(arg, `argument ${i + 1}`));
  return { name, transport: "stdio", command, args, env: strings(raw.env, "env") };
}
