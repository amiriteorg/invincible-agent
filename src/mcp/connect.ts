/**
 * Starting MCP servers, for ACP sessions (the servers session/new names) and headless runs (--mcp-config) alike.
 */
import { keysOf, type AgentConfig } from "../config.ts";
import { McpConnection, type McpServerSpec } from "./client.ts";

/**
 * The environment an MCP server's process gets: ours, without the keys the shell doesn't see either (unless passed
 * through by name), with the variables set for it.
 */
export function serverEnv(
  config: Pick<AgentConfig, "hiddenEnv" | "passEnv" | "apiKey" | "apiKeyFile"> & Partial<Pick<AgentConfig, "routes">>,
  extra: Record<string, string>,
): NodeJS.ProcessEnv {
  const hidden = new Set(config.hiddenEnv);
  const passed = new Set(config.passEnv);
  const keys = keysOf(config);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (!passed.has(key) && (hidden.has(key) || key.startsWith("INVINCIBLE_AGENT_") || keys.includes(value))) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

export const sseNotice = (name: string): string =>
  `MCP server "${name}" uses the SSE transport, which this agent doesn't support (it takes stdio and HTTP servers): left out.`;

/**
 * Starts the servers, all at once. One that fails is left out, and a notice says so; `scope` ("session", "run") says
 * what goes without its tools.
 */
export async function connectServers(
  specs: readonly McpServerSpec[],
  scope: string,
  options: { timeoutMs?: number } = {},
): Promise<{ connections: McpConnection[]; notices: string[] }> {
  const settled = await Promise.allSettled(specs.map((spec) => McpConnection.connect(spec, options)));
  const connections: McpConnection[] = [];
  const notices: string[] = [];
  for (const result of settled) {
    if (result.status === "fulfilled") connections.push(result.value);
    else notices.push(`${(result.reason as Error).message} Its tools are not available in this ${scope}.`);
  }
  return { connections, notices };
}
