/**
 * API keys only. Invincible-agent reaches Claude only with an Anthropic API key and Gemini only with a Gemini API key
 * (Google AI Studio). A subscription's sign-in token (Claude's, a Google OAuth token such as Gemini CLI's) is refused
 * before any request, on every endpoint, so it is never sent anywhere; the refusal never repeats the key.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveConfig, UsageError } from "../src/config.ts";

const ANTHROPIC = { model: "claude-sonnet-5-5", provider: "anthropic", "base-url": "https://api.anthropic.com", "api-key-env": "TEST_KEY" };
const GEMINI = {
  model: "models/gemini-4-neon",
  provider: "openai",
  "base-url": "https://generativelanguage.googleapis.com/v1beta/openai",
  "api-key-env": "TEST_KEY",
};
const DEEPSEEK = { model: "deepseek-flash", provider: "openai", "base-url": "https://api.deepseek.com", "api-key-env": "TEST_KEY" };

const refused = (values: Record<string, string>, key: string, why: RegExp): void => {
  assert.throws(
    () => resolveConfig(values, { TEST_KEY: key }),
    (e: unknown) => e instanceof UsageError && why.test(e.message) && !e.message.includes(key),
    `${key.slice(0, 12)}… on ${values["base-url"]}`,
  );
};
const taken = (values: Record<string, string>, key: string): void => {
  assert.equal(resolveConfig(values, { TEST_KEY: key }).apiKey, key);
};

describe("credentials: API keys only", () => {
  it("refuses a Claude sign-in token, access or refresh, on Anthropic's API and on any other endpoint", () => {
    for (const values of [ANTHROPIC, GEMINI, DEEPSEEK]) {
      refused(values, "sk-ant-oat01-placeholder-not-a-token", /Claude sign-in token/);
      refused(values, "sk-ant-ort01-placeholder-not-a-token", /Claude sign-in token/);
    }
  });

  it("refuses a Google OAuth token (Gemini CLI's, a subscription's sign-in) for Gemini and anywhere else", () => {
    for (const values of [GEMINI, ANTHROPIC, DEEPSEEK]) {
      refused(values, "ya29.placeholder-not-a-token", /Google OAuth token/);
      refused(values, "1//placeholder-not-a-token", /Google OAuth token/);
    }
  });

  it("refuses an OAuth credentials file's contents passed as a key", () => {
    const creds = JSON.stringify({ access_token: "ya29.placeholder", refresh_token: "1//placeholder", token_type: "Bearer", expiry_date: 1765000000000 });
    for (const values of [GEMINI, ANTHROPIC, DEEPSEEK]) refused(values, creds, /OAuth credentials/);
  });

  it("refuses a sign-in token found in a host's own variable too (no --api-key-env)", () => {
    const { "api-key-env": _unused, ...values } = ANTHROPIC;
    const key = "sk-ant-oat01-placeholder-in-a-host-variable";
    assert.throws(
      () => resolveConfig(values, { ANTHROPIC_API_KEY: key }),
      (e: unknown) => e instanceof UsageError && /Claude sign-in token/.test(e.message) && !e.message.includes(key),
    );
  });

  it("takes API keys: Anthropic's, a Gemini key from AI Studio, DeepSeek's", () => {
    taken(ANTHROPIC, "sk-ant-api03-placeholder-not-a-key");
    taken(GEMINI, "AIza-placeholder-not-a-key");
    taken(DEEPSEEK, "sk-placeholder-not-a-key");
  });
});
