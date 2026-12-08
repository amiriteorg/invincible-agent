"""Routes through the metering proxy: the table, the files that must agree with it, the adapter's
record of each trial's route, and the summary (the adapter's tests need Harbor; skipped without it)."""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

BENCH = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BENCH))

from invbench import model_route  # noqa: E402
from invbench.model_route import (  # noqa: E402
    METER_ADDRESS,
    METER_NETWORK,
    METER_PORT,
    PROVIDERS,
    RouteError,
    meter_route,
    trial_record,
)

try:
    from invbench.agents.invincible import InvincibleAgent
except ImportError as exc:
    InvincibleAgent = None
    SKIP = f"Harbor not importable: {exc}"
else:
    SKIP = ""

TOKEN = "meter-" + "ab" * 24


class RouteTableTest(unittest.TestCase):
    def test_gemini_through_ai_studios_openai_endpoint(self):
        r = meter_route("invincible-agent", "gemini/models/gemini-4-neon")
        self.assertEqual(r["base_url"], "http://generativelanguage.googleapis.com:8787/gemini")
        self.assertEqual(r["model"], "models/gemini-4-neon")
        self.assertEqual(r["api_format"], "openai_chat_completions")
        self.assertEqual(r["upstream"], "gemini")
        self.assertEqual(r["host"], "generativelanguage.googleapis.com")
        self.assertEqual(r["endpoint"], "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions")
        self.assertEqual(r["proxy"], "172.31.242.1:8787")

    def test_claude_through_anthropics_messages(self):
        r = meter_route("invincible-agent", "anthropic/claude-opus-5-5")
        self.assertEqual(r["base_url"], "http://api.anthropic.com:8787/anthropic")
        self.assertEqual((r["model"], r["api_format"]), ("claude-opus-5-5", "anthropic_messages"))
        self.assertEqual(r["endpoint"], "https://api.anthropic.com/v1/messages")

    def test_deepseek_through_the_proxy_for_parity(self):
        r = meter_route("invincible-agent", "deepseek/deepseek-flash")
        self.assertEqual(r["base_url"], "http://api.deepseek.com:8787/deepseek")
        self.assertEqual((r["model"], r["upstream"]), ("deepseek-flash", "deepseek"))

    def test_the_base_url_keeps_the_providers_host(self):
        # Invincible-agent decides images, Anthropic's thinking blocks and its reasoning checks by
        # the base URL's host, so the route must not hide it behind a name of the rig's.
        for name, p in PROVIDERS.items():
            r = meter_route("invincible-agent", f"{name}/m")
            self.assertTrue(r["base_url"].startswith(f"http://{p.host}:{METER_PORT}/"), r)
            self.assertEqual(r["host"], p.host)

    def test_refusals(self):
        with self.assertRaisesRegex(RouteError, "only invincible-agent"):
            meter_route("claude-code", "anthropic/claude-opus-5-5")
        with self.assertRaisesRegex(RouteError, "no upstream for 'openai'"):
            meter_route("invincible-agent", "openai/gpt-x")
        with self.assertRaisesRegex(RouteError, "not provider/model"):
            meter_route("invincible-agent", "gemini-4-neon")

    def test_only_deepseek_may_also_go_direct(self):
        self.assertEqual({n for n, p in PROVIDERS.items() if p.direct}, {"deepseek"})

    def test_shell_assignments_read_back_in_bash(self):
        bash = shutil.which("bash")
        if bash is None:
            self.skipTest("no bash")
        out = model_route.shell("invincible-agent", "gemini/models/gemini-4-neon")
        read = subprocess.run(
            [bash, "-c", 'eval "$1"; printf "%s\\n" "$METER_BASE_URL" "$METER_ROUTE_JSON" "$METER_ADDRESS"', "x", out],
            capture_output=True, text=True, check=True,
        ).stdout.splitlines()
        self.assertEqual(read[0], "http://generativelanguage.googleapis.com:8787/gemini")
        self.assertEqual(json.loads(read[1])["model"], "models/gemini-4-neon")
        self.assertEqual(read[2], METER_ADDRESS)

    def test_cli_exit_codes(self):
        with mock.patch("sys.stdout"), mock.patch("sys.stderr"):
            self.assertEqual(model_route.main(["shell", "--harness", "invincible-agent", "--model", "anthropic/claude-haiku-5-5"]), 0)
            self.assertEqual(model_route.main(["shell", "--harness", "droid", "--model", "anthropic/claude-haiku-5-5"]), 1)
            self.assertEqual(model_route.main(["meter-env"]), 0)


