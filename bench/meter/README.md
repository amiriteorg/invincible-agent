# The metering proxy

Paid eval runs on a shared host go through this proxy. It holds the providers' keys, so the agent never has one, and
it holds the spend caps for every paid run.

## What it does

- **Keys.**
  - Under systemd the keys come by `LoadCredential=` from root's own files. The proxy sees them only in
    `$CREDENTIALS_DIRECTORY`, and its user never holds a copy.
  - A key must be one line of printable characters, 16 to 512 of them. A key file anyone else can read, or a
    sign-in token (Invincible-agent's own check), stops the start, and the message never quotes the key.
- **Runs.**
  - Root alone opens and closes runs, on a control socket that is mode 0600 inside the service's 0700 runtime folder:
    - `POST /runs` with `{run, capUsd, upstreams?}`;
    - `DELETE /runs/<token>`;
    - `GET /status`.
  - A run's token is 192 random bits and works only while the run is open. The runner and the agent only ever get
    the token.
  - Ultra is shared, so loopback is no trust boundary: the token is the gate.
  - A run closes only once its requests under way have ended.
- **One request per kind of provider.** Only a `POST` to `/<upstream>/chat/completions` (OpenAI-style) or to
  `/<upstream>/v1/messages` (Anthropic) is forwarded, with no query, to that upstream's `baseUrl` and nowhere else.
  - The request goes unchanged, except that the run's token is replaced by the key.
  - Redirects aren't followed.
  - Every other method or path gets a 404 and goes nowhere.
- **What may be asked.**
  - The model must be one the upstream lists, exactly.
  - `max_tokens` must be a whole number.
  - Server-side tools are refused: for Anthropic, a tool with a `type` other than `custom`, `mcp_servers` or
    `container`; for OpenAI-style providers, a tool that isn't a `function`.
  - A body over 8 MB is refused.
- **Caps (HTTP 402).** Every request reserves its worst case before it is forwarded, in one synchronous step, so
  requests in parallel can't overshoot a cap.
  - **The worst case:** each byte of the body counts as a prompt token at the dearest input rate (for Anthropic, an
    hour-long cache write), plus `max_tokens` of output, at the hour's price.
  - **A run** is refused once its spend and reservations would pass its cap.
  - **The day (UTC)** is refused once the day's spend and reservations would pass the day's cap. A run opens only if
    what open runs could still spend leaves room for its cap.
  - **After the reply,** the reservation becomes the provider's own count, priced with cache writes by their lifetime
    (5 minutes at 1.25× input, an hour at 2×). It stays whole when the reply's counts can't be read: a non-number,
    a broken stream, a timeout, the client gone.
- **Limits.** At most 8 requests are under way at once (429 past that). A reply has 15 minutes, start to end (504).
  The client's reading speed is respected.
- **Errors.** The proxy's own errors are fixed text, never an exception's or a provider's. The provider's replies,
  errors included, pass through as sent, since Invincible-agent reads them (a context that's too long, a rate limit).
- **No key switch.** No other key is ever tried on its own. Using the spare key means changing the config.
- **Records** under `stateDir`, mode 600, with every logged field capped:
  - `ledger.jsonl`: opened runs, each request's cost, closed runs. The day's and the month's spend survive a restart.
  - `requests.jsonl`: each request's run, upstream, host, model, status, counts, cost and reservation.
  - `usage-shapes.jsonl`, for upstreams marked `recordUsageShape`: each reply's usage fields, names and numbers only.
    This is for checking whether Gemini counts thinking inside `completion_tokens`. Until that is checked, Gemini's
    upstream has `reasoningApart` set, so any `reasoning_tokens` are added to its output: the cautious way for the
    caps.

  `GET /status` gives the day's spend, the reservations, the requests under way, and each upstream's month to date,
  which is the figure to read against Gemini's plan credits.
- **Hardened** (`"hardened": true`): it starts only if node, its three code files and its config, and every folder
  above them, are root's and writable by no one else.

## Installing it on Ultra

`install-ultra.sh` is the root step, for the operator to read and run (`NODE=… CHECKOUT=… sh install-ultra.sh`).
- **Node and code:** `NODE` and the proxy's files in `CHECKOUT` must be root's all the way up: the file, and every
  folder above it, root's and writable by no one else. A root-owned file in a folder another user can write (`/tmp`,
  a home) could be swapped between the check and its use, so it is refused. `NODE` is checked before it is run even
  once. A clone made by root, say under `/root/invincible-bench/`, and a node there, pass.
- **The commit:** the proxy's files must be as `CHECKOUT`'s commit has them, so `/opt/invmeter/COMMIT` names exactly
  what is installed.
- **Install:** it installs `NODE` and the proxy's code (`proxy.ts`, plus IA's `models.ts` and `credentials.ts`)
  into `/opt/invmeter`, root's.
- **User:** it creates `invmeter`.
- **Config:** it writes `/etc/invmeter/meter.json` (0640 root:invmeter), so invmeter can read the config but can't
  change it. Root never writes into a folder invmeter owns.
- **Unit:** it installs `invmeter.service`, with a `LoadCredential=` line for each key in `/root/invincible-bench/keys/`
  that is there.
- **Sandbox:** the unit runs as `User=invmeter` with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`,
  `PrivateTmp`, an empty `CapabilityBoundingSet`, `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`, and write
  access to its own state folder only.

It starts nothing. `systemctl start invmeter` and `systemctl stop invmeter` do that, with no PID files.

From a task's container, 127.0.0.1 is the container's own loopback. There, the host's address on the task network
goes in `listen`, and the rig gives the container that address as a hostname (`extra_hosts`).

## Tests

`test/meter.test.ts` runs the proxy against the fake model standing in for the providers. It has a test for each
finding of the security review, plus what the proxy did before: the key in place of the token, usage counted,
refusals without an open run, and a whole Invincible-agent run carried through.
