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
    - `POST /runs` with `{run, capUsd, upstreams?, dayCapUsd?, client?}`; `client` is the harness its requests come
      from, `invincible-agent` by default (see "Other harnesses");
    - `DELETE /runs/<token>`;
    - `GET /runs`: the open runs by name, never a token. Each has `capUsd`, `spentUsd`, `reservedUsd`, `inFlight`,
      `requests`, `stopped` (a reply came at a non-standard speed or tier), `refused` (its requests refused for its
      own cap or day cap, `runCap`, and for the day's, `dayCap`, the day's checked first; and for a full slot, the
      meter's, `busy`, or its own, `runBusy`, the meter's checked first) and `client`. A closed run isn't listed, and
      closing one answers its `spentUsd`, `requests` and `refused`.
      `runs.example.json` shows the shape. The rig's `meter.sh` reads it to stop a batch whose run is stopped,
      refused or gone;
    - `GET /status`.
  - A run's token is 192 random bits and works only while the run is open. The runner and the agent only ever get
    the token.
  - Ultra is shared, so loopback is no trust boundary: the token is the gate.
  - Closing a run waits for its requests under way, for 30 seconds at most (`closeWaitMs`). Then it ends any still
    going: each is answered 409, or its connection goes, and its reservation is its cost.
- **One request per kind of provider.** Only a `POST` to `/<upstream>/chat/completions` (OpenAI-style) or to
  `/<upstream>/v1/messages` (Anthropic) is forwarded, with no query, to that upstream's `baseUrl` and nowhere else.
  - The request goes unchanged, except that the run's token is replaced by the key.
  - Redirects aren't followed.
  - Every other method or path gets a 404 and goes nowhere.
- **What may be asked.** Only what Invincible-agent itself sends, so that nothing in a request can raise its price
  past its worst case.
  - **The fields:** exactly the fields of IA's own requests, which carry each family's normal settings
    (`test/golden/requests`; `BODY_FIELDS`, and `NESTED_FIELDS` for the keys inside object fields).
    - OpenAI-style: `model`, `messages`, `stream`, `stream_options` (`include_usage` only), `tools`, `max_tokens`,
      `thinking` (`type` only).
    - Anthropic: `model`, `max_tokens`, `stream`, `system`, `messages`, `tools`, `output_config` (`effort` only).

    Any other field is refused by name, dotted when nested (`output_config.task_budget`). That covers `speed` (fast
    mode, twice the price), `n` above 1, `service_tier`, `inference_geo`, `fallbacks`, `context_management` and
    top-level `cache_control`. IA's optional `temperature`, which it sends only when its flags say so, is refused
    too, until a golden request carries it. Two such fields are carried:
    - `thinking`, DeepSeek's switch (`INVINCIBLE_AGENT_THINKING`, `deepseek-thinking-off.json`): its `enabled` is
      Flash's default, and its `disabled` only shortens the reply.
    - `reasoning_effort`, DeepSeek's effort (`INVINCIBLE_AGENT_EFFORT`, `deepseek-effort-low.json`), by a rule of its
      own (`EFFORT`): only from IA's own runs, only on the `deepseek` upstream, and only at a level that can't raise
      the bill above DeepSeek's default: `none` (thinking off), `low`, or `high`, the default itself. `max`, `xhigh`
      and any other value are refused by name (400, `meter: reasoning_effort "max" isn't allowed: …`). Anywhere else
      it is refused as a field IA doesn't send.
  - **No beta headers** (`anthropic-beta`), not even an empty one: each can switch on a feature the worst case doesn't
    cover. Only `anthropic-version` is passed on.