class TrialRecordTest(unittest.TestCase):
    def test_direct(self):
        r = trial_record("https://api.deepseek.com", "deepseek-flash", "openai_chat_completions", None)
        self.assertEqual(r, {"via": "direct", "host": "api.deepseek.com",
                             "endpoint": "https://api.deepseek.com/chat/completions",
                             "model": "deepseek-flash", "api_format": "openai_chat_completions"})

    def test_through_the_proxy(self):
        route = meter_route("invincible-agent", "anthropic/claude-sonnet-5-5")
        r = trial_record(route["base_url"], "claude-sonnet-5-5", "anthropic_messages", route)
        self.assertEqual(r["via"], "metering proxy")
        self.assertEqual(r["host"], "api.anthropic.com")
        self.assertEqual(r["endpoint"], "https://api.anthropic.com/v1/messages")
        self.assertEqual(r["upstream"], "anthropic")
        self.assertEqual(r["base_url"], "http://api.anthropic.com:8787/anthropic")
        self.assertEqual(r["model"], "claude-sonnet-5-5")

    def test_a_trial_off_the_route_is_refused(self):
        route = meter_route("invincible-agent", "gemini/models/gemini-4-neon")
        with self.assertRaisesRegex(RouteError, "not the run's route"):
            trial_record("https://generativelanguage.googleapis.com/v1beta/openai", "models/gemini-4-neon",
                         "openai_chat_completions", route)
        with self.assertRaisesRegex(RouteError, "not the run's route"):
            trial_record(route["base_url"], "gemini-4-neon", "openai_chat_completions", route)


class FilesAgreeTest(unittest.TestCase):
    """The overlay, the block overlays and the proxy's install step must match the table."""

    def overlay_hosts(self, name: str) -> dict[str, str]:
        text = (BENCH / "compose" / name).read_text(encoding="utf-8")
        return dict(m.split(":") for m in re.findall(r'"([a-z0-9.-]+:[0-9.]+)"', text))

    def test_the_overlay_sends_every_providers_host_to_the_proxy(self):
        self.assertEqual(self.overlay_hosts("meter.yaml"), {p.host: METER_ADDRESS for p in PROVIDERS.values()})

    def test_the_overlay_joins_the_meter_network(self):
        text = (BENCH / "compose" / "meter.yaml").read_text(encoding="utf-8")
        self.assertIn(f"name: {METER_NETWORK}", text)
        self.assertRegex(text, r"networks:\n\s+- default\n\s+- invbench-meter\n")
        self.assertIn("external: true", text)

    def test_the_block_overlays_leave_the_providers_alone(self):
        # A blocked run through the proxy uses both overlays; a host in both would resolve twice.
        meter = set(self.overlay_hosts("meter.yaml"))
        for name in ("benchmark-block.yaml", "swe-bench-block.yaml"):
            self.assertFalse(meter & set(self.overlay_hosts(name)), name)

    def test_the_meter_subnet_is_not_a_filters(self):
        filters = (BENCH / "filter.sh").read_text(encoding="utf-8")
        for subnet in re.findall(r"SUBNET=([0-9./]+)", filters):
            self.assertNotEqual(subnet, model_route.METER_SUBNET)

    @unittest.skipUnless((BENCH / "meter" / "install-ultra.sh").is_file(), "the proxy's install step is not on this branch")
    def test_the_proxys_upstreams_are_the_tables(self):
        text = (BENCH / "meter" / "install-ultra.sh").read_text(encoding="utf-8")
        paths = {"openai": "/chat/completions", "anthropic": "/v1/messages"}
        formats = {"openai": "openai_chat_completions", "anthropic": "anthropic_messages"}
        for name, p in PROVIDERS.items():
            m = re.search(rf'"{name}": \{{"baseUrl": "([^"]+)", "format": "(\w+)"', text)
            self.assertIsNotNone(m, name)
            self.assertEqual(m.group(1) + paths[m.group(2)], p.endpoint, name)
            self.assertEqual(formats[m.group(2)], p.api_format, name)
        self.assertIn('"models/gemini-4-neon"', text)

    @unittest.skipUnless((BENCH / "meter" / "install-ultra.sh").is_file(), "the proxy's install step is not on this branch")
    def test_the_proxy_listens_where_task_containers_look(self):
        # The install step's TASK_NET_ADDR puts the proxy on the meter network at the port the routes use.
        text = (BENCH / "meter" / "install-ultra.sh").read_text(encoding="utf-8")
        self.assertIn(f"PORT=${{PORT:-{METER_PORT}}}", text)
        self.assertIn('LISTEN="$LISTEN, \\"$TASK_NET_ADDR:$PORT\\""', text)
        self.assertIn(f"TASK_NET_ADDR={METER_ADDRESS}", text)
        readme = (BENCH / "meter" / "README.md").read_text(encoding="utf-8")
        self.assertIn(f"`TASK_NET_ADDR={METER_ADDRESS}`", readme)
        self.assertIn(f"`{METER_NETWORK}`, {model_route.METER_SUBNET}", readme)


