import type { AgentConfig } from "../config.ts";
import { AnthropicProvider } from "./anthropic.ts";
import type { ProviderConfig } from "./common.ts";
import { OpenAIProvider } from "./openai.ts";
import type { Provider } from "./types.ts";

export function createProvider(config: AgentConfig): Provider {
  const options: ProviderConfig = {
    model: config.model,
    baseUrl: config.baseUrl,
    ...(config.apiKeyFile ? { apiKeyFile: config.apiKeyFile } : config.apiKey ? { apiKey: config.apiKey } : {}),
    maxOutputTokens: config.maxOutputTokens,
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
    reasoning: config.reasoning,
    retry: config.retry,
    idleTimeoutMs: config.idleTimeoutMs,
  };
  return config.provider === "anthropic" ? new AnthropicProvider(options) : new OpenAIProvider(options);
}