- **Other harnesses.** A run opened with `client` `claude-code` or `opencode` may send what that harness sends beyond
  IA's own requests (`CLIENTS` in `proxy.ts`, read off one captured request of each, `test/fixtures/meter-clients`),
  and only to DeepSeek's upstreams: `claude-code` to `deepseek-anthropic`, `opencode` to `deepseek`. Any other
  upstream is refused (403) for such a run.
  - `claude-code`: the fields `metadata.user_id`, `thinking.{type,display,budget_tokens}` (a budget a whole number above
    0, reserved on top of `max_tokens`) and `context_management.edits`, each edit a `clear_thinking_20251015` with
    `type` and `keep` alone (compaction, billed apart from the reply's counts, is refused); the query `?beta=true`,
    which stays at the meter; and these `anthropic-beta` values, passed on: `interleaved-thinking-2025-05-14`,
    `context-management-2025-06-27`, `mid-conversation-tool-changes-2026-07-01`, `advanced-tool-use-2025-11-20`,
    `effort-2025-11-24`. `claude-code-20250219` and `thinking-token-count-2026-05-13`, which Claude Code sends and
    Anthropic's reference doesn't document, are kept from the provider. Any other value is refused.
  - `opencode`: a request without `max_tokens` (its title request) is reserved at 1M tokens, the most any request may
    ask: the provider's default output isn't something IA's table can vouch for.
  - **Inline content only:** the block and part types IA sends, with images in base64 (Anthropic) or as `data:` URLs
    (OpenAI-style). An image or document the provider would fetch itself, from a URL or a file, is refused.
  - The model must be one the upstream lists, exactly.
  - `max_tokens` must be a whole number; with `max_completion_tokens` as well, the larger counts.
  - Server-side tools are refused: for Anthropic, a tool with a `type` other than `custom`, `mcp_servers` or
    `container`; for OpenAI-style providers, a tool that isn't a `function`.
  - A body over 6 MB is refused: one large image's base64 fits under it, with the rest of a request.
- **What comes back.** A reply that reports a speed or service tier other than the standard one (`usage.speed` or
  `usage.service_tier` for Anthropic, `service_tier` for OpenAI-style) stops its run: no more of its requests go out.
  - The reply goes no further: the client gets a fixed 502 if nothing had been passed on yet, or loses its connection.
  - It costs at least twice its own counts (fast mode's price) and at least its reservation.
- **Caps (HTTP 402).** Every request reserves its worst case before it is forwarded, in one synchronous step, so
  requests in parallel can't overshoot a cap.
  - **The worst case:** each byte of the body counts as a prompt token at the dearest input rate (for Anthropic, an
    hour-long cache write). Each image is added at the most an image costs on that upstream (`imageTokens`), since a
    small image's base64 can be far fewer bytes than its tokens. The install sets it from each provider's documents:
    4,784 for Anthropic (its high-resolution tier) and 2,240 for Gemini (Gemini 4's `ultra_high` media resolution), and
    none for DeepSeek. An upstream without it gets 4,784. Then comes `max_tokens` of output, at the hour's price.
    Where a provider doesn't say its thinking stays inside `max_tokens`, its upstream's `thinkingAllowance` is added
    to the output. Gemini's is 65,536: Google's thinking page says `max_output_tokens` includes thought tokens, but
    only for its own API, not the OpenAI-compatible endpoint. It stays until the usage shapes settle it.
  - **A run** is refused once its spend and reservations would pass its cap.
  - **A run's own day cap** (`dayCapUsd`, optional): a run opened with one can stay open across days, one token for
    weeks, and its spend for each UTC day stays within it. A request counts on the UTC day it is reserved on, when it
    settles too. One that would pass today's remaining is refused (402, "this run's spend for today (UTC) is at its
    day cap"), and the run goes on the next day. Without `dayCapUsd`, a run is held as before.
    - **Reopened, after a restart say:** a run opened with `dayCapUsd` starts its day from what the ledger shows its
      name spent today. That counts as the restored day counts: today's spend lines, and today's reservations with no
      spend line, at their worst.
    - **So it stays within its day cap** across a restart, and the day's check counts only what it has left today.
    - **A day already spent in full** opens, and refuses until 00:00 UTC.
    - **Another run name starts from nothing.**
  - **The day (UTC)** is refused once the day's spend and reservations would pass the day's cap. A run opens only if
    what open runs could still spend today leaves room for its cap: all of what is left of each run's cap, or, for a
    run with a day cap, no more than is left of that today. So a $20 run with a $2 day cap opens under a $2 day cap.
  - **After the reply,** the reservation becomes the provider's own count, priced with cache writes by their lifetime
    (5 minutes at 1.25× input, an hour at 2×). It stays whole when the reply's counts can't be read: a non-number,
    a broken stream, a timeout, the client gone, or an Anthropic-style stream with no output count after its
    `message_start` (whose own counts are partial).
- **Limits.**
  - **Slots:** at most 8 requests are under way at once, and 4 for any one run (`maxInFlightPerRun`), so one run can't
    take them all; 429 past either. A request takes its slot before its body is
    read, so 8 bodies at most are ever in memory, and the unit caps the service at `MemoryMax=1G`.
  - **One deadline per request,** 15 minutes, start to end: its body coming in, the provider's reply, and that reply's
    delivery to the client. Past it, the provider call stops and the reservation is the cost. A client still sending
    gets 408, one waiting for the provider gets 504, and one reading the reply loses its connection. Either way the
    slot is free again.
  - The client's reading speed is respected, up to that deadline.
- **Errors.**
  - The proxy's own errors are fixed text, never an exception's or a provider's.
  - A provider's error reply goes back capped at its first 16 KB, which hold what Invincible-agent reads there (a
    context that's too long, a rate limit). The rest is never read.
  - A provider's error text goes into no record.
- **No key switch.** No other key is ever tried on its own. Using the spare key means changing the config.
- **Records** under `stateDir`, mode 600, with every logged field capped:
  - `ledger.jsonl`: opened runs, each request's reservation (written before it goes out) and then its cost, and closed
    runs. The day's and the month's spend survive a restart. A reservation with no cost after it, from a request
    under way when the proxy stopped, counts in full.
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
- **Node:** `NODE` must be root's all the way up: the file, and every folder above it, root's and writable by no one
  else. A root-owned file in a folder another user can write (`/tmp`, a home) could be swapped between the check and
  its use, so it is refused. `NODE` is checked before it is run even once.
- **The checkout:** `CHECKOUT` must be root's throughout. That covers every folder above it, and every file and folder
  in it, each root's and writable by no one else. A clone or a `git archive` that root made, say under
  `/root/invincible-bench/`, passes.
- **The commit:** from a git checkout, the proxy's files must be as its commit has them. From a `git archive`, which
  has no `.git`, set `COMMIT` to the full commit it was archived from. Either way, `/opt/invmeter/COMMIT` names what is
  installed.
- **Install:** it installs `NODE` and the proxy's code (`proxy.ts`, plus IA's `models.ts` and `credentials.ts`)
  into `/opt/invmeter`, root's.
- **User:** it creates `invmeter`.
- **Config:** it writes `/etc/invmeter/meter.json` (0640 root:invmeter), so invmeter can read the config but can't
  change it. Root never writes into a folder invmeter owns.
- **Unit:** it installs `invmeter.service` from the unit's text in the script itself, never from the checkout. It adds
  a `LoadCredential=` line for each key in `/root/invincible-bench/keys/` that is there.
- **Sandbox:** the unit runs as `User=invmeter` with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`,
  `PrivateTmp`, an empty `CapabilityBoundingSet`, `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`, and write
  access to its own state folder only.

It starts nothing. `systemctl start invmeter` and `systemctl stop invmeter` do that, with no PID files.

**For TB2 task containers.** From a container, 127.0.0.1 is the container's own loopback.
- **The task network:** the rig's `bench/meter.sh net` makes `invbench-meter-net`, 172.31.242.0/24. Its gateway,
  172.31.242.1, is the host's address on it.
- **The listen address:** `TASK_NET_ADDR=172.31.242.1` makes the proxy listen there as well as on loopback. Only a plain
  IPv4 address is taken.
- **The unit:** it orders itself after `docker.service`. That is ordering only: docker isn't pulled in, and a bind that
  fails stays failed.
- **Hostnames:** the rig maps the providers' real hostnames to that address in each container (`extra_hosts`), so
  Invincible-agent's host-based choices hold. It posts to `http://api.anthropic.com:8787/anthropic/v1/messages`, for
  example.
- **The operator's order:**
  1. `bench/meter.sh net`
  2. this install with `TASK_NET_ADDR=172.31.242.1`
  3. `systemctl start invmeter` (the bind needs the address)
  4. `bench/meter.sh check`

**For the traps runner.** `bench/traps/paid/deepseek-aa.sh` runs its arms as `invbuild`, which Ultra's egress filter
(`/etc/invapp-egress.nft`) lets reach loopback TCP only on 32768-60999. The proxy's `PORT`, 8787, refuses it.
- **The traps port:** `TRAPS_PORT` (default 38787) makes the proxy listen on `127.0.0.1:TRAPS_PORT` as well, and
  `deepseek-aa.sh`'s `METER` defaults to it. The install refuses a port outside 32768-60999, or the same as `PORT`.
  `TRAPS_PORT=""` leaves it out.
- **Why one install has both:** TB2 task containers need `172.31.242.1:PORT` and the traps need a loopback port in
  invbuild's range. One `PORT` couldn't serve both: on 9 Dec the proxy was installed with `PORT=38787` for the traps and
  no `TASK_NET_ADDR`, and on 12 Dec a reinstall for the containers put it back on 8787, so a traps batch's 108 runs were
  all refused at their first request, at $0.
- **The check before a batch:** `deepseek-aa.sh` stops before opening its run unless the proxy answers `invbuild` over
  HTTP at `METER`, and `bench/plans/quality_rule.py traps` gives no verdict (exit 3) for an arm none of whose runs
  reached the model.

## Tests

`test/meter.test.ts` runs the proxy against the fake model standing in for the providers. It has a test for each
finding of the security review, plus what the proxy did before: the key in place of the token, usage counted,
refusals without an open run, and a whole Invincible-agent run carried through.
