# Releasing

Invincible-agent goes to npm from `.github/workflows/release.yml`, by trusted publishing. npm trusts that workflow,
in this repository, to publish the package, and trades its job's OIDC token for a short-lived one. No npm token
exists, in GitHub or anywhere else. Each version goes out with provenance, which ties it on npmjs.com to the run and the
commit it was built from.

## Publishing a version

1. **Land the release commit on `main`.** It raises `package.json`'s version and heads `CHANGELOG.md`'s Unreleased
   section with that version, as #112 did for 0.3.0.
2. **Tag that commit `v` + the version, and push the tag:**

   ```sh
   git fetch origin
   git tag v1.2.3 <the release commit>
   git push origin v1.2.3
   ```

   Tag the release commit itself, not `main`'s head if more has landed since. The check can't tell them apart: both
   are on `main`, at the same version.
3. **The workflow runs** in the environment `npm`:
   - **It checks** that the tag is `v` + `package.json`'s version, and that its commit is on `main`.
   - **Then it builds:** it installs, typechecks, builds and tests.
   - **Then it publishes,** with `npm publish --provenance --access public`. `prepublishOnly` builds and tests once more.
   - **Then it keeps an SBOM** of what it published (CycloneDX, the runtime dependencies as the lockfile pins them): the
     run's artifact `sbom-v1.2.3`, kept 90 days.

**A tag that fails publishes nothing.** Delete it (`git push origin :refs/tags/v1.2.3`, then `git tag -d v1.2.3`), fix
the cause, and tag again.
- **A version that has gone out is final.** npm never takes the same version twice, so a fix needs the next version.
- **The tag runs the workflow in its own commit.** A tag on a commit from before `release.yml` existed runs nothing.

## The one-time setting on npmjs.com

The package's owner adds the workflow as its trusted publisher once, before the first tag. On npmjs.com: the package →
Settings → Trusted publishing → GitHub Actions:
- **Organization or user:** `amiriteorg`
- **Repository:** `invincible-agent`
- **Workflow filename:** `release.yml`, the file's name alone, with `.yml`
- **Environment name:** `npm`
- **Allowed actions:** choose `npm publish` as well. A trusted publisher made after 3 Sep 2026 allows only
  `npm stage publish` unless direct publishing is chosen.

**What can go wrong:**
- **A field doesn't match.** Every field is case-sensitive and must match exactly. npm doesn't check them when they are
  saved: a mistake shows only when the workflow publishes, as "Unable to authenticate" (ENEEDAUTH).
- **The setting expires.** A new trusted publisher that hasn't published within 2 days expires, so add it just before
  the first tag.
- npm's own page is https://docs.npmjs.com/trusted-publishers.

**On GitHub,** the environment `npm` is made by the workflow's first run. A required reviewer added to it (Settings →
Environments → npm) holds each publish until they approve it.
