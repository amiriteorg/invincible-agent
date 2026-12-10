/**
 * Credentials masked in what tools return, before the model or a record sees it: the values the agent knows are
 * secret (its API key, the key variables it hides from commands), and tokens of a well-known format. Precise kinds
 * only: a high-entropy string (a hash, a UUID, base64 data) or a plain password isn't taken for one.
 */

/** Tokens of a well-known format, by kind: the most specific first. */
const PATTERNS: readonly (readonly [kind: string, pattern: RegExp])[] = [
  // To its END line, or to the end of the text when that isn't shown (head -n 5, a pager, a cut upstream).
  ["private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g],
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

const MASKED = "[secret masked:";
const masked = (kind: string): string => `${MASKED} ${kind}]`;
/** What a value the agent knows is secret is called, where one is found. */
const KNOWN_KIND = "a key from the environment";

/**
 * Why a file tool won't write what it was given, or null: some of it holds a masked secret, and writing that would
 * put the placeholder on disk in place of the real value.
 */
export function writesMaskedSecret(...texts: string[]): string | null {
  if (!texts.some((text) => text.includes(MASKED))) return null;
  return `"${MASKED} …]" stands for a secret in this file, a secret you can't see: writing it would put the placeholder in the file in place of the real value. Edit around it: leave that line as it is, and change the rest with edits that don't include it, not by writing the whole file.`;
}

/** Values known to be secret, or a function that gives them at each use (a key file's key can change during a run). */
export type KnownSecrets = readonly (string | undefined)[] | (() => readonly (string | undefined)[]);

/** The known values, prepared: once for a list, at each call for a function. */
function knownValues(known: KnownSecrets, prepare: (values: readonly (string | undefined)[]) => string[]): () => string[] {
  if (typeof known === "function") return () => prepare(known());
  const fixed = prepare(known);
  return () => fixed;
}

/**
 * A function that masks credentials in a text: each of `known` (values of 8 characters or more), and every token of
 * a well-known format, become "[secret masked: <kind>]".
 */
export function secretMasker(known: KnownSecrets): (text: string) => string {
  // The longest first, so a value inside another isn't masked in part.
  const values = knownValues(known, (list) =>
    [...new Set(list.filter((v): v is string => typeof v === "string" && v.length >= 8))].sort((a, b) => b.length - a.length),
  );
  return (text: string): string => {
    let out = text;
    for (const value of values()) if (out.includes(value)) out = out.split(value).join(masked(KNOWN_KIND));
    out = out.replace(AWS_SECRET, (_, name: string) => `${name}${masked("AWS secret access key")}`);
    for (const [kind, pattern] of PATTERNS) out = out.replace(pattern, masked(kind));
    return out;
  };
}

/**
 * A function that names the credentials in a text, by kind and never by value: each of `known` (values of 8
 * characters or more, "a key from the environment"), and tokens of a well-known format (the masker's kinds).
 */
export function secretFinder(known: KnownSecrets): (text: string) => string[] {
  const values = knownValues(known, (list) => [...new Set(list.filter((v): v is string => typeof v === "string" && v.length >= 8))]);
  // Copies without the g flag: test() on a global pattern would carry its position from one text to the next.
  const once = (p: RegExp): RegExp => new RegExp(p.source, p.flags.replace("g", ""));
  const tests: (readonly [string, RegExp])[] = [["AWS secret access key", once(AWS_SECRET)], ...PATTERNS.map(([kind, p]) => [kind, once(p)] as const)];
  return (text: string): string[] => {
    const kinds = new Set<string>();
    if (values().some((value) => text.includes(value))) kinds.add(KNOWN_KIND);
    for (const [kind, pattern] of tests) if (pattern.test(text)) kinds.add(kind);
    return [...kinds];
  };
}

/** The secret values an agent knows: its API key, and the values of the key variables it hides from commands. */
export function knownSecrets(apiKey: string | undefined, hiddenEnv: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  return [apiKey, ...hiddenEnv.map((name) => env[name])].filter((v): v is string => typeof v === "string" && v.length >= 8);
}
