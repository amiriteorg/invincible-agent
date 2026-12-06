/**
 * Credentials masked in what tools return, before the model or a record sees it: the values the agent knows are
 * secret (its API key, the key variables it hides from commands), and tokens of a well-known format. Precise kinds
 * only: a high-entropy string (a hash, a UUID, base64 data) or a plain password isn't taken for one.
 */

/** Tokens of a well-known format, by kind: the most specific first. */
const PATTERNS: readonly (readonly [kind: string, pattern: RegExp])[] = [
  ["private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g],
  ["AWS access key id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,255}\b/g],
  ["GitHub token", /\bgithub_pat_[A-Za-z0-9_]{50,255}\b/g],
  ["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/g],
  ["Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ["Stripe key", /\b[rs]k_live_[A-Za-z0-9]{20,}/g],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}/g],
  ["Anthropic API key", /\bsk-ant-[A-Za-z0-9_-]{20,}/g],
  ["API key", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}\b/g],
  ["PyPI token", /\bpypi-AgE[A-Za-z0-9_-]{50,}/g],
  ["JSON web token", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
];

/** An AWS secret access key in an assignment (aws_secret_access_key = …): the value, not the name. */
const AWS_SECRET = /(aws_secret_access_key\s*[=:]\s*["']?)[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/gi;

const masked = (kind: string): string => `[secret masked: ${kind}]`;

/**
 * A function that masks credentials in a text: each of `known` (values of 8 characters or more), and every token of
 * a well-known format, become "[secret masked: <kind>]".
 */
export function secretMasker(known: readonly (string | undefined)[]): (text: string) => string {
  // The longest first, so a value inside another isn't masked in part.
  const values = [...new Set(known.filter((v): v is string => typeof v === "string" && v.length >= 8))].sort((a, b) => b.length - a.length);
  return (text: string): string => {
    let out = text;
    for (const value of values) if (out.includes(value)) out = out.split(value).join(masked("a key from the environment"));
    out = out.replace(AWS_SECRET, (_, name: string) => `${name}${masked("AWS secret access key")}`);
    for (const [kind, pattern] of PATTERNS) out = out.replace(pattern, masked(kind));
    return out;
  };
}

/** The secret values an agent knows: its API key, and the values of the key variables it hides from commands. */
export function knownSecrets(apiKey: string | undefined, hiddenEnv: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  return [apiKey, ...hiddenEnv.map((name) => env[name])].filter((v): v is string => typeof v === "string" && v.length >= 8);
}
