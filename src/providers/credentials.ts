/** Which keys Invincible-agent takes: API keys only. A module of its own, so the metering proxy can use it too. */

/**
 * Why a key is a subscription's sign-in credential rather than an API key, or null. Claude is reached only with an
 * Anthropic API key and Gemini only with a Gemini API key from Google AI Studio: a sign-in token (Claude's, a Google
 * OAuth token such as Gemini CLI's) is refused on every endpoint, so it is never sent anywhere.
 */
export function subscriptionCredential(key: string): string | null {
  const k = key.trim();
  if (/^sk-ant-o(at|rt)\d*-/.test(k)) {
    return "is a Claude sign-in token (sk-ant-oat… or sk-ant-ort…), not an API key: Invincible-agent reaches Claude only with an Anthropic API key (sk-ant-api…).";
  }
  if (/^ya29\./.test(k) || k.startsWith("1//")) {
    return "is a Google OAuth token (ya29.… or 1//…), not an API key: Invincible-agent reaches Gemini only with a Gemini API key from Google AI Studio, never a subscription's sign-in or Gemini CLI's OAuth token.";
  }
  if (k.startsWith("{") && /"(access_token|refresh_token|client_secret|id_token)"/.test(k)) {
    return "holds an OAuth credentials file's contents, not an API key: Invincible-agent takes API keys only.";
  }
  return null;
}
