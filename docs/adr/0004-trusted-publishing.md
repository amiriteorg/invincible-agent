# 0004. Publish to npm by trusted publishing

- **Status:** accepted
- **Date:** 2026-12-10

## Context

npm refused to publish 0.3.0 with granular access tokens: a bare 403 on the upload, with three tokens from the package's
only maintainer. npm's changelog (31 Jul 2026) says tokens that bypass two-factor authentication lose direct publishing in
January 2027, and it recommends trusted publishing (OIDC).

A token that can publish is also a credential to guard, rotate and keep out of logs.

## Decision

`.github/workflows/release.yml` publishes, on a pushed `v*.*.*` tag and nothing else (#115):
- **Permissions:** `contents: read` and `id-token: write` only.
- **Pins:** actions pinned by commit, and Node 26.13.1, which ships npm 11.20.0. Trusted publishing needs npm 11.5.1+
  and Node 22.14.0+.
- **The tag check, first:** the tag must be `v` + `package.json`'s version, on a commit on `main`.
- **Then the build:** the quality gate (`npm run check`), then `npm publish --provenance --access public`.
- **The environment:** the job runs in the GitHub environment `npm`, where the owner can require a reviewer.
- **On npmjs.com,** the package trusts that workflow file, environment and repository. The trust allows `npm publish`,
  which a trusted publisher made after 3 Sep 2026 doesn't allow unless chosen.

`test/release-workflow.test.ts` checks:
- the permissions;
- that every action is pinned;
- the trigger;
- the tag check, by running it.

## Consequences

**Gained:**
- **No npm token exists anywhere.** npm trades the job's OIDC token for a short-lived one.
- **Provenance:** each version published this way carries it, tying it to the run and the commit
  (`npm audit signatures`).

**Constraints:**
- **A tag runs the workflow in its own commit.** A commit from before `release.yml` existed can't be published this way.
- **The trusted publisher must be set up on npmjs.com** and used within 2 days, or it expires. npm doesn't check its
  fields until a publish.
- **Undoing a release** is a deprecation and a fixed patch, not an unpublish (`RELEASING.md`, rollback).

## Alternatives

- **A granular token in a repository secret:** refused by npm here, losing direct publish in 2027, and a standing
  credential.
- **Staged publishing** (`npm stage publish`, with each version approved by a maintainer with 2FA): stronger, at the cost
  of a manual step per release. It's a one-line change to the workflow if the owner wants it.
