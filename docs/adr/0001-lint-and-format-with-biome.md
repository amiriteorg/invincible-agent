# 0001. Lint and format with Biome, in one gate

- **Status:** accepted
- **Date:** 2026-12-10

## Context

The engineering standard asks for one comprehensive quality gate that fails nonzero on any mandatory check. That covers
formatting, lint, types and the tests, on the built artifact.

`npm run check` ran only the typecheck and the tests. Nothing linted or checked formatting. The test of the published
bin skipped silently when `dist/` wasn't built.

`tsconfig.json` already turns on TypeScript's own strictness: `strict`, `noUnusedLocals`, `noUnusedParameters`,
`noImplicitReturns`, `noFallthroughCasesInSwitch`, `noImplicitOverride` and `noUncheckedIndexedAccess`. So stricter
compiler flags alone would add little. TypeScript 7, the native compiler the repo pins, has no JavaScript formatting
API, so the `typescript` package can't format without another tool.

## Decision

- **Biome:** `@biomejs/biome`, pinned exactly to 2.6.9, a release at least two weeks old when it was chosen. It is one
  dev dependency that lints and formats.
- **The configuration:** `biome.jsonc` covers the TypeScript in `src/`, `test/` and `bench/`. It formats at 160
  columns, and keeps Biome's recommended lint rules, minus five. The file gives the reason for each of the five: style
  the codebase uses on purpose, or a check TypeScript already makes.
- **The gate:** `npm run check` runs `build`, `lint`, `format:check`, `typecheck`, then the tests with
  `REQUIRE_DIST=1`. Under that variable, a missing `dist/` fails the published-bin test instead of skipping it.
- **Where it runs:** CI and the release workflow both run `npm run check`.

## Consequences

- **One reformat:** the code was reformatted once (77 files, whitespace and wrapping only), in a commit of its own. Code
  written since must pass `npm run format:check`; `npm run format` writes the fixes.
- **Warnings don't fail:** lint warnings and infos are reported but don't fail the gate. Only errors do.
- **Platform binaries:** Biome ships one native binary per platform as optional dependencies. The lockfile pins them
  all. `npm ci --ignore-scripts` installs the right one, with no install script.
- **Python isn't covered:** the bench's Python code isn't linted or formatted by this gate.

## Alternatives

- **ESLint, typescript-eslint and Prettier:** about a hundred packages for the same two jobs, against one.
- **Stricter `tsc` flags only:** the useful ones are already on, and they don't format.
- **A whitespace-only check:** it catches far less than a formatter, and it would still need a tool to fix what it
  finds.