class FakeEnvironment:
    """Records what the adapter runs in the container."""

    def __init__(self):
        self.execs: list[dict] = []
        self.uploads: list[tuple[str, str]] = []

    async def exec(self, command, user=None, env=None, cwd=None, timeout_sec=None):
        self.execs.append({"command": command, "user": user, "env": dict(env or {})})
        return SimpleNamespace(return_code=0, stdout="", stderr="")

    async def upload_file(self, local, remote):
        self.uploads.append((str(local), str(remote)))


@unittest.skipIf(InvincibleAgent is None, SKIP)
class AdapterRouteTest(unittest.TestCase):
    def run_agent(self, model: str, route: dict | None, *, base_url: str, api_format: str, key_env: str, key: str):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        env = {key_env: key, "INVBENCH_MODEL_ROUTE": json.dumps(route) if route else ""}
        with mock.patch.dict(os.environ, env):
            agent = InvincibleAgent(
                logs_dir=Path(tmp.name), model_name=model, base_url=base_url, model_api_format=api_format,
                model_api_key_name=key_env,
            )
            environment = FakeEnvironment()
            context = SimpleNamespace(metadata=None, n_input_tokens=None, n_cache_tokens=None,
                                      n_output_tokens=None, cost_usd=None)
            asyncio.run(agent.run("Say hello.", environment, context))
            agent.populate_context_post_run(context)
        command = environment.execs[-1]
        return command, context.metadata["model_route"]

    def through_proxy(self, model: str):
        route = meter_route("invincible-agent", model)
        return route, self.run_agent(model, route, base_url=route["base_url"], api_format=route["api_format"],
                                     key_env="INVBENCH_METER_TOKEN", key=TOKEN)

    def test_gemini(self):
        route, (command, record) = self.through_proxy("gemini/models/gemini-4-neon")
        self.assertIn("--model models/gemini-4-neon --provider openai "
                      "--base-url http://generativelanguage.googleapis.com:8787/gemini", command["command"])
        self.assertEqual(list(command["env"].values()), [TOKEN])   # the token, and only the token
        self.assertEqual(record["host"], "generativelanguage.googleapis.com")
        self.assertEqual(record["endpoint"], route["endpoint"])
        self.assertEqual(record["model"], "models/gemini-4-neon")
        self.assertEqual(record["via"], "metering proxy")

    def test_claude(self):
        _, (command, record) = self.through_proxy("anthropic/claude-opus-5-5")
        self.assertIn("--model claude-opus-5-5 --provider anthropic "
                      "--base-url http://api.anthropic.com:8787/anthropic", command["command"])
        self.assertEqual(list(command["env"].values()), [TOKEN])
        self.assertEqual((record["host"], record["model"]), ("api.anthropic.com", "claude-opus-5-5"))
        self.assertEqual(record["endpoint"], "https://api.anthropic.com/v1/messages")

    def test_deepseek_through_the_proxy(self):
        _, (command, record) = self.through_proxy("deepseek/deepseek-flash")
        self.assertIn("--provider openai --base-url http://api.deepseek.com:8787/deepseek", command["command"])
        self.assertEqual(record["upstream"], "deepseek")

    def test_deepseek_direct_records_its_route_too(self):
        command, record = self.run_agent("deepseek/deepseek-flash", None, base_url="https://api.deepseek.com",
                                         api_format="openai_chat_completions", key_env="DEEPSEEK_API_KEY",
                                         key="sk-test-key")
        self.assertIn("--base-url https://api.deepseek.com ", command["command"])
        self.assertEqual(record, {"via": "direct", "host": "api.deepseek.com",
                                  "endpoint": "https://api.deepseek.com/chat/completions",
                                  "model": "deepseek-flash", "api_format": "openai_chat_completions"})

    def test_a_trial_resolved_off_the_route_never_starts_the_agent(self):
        route = meter_route("invincible-agent", "gemini/models/gemini-4-neon")
        with self.assertRaisesRegex(RouteError, "not the run's route"):
            self.run_agent("gemini/models/gemini-4-neon", route,
                           base_url="https://generativelanguage.googleapis.com/v1beta/openai",
                           api_format="openai_chat_completions", key_env="INVBENCH_METER_TOKEN", key=TOKEN)


