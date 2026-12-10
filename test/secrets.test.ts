/**
 * Credentials masked in what tools return: the values the agent knows are secret, and tokens of a well-known format;
 * nothing that merely looks random.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { knownSecrets, secretFinder, secretMasker } from "../src/util/secrets.ts";
import { FAKE } from "./helpers/secrets.ts";

describe("secret masking", () => {
  const mask = secretMasker(["known-secret-value-123", undefined, "short"]);

  it("masks each kind of token by its format, and leaves the text around it", () => {
    for (const [name, value, kind] of [
      ["aws", FAKE.aws, "AWS access key id"],
      ["github", FAKE.github, "GitHub token"],
      ["githubPat", FAKE.githubPat, "GitHub token"],
      ["gitlab", FAKE.gitlab, "GitLab token"],
      ["slack", FAKE.slack, "Slack token"],
      ["stripe", FAKE.stripe, "Stripe key"],
      ["google", FAKE.google, "Google API key"],
      ["anthropic", FAKE.anthropic, "Anthropic API key"],
      ["openai", FAKE.openai, "API key"],
      ["npm", FAKE.npm, "npm token"],
      ["pypi", FAKE.pypi, "PyPI token"],
      ["jwt", FAKE.jwt, "JSON web token"],
      ["key", FAKE.key, "private key"],
    ] as const) {
      assert.equal(mask(`before ${value} after`), `before [secret masked: ${kind}] after`, name);
    }
    const secret = ["aws_secret_access_key = ", "a".repeat(20), "B/".repeat(10)].join("");
    assert.equal(mask(secret), "aws_secret_access_key = [secret masked: AWS secret access key]", "the value, not its name");
  });

  it("masks a private key from its BEGIN line to its END line, or to the end of the text when the END isn't shown", () => {
    assert.equal(mask(FAKE.keyHead), "[secret masked: private key]", "a key's first 4 lines");
    assert.equal(mask(`$ head -n 4 id_ed25519\n${FAKE.keyHead}\n`), "$ head -n 4 id_ed25519\n[secret masked: private key]");
    assert.equal(mask(`${FAKE.key}\nafter`), "[secret masked: private key]\nafter", "with its END: to that line, no further");
  });

  it("masks the values it knows, 8 characters or more, wherever they are", () => {
    assert.equal(
      mask("token=known-secret-value-123; again known-secret-value-123"),
      "token=[secret masked: a key from the environment]; again [secret masked: a key from the environment]",
    );
    assert.equal(mask("short stays"), "short stays", "a value under 8 characters isn't taken for a secret");
    assert.deepEqual(knownSecrets("api-key-0123456789", ["A_KEY", "B_KEY", "MISSING"], { A_KEY: "env-secret-0123", B_KEY: "tiny" }), [
      "api-key-0123456789",
      "env-secret-0123",
    ]);
  });

  it("takes the values it knows from a function at each call, so a key that changes (a key file's) is masked and found", () => {
    let key = "first-key-0123456789";
    const live = secretMasker(() => [key, undefined]);
    const find = secretFinder(() => [key]);
    assert.equal(live("a first-key-0123456789"), "a [secret masked: a key from the environment]");
    key = "second-key-0123456789";
    assert.equal(
      live("b second-key-0123456789 first-key-0123456789"),
      "b [secret masked: a key from the environment] first-key-0123456789",
      "the value it gives now",
    );
    assert.deepEqual(find("c second-key-0123456789"), ["a key from the environment"]);
    assert.deepEqual(find("d first-key-0123456789"), []);
  });

  it("leaves what only looks random: hashes, UUIDs, base64 data, words with 'sk-' in them", () => {
    for (const text of [
      `sha256 ${"0123456789abcdef".repeat(4)}`,
      "id 123e4567-e89b-12d3-a456-426614174000",
      "commit 4d46946a9b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e",
      `data ${"QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=".repeat(3)}`,
      "task-scheduler risk-assessment-framework-for-teams desk-lamp",
      "AKIA in prose",
    ]) {
      assert.equal(mask(text), text, text);
    }
  });
});
