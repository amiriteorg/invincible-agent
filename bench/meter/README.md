# The metering proxy

Paid eval runs on a shared host go through this proxy. It holds the providers' keys, so the agent never has one, and
it holds the spend caps.

- **Keys.** The keys are files only the proxy's own system user (`invmeter`) can read, mode 600. The proxy won't
  start with a key file anyone else can read.
- **Tokens.** A run gets a random token instead of a key, through a control socket: `POST /runs` with `{run, capUsd,
  upstreams?}`. Only the runner's group can reach that socket. The token works only while its run is open
  (`DELETE /runs/<token>` closes it). Ultra is shared, so loopback is no trust boundary; the token is the gate.
- **Forwarding.** A request to `/<upstream>/<path>` goes to that upstream's `baseUrl/<path>` unchanged, except that
  the run's token is swapped for the provider's key: `Authorization: Bearer` for an OpenAI-style upstream,
  `x-api-key` for an Anthropic-style one. Redirects aren't followed, so a key can't go to another host.
- **Counting.** The provider's own token counts are read from each reply (the stream's `usage`, or Anthropic's
  `message_start` and `message_delta` events) and priced. A model with no known price is refused before any call, so
  every cap can hold.
  - **Prices:** Invincible-agent's own price table, with `prices` in the config over it.
  - **A failed call** costs nothing.
  - **A successful call with no counts** is charged whatever its run had left.
- **Caps, enforced with HTTP 402:**
  - **A run's:** once a run has spent its cap, its next request is refused.
  - **The day's** (UTC), over every upstream:
    - a run opens only if the day's spend, plus what open runs could still spend, plus its cap stays within the cap;
    - once the day's spend reaches the cap, every request is refused.
  - **Overshoot:** a request already under way when a cap is reached can overshoot it by its own cost. Invincible-agent's
    `--max-budget-usd` already checks each request's worst case first.
- **A spare key** (`spareKeyFile`) is used only after the provider refuses the first key (401 or 403), and from
  then on. The switch is logged.
- **Records.** Under `stateDir`, mode 600:
  - `ledger.jsonl` holds the opened runs, each request's cost and the closed runs. The day's and the month's spend
    survive a restart; open runs don't, since their tokens end with the process.
  - `requests.jsonl` holds each request's time, run, upstream, host, model, status, token counts and cost.

  Headers, bodies and keys are never written. `GET /status` on the control socket gives the day's spend and cap,
  the open runs, and each upstream's month to date. The month to date is the figure to read against a plan's
  credits, such as Gemini's.

## Config

```json
{
  "listen": ["127.0.0.1:8787"],
  "control": "/run/invmeter/control.sock",
  "stateDir": "/var/lib/invmeter/state",
  "dayCapUsd": 40,
  "upstreams": {
    "deepseek": {"baseUrl": "https://api.deepseek.com", "format": "openai", "keyFile": "/var/lib/invmeter/keys/deepseek"},
    "gemini": {"baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai", "format": "openai",
               "keyFile": "/var/lib/invmeter/keys/gemini", "spareKeyFile": "/var/lib/invmeter/keys/gemini-2"}
  },
  "prices": {"gemini-4-neon": {"input": 3, "output": 15, "cacheRead": 0.15}}
}
```

**Pointing IA at the proxy:** use `--base-url http://127.0.0.1:8787/deepseek`, put the run's token in the variable
`--api-key-env` names, and pass `--max-budget-usd` to match the run's cap.

**From a task's container,** 127.0.0.1 is the container's own loopback. In that case:
- add the host's address on the task network to `listen`;
- the rig gives the container that address as a hostname (`extra_hosts`), as blocked runs do for the filter.

## Running it on Ultra

`install-ultra.sh` holds the root step, for the operator to read and run. It:
- creates the `invmeter` system user;
- copies the named keys from `/root/invincible-bench/keys/` as 0600 files `invmeter` owns;
- makes the control socket's folder, which only the runner's group can enter;
- writes the config.

It starts nothing. It prints the commands that start and stop the proxy in a paid window.

## Tests

`test/meter.test.ts` runs the proxy against the fake model, which stands in for an OpenAI-style and an
Anthropic-style provider. It checks:
- the key in place of the token;
- usage counted from both styles of stream;
- refusals without an open run's token;
- a run's cap and the day's cap;
- a model with no price;
- the spare key;
- a key file others could read;
- a whole Invincible-agent run carried through, with the proxy's count equal to IA's own.
