import { Router, type Rests } from "../agent/router.ts";
import type { ModelSettings } from "../agent/session.ts";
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

/** What a session takes from the model it runs on, for a configuration. */
export const modelSettings = (config: AgentConfig): ModelSettings => ({
  provider: createProvider(config),
  contextWindow: config.contextWindow,
  reserveTokens: Math.min(config.maxOutputTokens, Math.floor(config.contextWindow / 4)),
  maxOutputTokens: config.maxOutputTokens,
  price: config.price,
  priceSource: config.priceSource,
  images: config.images,
});

/** Smart routing over a configuration's routes, for one session. `rests`: what its process knows to be failing. */
export const createRouter = (config: AgentConfig, rests: Rests): Router<ModelSettings> =>
  new Router(
    config.routes.map(({ id, name, config: route }) => ({
      id,
      model: route.model,
      label: `${route.model} (${name})`,
      endpoint: route.baseUrl,
      account: `${route.baseUrl} ${route.apiKeyEnv ?? ""}`,
      images: route.images,
      settings: modelSettings(route),
    })),
    rests,
  );