class SummaryRouteTest(unittest.TestCase):
    def make_job(self, root: Path, trial_routes: list[dict | None], meter_run: dict | None) -> Path:
        job = root / "job-1"
        job.mkdir()
        route = meter_route("invincible-agent", "gemini/models/gemini-4-neon")
        (job / "result.json").write_text("{}")
        (job / "invbench-run.json").write_text(json.dumps({
            "harness": "invincible-agent", "model": "gemini/models/gemini-4-neon", "route": "openai",
            "model_route": route, "started_utc": "2026-12-09T10:00:00Z", "finished_utc": "2026-12-09T11:00:00Z",
        }))
        if meter_run:
            (job / "meter-run.json").write_text(json.dumps(meter_run))
        for i, r in enumerate(trial_routes):
            t = job / f"task-{i}__abc{i}"
            t.mkdir()
            (t / "result.json").write_text(json.dumps({
                "task_name": f"task-{i}", "trial_name": f"task-{i}__abc{i}",
                "agent_info": {"name": "invincible-agent", "version": "0.1.0"},
                "agent_result": {"n_input_tokens": 10, "n_output_tokens": 5, "cost_usd": 0.01,
                                 "metadata": {"model_route": r}},
                "verifier_result": {"rewards": {"reward": 1.0}},
                "started_at": "2026-12-09T10:00:00Z", "finished_at": "2026-12-09T10:10:00Z",
            }))
        return job

    def test_the_summary_gives_each_trials_route_and_the_proxys_count(self):
        from invbench.summarize import PriceBook, DEFAULT_PRICES, summarize, render_markdown
        route = meter_route("invincible-agent", "gemini/models/gemini-4-neon")
        good = trial_record(route["base_url"], "models/gemini-4-neon", "openai_chat_completions", route)
        off = dict(good, endpoint="https://example.invalid/chat/completions")
        with tempfile.TemporaryDirectory() as d:
            job = self.make_job(Path(d), [good, off, None],
                                {"run": "x", "upstream": "gemini", "capUsd": 5.0, "spentUsd": 0.42, "requests": 17})
            s = summarize(job, PriceBook.load(DEFAULT_PRICES))
        self.assertEqual(s["model_route"]["upstream"], "gemini")
        by_task = {t["task"]: t for t in s["trials"]}
        self.assertEqual(by_task["task-0"]["model_route"]["host"], "generativelanguage.googleapis.com")
        self.assertIsNone(by_task["task-2"]["model_route"])
        self.assertEqual(s["trials_off_route"], ["task-1"])
        self.assertEqual(s["meter_run"]["spentUsd"], 0.42)
        md = render_markdown(s)
        self.assertIn("through the metering proxy (upstream gemini)", md)
        self.assertIn("1 trials recorded another route", md)
        self.assertIn("counted 17 requests and $0.42 for this run, against its $5.00 cap", md)

    def test_a_direct_run_has_no_route_lines(self):
        from invbench.summarize import PriceBook, DEFAULT_PRICES, summarize
        with tempfile.TemporaryDirectory() as d:
            job = self.make_job(Path(d), [None], None)
            meta = json.loads((job / "invbench-run.json").read_text())
            meta["model_route"] = None
            (job / "invbench-run.json").write_text(json.dumps(meta))
            s = summarize(job, PriceBook.load(DEFAULT_PRICES))
        self.assertIsNone(s["model_route"])
        self.assertEqual(s["trials_off_route"], [])
        self.assertIsNone(s["meter_run"])


if __name__ == "__main__":
    unittest.main()
