# Changelog

## 0.2.0

The first release on npm, as `invincible-agent`. 0.1.0 was never published.

- The package holds the built `dist/`, the README and the LICENSE. Installing it from the registry runs no script.
- `npm publish` builds it afresh, into an emptied `dist/`, and runs the tests first (`prepublishOnly`).
- It needs Node.js 22.18 or later.
- In ACP mode it starts without a model: `initialize` and its sign-in methods answer, and `session/new` names what to
  set (`INVINCIBLE_AGENT_MODEL`, or the base URL a model needs).
