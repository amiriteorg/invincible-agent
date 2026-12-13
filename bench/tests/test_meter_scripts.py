"""bench/run.sh and bench/meter.sh through the metering proxy, run for real in a sandbox.

Docker, Harbor, the proxy's control socket and the root check are fakes. No model is called, no
container starts and nothing runs as root. These tests need bash 4 or later and curl; they are
skipped without them.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import socketserver
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
RUNS_EXAMPLE = BENCH / "meter" / "runs.example.json"   # the proxy's GET /runs, as its tests pin it
TOKEN = "meter-" + "cd" * 24
NET_OK = "172.31.242.0/24 172.31.242.1"


def _bash() -> str | None:
    bash = shutil.which("bash")
    if bash is None:
        return None
    major = subprocess.run([bash, "-c", "echo ${BASH_VERSINFO[0]}"], capture_output=True, text=True).stdout
    return bash if major.strip().isdigit() and int(major) >= 4 else None


BASH = _bash()
CURL = shutil.which("curl")
PGREP = shutil.which("pgrep")
SKIP = "needs bash 4+ and curl"


def _script(path: Path, text: str) -> None:
    path.write_text(textwrap.dedent(text).lstrip(), encoding="utf-8")
    path.chmod(0o755)


class Sandbox:
    """A temp BENCH_ROOT with a stand-in venv, and fake commands first on PATH."""

    def __init__(self, test: unittest.TestCase):
        tmp = Path(tempfile.mkdtemp(prefix="invbench-meter-"))
        test.addCleanup(shutil.rmtree, tmp, True)
        self.tmp = tmp
        self.root = tmp / "root"
        self.bin = tmp / "bin"
        self.log = tmp / "calls.log"
        self.capture = tmp / "capture.json"
        venv_bin = self.root / "tools" / "venv" / "bin"
        venv_bin.mkdir(parents=True)
        self.bin.mkdir()
        (venv_bin / "python").symlink_to(sys.executable)
        _script(venv_bin / "harbor", f"""
            #!{sys.executable}
            import json, os, sys
            argv = sys.argv[1:]
            if argv[:1] == ["--version"]:
                print("harbor 0.28.0")
                sys.exit(0)
            keys = ["INVBENCH_METER_TOKEN", "INVBENCH_MODEL_ROUTE", "DEEPSEEK_API_KEY", "GEMINI_API_KEY",
                    "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]
            with open(os.environ["FAKE_CAPTURE"], "w") as fh:
                json.dump({{"argv": argv, "env": {{k: os.environ.get(k) for k in keys}}}}, fh)
            if "--dry-run" not in argv:
                job = os.path.join(argv[argv.index("--jobs-dir") + 1], argv[argv.index("--job-name") + 1])
                os.makedirs(job, exist_ok=True)
                with open(os.path.join(job, "result.json"), "w") as fh:
                    fh.write("{{}}")
            """)
        _script(self.bin / "id", """
            #!/bin/sh
            if [ "$1" = -u ]; then echo 0; else exec /usr/bin/id "$@"; fi
            """)
        _script(self.bin / "df", """
            #!/bin/sh
            printf 'Avail\\n 500G\\n'
            """)
        _script(self.bin / "ionice", """
            #!/bin/sh
            shift 2
            exec "$@"
            """)
        # No CI job on this host, as run.sh's CI gate asks it (pgrep -x Runner.Worker): under GitHub Actions the test
        # itself runs inside Runner.Worker, the real pgrep finds it, and the gate holds run.sh until the job ends, which
        # is never. Every other question (meter.sh's pgrep -P <pid> -f 'harbor run') goes to the real pgrep. The gate's
        # own behaviour is test_ci_gate.py's.
        _script(self.bin / "pgrep", f"""
            #!/bin/sh
            if [ "$1" = -x ] && [ "$2" = Runner.Worker ]; then exit 1; fi
            exec {PGREP or "pgrep-is-missing"} "$@"
            """)
        _script(self.bin / "docker", """
            #!/bin/sh
            echo "docker $*" >> "$FAKE_LOG"
            case "$1 $2" in
              "network inspect")
                for last in "$@"; do :; done
                if [ "$last" = invbench-meter-net ] && [ -n "$FAKE_METER_NET" ]; then
                  [ "$3" = -f ] && echo "$FAKE_METER_NET"
                  exit 0
                fi
                exit 1 ;;
              "network create") exit 0 ;;
              "run --rm") echo "probe: ${FAKE_PROBE_RC:-0}" >&2; exit "${FAKE_PROBE_RC:-0}" ;;
            esac
            if [ "$1" = inspect ] && [ -n "$FAKE_FILTER_UP" ]; then echo true; exit 0; fi
            case "$1" in ps) exit 0 ;; inspect|image) exit 1 ;; esac
            exit 0
            """)
        _script(self.bin / "curl", f"""
            #!/bin/sh
            echo "curl $*" >> "$FAKE_LOG"
            for a in "$@"; do
              case $a in
                http://172.31.242.1:8787/*)
                  [ -n "$FAKE_PROXY_UP" ] && printf '{{"error":{{"message":"meter: no such route"}}}}'
                  exit 0 ;;
              esac
            done
            exec {CURL} "$@"
            """)

    def env(self, **extra: str) -> dict[str, str]:
        env = {k: v for k, v in os.environ.items() if not k.startswith("INVBENCH_")}
        env.update(
            PATH=f"{self.bin}:{os.environ['PATH']}",
            BENCH_ROOT=str(self.root),
            INVBENCH_KEY_DIR=str(self.tmp / "no-keys"),   # a run through the proxy must never look here
            FAKE_LOG=str(self.log),
            FAKE_CAPTURE=str(self.capture),
            FAKE_METER_NET=NET_OK,
            FAKE_PROXY_UP="1",
        )
        env.update(extra)
        return env

    def calls(self) -> str:
        return self.log.read_text(encoding="utf-8") if self.log.is_file() else ""


@unittest.skipUnless(BASH and CURL, SKIP)
class RunShMeterTest(unittest.TestCase):
    def setUp(self):
        self.box = Sandbox(self)
        self.package = self.box.tmp / "ia.tgz"
        self.package.write_bytes(b"not really a tarball")

    def run_sh(self, model: str, *args: str, **env: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            [BASH, str(BENCH / "run.sh"), "invincible-agent", model, "--task", "regex-log",
             "--agent-package", str(self.package), "--concurrency", "1", *args],
            env=self.box.env(**env), capture_output=True, text=True, timeout=120,
        )

    def capture(self) -> dict:
        return json.loads(self.box.capture.read_text())

    def meter_env(self, **extra: str) -> dict[str, str]:
        # Real provider keys in the caller's environment: none may reach Harbor.
        return dict(INVBENCH_METER="1", INVBENCH_METER_TOKEN=TOKEN, DEEPSEEK_API_KEY="sk-real-deepseek-key",
                    GEMINI_API_KEY="real-gemini-key", GOOGLE_API_KEY="real-google-key",
                    ANTHROPIC_API_KEY="sk-ant-api-real-key", **extra)

    def test_gemini_through_the_proxy(self):
        run = self.run_sh("gemini/models/gemini-4-neon", **self.meter_env())
        self.assertEqual(run.returncode, 0, run.stderr)
        cap = self.capture()
        argv = " ".join(cap["argv"])
        self.assertIn("-m gemini/models/gemini-4-neon", argv)
        self.assertIn("--api-format openai_chat_completions --base-url "
                      "http://generativelanguage.googleapis.com:8787/gemini --api-key-name INVBENCH_METER_TOKEN", argv)
        self.assertIn(f"--extra-docker-compose {BENCH / 'compose' / 'meter.yaml'}", argv)
        self.assertNotIn("balance_key_env", argv)
        env = cap["env"]
        self.assertEqual(env["INVBENCH_METER_TOKEN"], TOKEN)
        self.assertEqual(json.loads(env["INVBENCH_MODEL_ROUTE"])["upstream"], "gemini")
        for key in ("DEEPSEEK_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"):
            self.assertIsNone(env[key], key)
        job = next((self.box.root / "jobs").iterdir())
        record = json.loads((job / "invbench-run.json").read_text())
        self.assertEqual(record["route"], "openai")
        self.assertEqual(record["model_route"]["endpoint"],
                         "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions")
        log = (self.box.root / "logs" / f"{job.name}.log").read_text()
        self.assertNotIn(TOKEN, run.stdout + run.stderr + log)
        # The route was checked before the run: the network, then the proxy's own 404.
        calls = self.box.calls()
        self.assertIn("docker network inspect -f", calls)
        self.assertIn("curl -s --max-time 10 http://172.31.242.1:8787/", calls)

    def test_claude_through_the_proxy_speaks_messages(self):
        run = self.run_sh("anthropic/claude-opus-5-5", **self.meter_env())
        self.assertEqual(run.returncode, 0, run.stderr)
        argv = " ".join(self.capture()["argv"])
        self.assertIn("--api-format anthropic_messages --base-url http://api.anthropic.com:8787/anthropic", argv)
        job = next((self.box.root / "jobs").iterdir())
        self.assertEqual(json.loads((job / "invbench-run.json").read_text())["route"], "anthropic")

    def test_gemini_and_claude_never_go_direct(self):
        for model in ("gemini/models/gemini-4-neon", "anthropic/claude-opus-5-5"):
            run = self.run_sh(model)
            self.assertEqual(run.returncode, 2)
            self.assertIn("runs only through the metering proxy", run.stderr)
            self.assertFalse(self.box.capture.exists())

    def test_only_invincible_agent_goes_through_the_proxy(self):
        run = subprocess.run(
            [BASH, str(BENCH / "run.sh"), "claude-code", "anthropic/claude-opus-5-5", "--task", "regex-log"],
            env=self.box.env(**self.meter_env()), capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(run.returncode, 2)
        self.assertIn("only invincible-agent runs through the metering proxy", run.stderr)

    def test_no_token_no_run(self):
        run = self.run_sh("gemini/models/gemini-4-neon", INVBENCH_METER="1")
        self.assertEqual(run.returncode, 2)
        self.assertIn("needs the open run's token", run.stderr)
        self.assertFalse(self.box.capture.exists())

    def test_no_route_no_run(self):
        for env, said in ((dict(FAKE_METER_NET=""), "no invbench-meter-net network"),
                          (dict(FAKE_METER_NET="172.31.243.0/24 172.31.243.1"), "not '172.31.242.0/24 172.31.242.1'"),
                          (dict(FAKE_PROXY_UP=""), "does not answer on 172.31.242.1:8787")):
            run = self.run_sh("gemini/models/gemini-4-neon", **self.meter_env(**env))
            self.assertEqual(run.returncode, 2, env)
            self.assertIn(said, run.stderr)
            self.assertFalse(self.box.capture.exists())

    def test_deepseek_direct_is_unchanged(self):
        run = self.run_sh("deepseek/deepseek-flash", "--dry-run")
        self.assertEqual(run.returncode, 0, run.stderr)
        argv = " ".join(self.capture()["argv"])
        self.assertIn("--api-format openai_chat_completions --base-url https://api.deepseek.com -i regex-log", argv)
        self.assertIn("balance_key_env=DEEPSEEK_API_KEY", argv)
        self.assertNotIn("meter.yaml", argv)
        self.assertNotIn("--api-key-name", argv)

    def test_deepseek_through_the_proxy_for_parity(self):
        run = self.run_sh("deepseek/deepseek-flash", **self.meter_env())
        self.assertEqual(run.returncode, 0, run.stderr)
        argv = " ".join(self.capture()["argv"])
        self.assertIn("--base-url http://api.deepseek.com:8787/deepseek --api-key-name INVBENCH_METER_TOKEN", argv)
        self.assertNotIn("balance_key_env", argv)   # no key here to read the balance with

    def overlays(self, **env: str) -> list[str]:
        """The Compose overlays a TB2 batch of Invincible-agent through the proxy passes Harbor (a dry run)."""
        run = self.run_sh("deepseek/deepseek-flash", "--dry-run", **self.meter_env(**env))
        self.assertEqual(run.returncode, 0, run.stderr)
        argv = self.capture()["argv"]
        return [argv[i + 1] for i, a in enumerate(argv) if a == "--extra-docker-compose"]

    def test_an_ab_batch_has_the_tb2_runs_overlays(self):
        # The TB2 runs had the Debian archive fix, set where they were launched (bench/README.md: INVBENCH_EXTRA_COMPOSE=
        # bench/compose/debian-archive.yaml). The 12 Dec A/B batches, launched without it by dev14-ab.sh's settings, hung
        # in agent setup's apt-get on 33 of 84 trials. However a TB2 batch is launched, it passes Harbor the same
        # overlays, the fix among them, once.
        tb2 = dict(INVBENCH_BENCHMARK="terminal-bench-2.0", INVBENCH_BLOCK_BENCHMARK="1", INVBENCH_NONINTERACTIVE="1",
                   INVBENCH_INSTALL_CACHE="1", INVBENCH_PEAK_HOLD="1")   # dev14-ab.sh's, effort-low.sh's and heldout-donegate.sh's
        fix = str(BENCH / "compose" / "debian-archive.yaml")
        ab = self.overlays(**tb2)
        comparison = self.overlays(**tb2, INVBENCH_EXTRA_COMPOSE=fix)
        self.assertEqual(sorted(ab), sorted(comparison), "an A/B batch and a TB2 comparison batch get the same overlays")
        self.assertEqual(ab.count(fix), 1, ab)
        self.assertEqual(comparison.count(fix), 1, comparison)

    def test_swe_bench_takes_no_tb2_overlay(self):
        overlays = self.overlays(INVBENCH_BENCHMARK="swe-bench-verified")
        self.assertNotIn(str(BENCH / "compose" / "debian-archive.yaml"), overlays)
        self.assertNotIn(str(BENCH / "compose" / "debian-mirrors.yaml"), overlays)

    def test_every_tb2_run_gets_the_mirrors_whatever_the_harness(self):
        # From 10 Dec 2026 18:00 UTC agent setup's apt-get outlasted Harbor's 360 s in Debian-based task containers (none in
        # 168 setups of 6-9 Dec; 50 of 96 on 12 Dec), for every harness: Claude Code lost 20 trials in a TB2 repeat. Every
        # TB2 task container gets the same mirrors, whichever harness runs and however the batch is launched.
        net = str(BENCH / "compose" / "debian-mirrors.yaml")
        tb2 = dict(INVBENCH_BENCHMARK="terminal-bench-2.0", INVBENCH_BLOCK_BENCHMARK="1", INVBENCH_NONINTERACTIVE="1",
                   INVBENCH_INSTALL_CACHE="1", INVBENCH_PEAK_HOLD="1")
        self.assertEqual(self.overlays(**tb2).count(net), 1, "an A/B batch")
        self.assertEqual(self.overlays(**tb2, INVBENCH_EXTRA_COMPOSE=net).count(net), 1, "named by the launcher too: once")
        cc = subprocess.run(
            [BASH, str(BENCH / "run.sh"), "claude-code", "deepseek/deepseek-flash", "--task", "regex-log", "--dry-run"],
            env=self.box.env(INVBENCH_BENCHMARK="terminal-bench-2.0", DEEPSEEK_API_KEY="placeholder"),
            capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(cc.returncode, 0, cc.stderr)
        argv = self.capture()["argv"]
        self.assertEqual([argv[i + 1] for i, a in enumerate(argv) if a == "--extra-docker-compose"].count(net), 1, "Claude Code")

    def test_debian_images_fetch_from_the_fast_mirrors(self):
        # 13 Dec 2026, the probe: Ultra's path to deb.debian.org's Fastly address gives about 16-20 KB/s (9 MB in 60 s
        # brought 1.26 MB, from the host as from containers), so a bookworm setup's indexes and packages outlast Harbor's
        # 360 s; ftp.nl.debian.org gave the same file in 0.06 s, ftp.de.debian.org in 0.23 s. security.debian.org is the
        # same Fastly service. Both names go to ftp.nl, then ftp.de, for every harness: only images that fetch from them
        # (Debian's, any release) are affected; Ubuntu's archive is left alone.
        overlay = (BENCH / "compose" / "debian-mirrors.yaml").read_text()
        hosts = re.findall(r'^\s*-\s*"([^":]+):([0-9.]+)"', overlay, re.M)
        nl, de = "130.89.149.21", "141.76.2.4"
        # debian.map.fastlydns.net: the target of both names' SRV records, should an apt follow them after all.
        self.assertEqual(hosts, [("deb.debian.org", nl), ("deb.debian.org", de), ("security.debian.org", nl),
                                 ("security.debian.org", de), ("debian.map.fastlydns.net", nl),
                                 ("debian.map.fastlydns.net", de)])
        for ip, mirror in ((nl, "ftp.nl.debian.org"), (de, "ftp.de.debian.org")):
            self.assertRegex(overlay, rf"{re.escape(ip)}[^\n]*#\s*{re.escape(mirror)}", "each address says which mirror it is")
        service = overlay.split("services:", 1)[1]
        self.assertNotIn("ubuntu", service)
        # Hosts and apt's SRV setting only: no command, no environment, no apt timeouts or retries (the probe found them
        # no help on a slow path).
        for key in ("command:", "environment:"):
            self.assertNotIn(key, service)

    def test_apt_in_task_containers_skips_srv_records(self):
        # 13 Dec 2026, the exec diagnostic: apt looks up _http._tcp.deb.debian.org (and security's) first and connects to
        # its target, debian.map.fastlydns.net, a Fastly name (apt 2.6.1, methods/connect.cc), so the /etc/hosts entries
        # for deb.debian.org were never used and the setups still hung. With SRV records off, apt resolves the names
        # themselves, through /etc/hosts; its Host header is the URI's host either way (methods/http.cc).
        overlay = (BENCH / "compose" / "debian-mirrors.yaml").read_text()
        volumes = re.findall(r"^\s*-\s*(.+?:/\S+)\s*$", overlay.split("volumes:", 1)[1] if "volumes:" in overlay else "", re.M)
        self.assertEqual(volumes, ["${INVBENCH_RIG_DIR:?run through bench/run.sh}/compose/apt-no-srv.conf"
                                   ":/etc/apt/apt.conf.d/99no-srv-records:ro"], "one mount, read-only: apt's setting")
        conf = (BENCH / "compose" / "apt-no-srv.conf").read_text()
        settings = [line.strip() for line in conf.splitlines() if line.strip() and not line.strip().startswith(("//", "#"))]
        self.assertEqual(settings, ['Acquire::EnableSrvRecords "false";'])
        # Agents can read the file in their container: it names nothing of the rig or the benchmark.
        for word in ("bench", "tb2", "terminal", "harbor", "invincible", "rig", "task"):
            self.assertIsNone(re.search(rf"\b{word}", conf.lower()), word)


class _Control(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


def start_control(test: unittest.TestCase, open_reply: tuple[int, dict],
                  runs: list[tuple[int, object]] | None = None) -> tuple[Path, list]:
    """A stand-in for the proxy's control socket: POST /runs, GET /runs, DELETE /runs/<token>.

    ``runs``: GET /runs's answers in turn, the last one again after that (default: a 404, as from a
    proxy without the endpoint)."""
    seen: list = []
    answers = list(runs or [(404, {"error": "unknown"})])

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status: int, body: dict) -> None:
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["content-length"])))
            seen.append(("POST", self.path, body))
            self.reply(*open_reply)

        def do_GET(self):
            seen.append(("GET", self.path, None))
            status, body = answers.pop(0) if len(answers) > 1 else answers[0]
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_DELETE(self):
            seen.append(("DELETE", self.path, None))
            if self.path == f"/runs/{TOKEN}":
                self.reply(200, {"run": "batch", "spentUsd": 0.42, "requests": 17})
            else:
                self.reply(404, {"error": "no open run with that token"})

    # macOS caps a socket's path near 104 bytes, so a short folder of its own.
    folder = Path(tempfile.mkdtemp(prefix="im", dir="/tmp"))
    test.addCleanup(shutil.rmtree, folder, True)
    path = folder / "c.sock"
    server = _Control(str(path), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return path, seen


@unittest.skipUnless(BASH and CURL, SKIP)
class MeterShTest(unittest.TestCase):
    def setUp(self):
        self.box = Sandbox(self)
        # bench/meter.sh calls the run.sh beside it: a stand-in there that records how it was called.
        self.rig = self.box.tmp / "rig"
        self.rig.mkdir()
        shutil.copy2(BENCH / "meter.sh", self.rig / "meter.sh")
        (self.rig / "invbench").symlink_to(BENCH / "invbench")
        self.run_capture = self.box.tmp / "run.json"
        self.marker = self.box.tmp / "harbor"
        # A stand-in Harbor for batches that run a while: it stops at SIGTERM and says so.
        _script(self.rig / "harbor", f"""
            #!{sys.executable}
            import signal, sys, time
            marker = {str(self.marker)!r}
            def stop(*_):
                open(marker + ".terminated", "w").close()
                sys.exit(130)
            signal.signal(signal.SIGTERM, stop)
            open(marker + ".started", "w").close()
            end = time.time() + float(sys.argv[-1])
            while time.time() < end:
                time.sleep(0.05)
            """)
        _script(self.rig / "run.sh", f"""
            #!{sys.executable}
            import json, os, subprocess, sys
            keys = ["INVBENCH_METER", "INVBENCH_METER_TOKEN", "INVBENCH_JOB_CAP_USD", "DEEPSEEK_API_KEY"]
            with open({str(self.run_capture)!r}, "w") as fh:
                json.dump({{"argv": sys.argv[1:], "env": {{k: os.environ.get(k) for k in keys}}}}, fh)
            name = sys.argv[sys.argv.index("--job-name") + 1]
            job = os.path.join(os.environ["BENCH_ROOT"], "jobs", name)
            os.makedirs(job, exist_ok=True)
            with open(os.path.join(job, "result.json"), "w") as fh:
                fh.write("{{}}")
            rc = int(os.environ.get("FAKE_RUN_RC", "0"))
            if os.environ.get("FAKE_HARBOR_SECONDS"):
                # Like run.sh: Harbor as a child ("harbor run ..."), then what ran is recorded.
                rc = subprocess.call([sys.executable, {str(self.rig / "harbor")!r}, "run", "--job-name", name,
                                      os.environ["FAKE_HARBOR_SECONDS"]])
                open({str(self.marker)!r} + ".recorded", "w").close()
            sys.exit(rc)
            """)

    def meter(self, *args: str, control: Path | None = None, **env: str) -> subprocess.CompletedProcess:
        extra = {"INVBENCH_METER_CONTROL": str(control or self.box.tmp / "no.sock"), **env}
        return subprocess.run([BASH, str(self.rig / "meter.sh"), *args], env=self.box.env(**extra),
                              capture_output=True, text=True, timeout=120)

    def test_a_batch_opens_one_capped_run_passes_only_its_token_and_closes_it(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        run = self.meter("run", "--cap", "2.5", "--label", "neon-aa1", "gemini/models/gemini-4-neon",
                         "--task", "regex-log", control=control, FAKE_RUN_RC="3",
                         DEEPSEEK_API_KEY="sk-real-deepseek-key")
        self.assertEqual(run.returncode, 3, run.stderr)   # run.sh's own exit status
        job = "neon-aa1__invincible-agent__gemini-models-gemini-4-neon__named1"
        self.assertEqual(seen[0], ("POST", "/runs", {"run": job, "capUsd": 2.5, "upstreams": ["gemini"]}))
        self.assertEqual(seen[1], ("DELETE", f"/runs/{TOKEN}", None))
        called = json.loads(self.run_capture.read_text())
        self.assertEqual(called["argv"], ["invincible-agent", "gemini/models/gemini-4-neon", "--job-name", job,
                                          "--task", "regex-log"])
        self.assertEqual(called["env"]["INVBENCH_METER"], "1")
        self.assertEqual(called["env"]["INVBENCH_METER_TOKEN"], TOKEN)
        self.assertEqual(called["env"]["INVBENCH_JOB_CAP_USD"], "2.5")
        counted = json.loads((self.box.root / "jobs" / job / "meter-run.json").read_text())
        self.assertEqual((counted["spentUsd"], counted["requests"], counted["capUsd"], counted["upstream"]),
                         (0.42, 17, 2.5, "gemini"))
        # The token is never printed, and never on a command line (curl reads the close's URL from stdin).
        self.assertNotIn(TOKEN, run.stdout + run.stderr)
        self.assertNotIn(TOKEN, self.box.calls())
        self.assertIn("--config -", self.box.calls())

    JOB = "auto__invincible-agent__gemini-models-gemini-4-neon__named1"

    def run_state(self, run_cap: int = 0, day_cap: int = 0, **figures) -> dict:
        """One open run as the proxy's GET /runs lists it: its own example (bench/meter/runs.example.json,
        which its tests hold to the live list), renamed to this batch's run."""
        if not RUNS_EXAMPLE.is_file():
            self.skipTest("needs the proxy's bench/meter/runs.example.json (#77)")
        run = json.loads(RUNS_EXAMPLE.read_text(encoding="utf-8"))["runs"][0]
        return {**run, "run": self.JOB, "stopped": False, "refused": {**run["refused"], "runCap": run_cap,
                                                                       "dayCap": day_cap}, **figures}

    def listing(self, *runs: dict) -> tuple[int, dict]:
        other = {**self.run_state(), "run": "someone-else__invincible-agent__x__all", "stopped": True}
        return 200, {"runs": [other, *runs]}

    def batch(self, control: Path, seconds: str, **env: str) -> subprocess.CompletedProcess:
        return self.meter("run", "--cap", "2", "--label", "auto", "gemini/models/gemini-4-neon", "--task", "regex-log",
                          control=control, FAKE_HARBOR_SECONDS=seconds, INVBENCH_METER_POLL_SEC="1", **env)

    def test_a_run_the_proxy_stopped_stops_the_batch(self):
        control, seen = start_control(self, (200, {"token": TOKEN}),
                                      runs=[self.listing(self.run_state()), self.listing(self.run_state(stopped=True))])
        started = time.monotonic()
        run = self.batch(control, "60")
        self.assertLess(time.monotonic() - started, 30, "stopped long before Harbor's 60 s")
        self.assertEqual(run.returncode, 130, run.stderr)   # Harbor's own exit, through run.sh
        self.assertIn("stopping the batch (the proxy stopped the run", run.stderr)
        for mark in ("started", "terminated", "recorded"):
            self.assertTrue(Path(f"{self.marker}.{mark}").exists(), mark)
        self.assertEqual(seen[-1], ("DELETE", f"/runs/{TOKEN}", None))
        self.assertTrue(all(s[1] == "/runs" for s in seen if s[0] == "GET"))   # names only: no token
        self.assertNotIn(TOKEN, run.stdout + run.stderr + self.box.calls())

    def test_a_run_refused_for_its_cap_stops_the_batch(self):
        control, seen = start_control(self, (200, {"token": TOKEN}),
                                      runs=[self.listing(self.run_state(run_cap=2, spentUsd=1.97, capUsd=2))])
        run = self.batch(control, "60")
        self.assertEqual(run.returncode, 130, run.stderr)
        self.assertIn("the run reached its cap: $1.97 spent of $2.00, 2 requests refused", run.stderr)
        self.assertTrue(Path(f"{self.marker}.terminated").exists())
        self.assertEqual(seen[-1][0], "DELETE")

    def test_a_signal_stops_the_batch_through_harbor(self):
        control, seen = start_control(self, (200, {"token": TOKEN}), runs=[self.listing(self.run_state())])
        proc = subprocess.Popen(
            [BASH, str(self.rig / "meter.sh"), "run", "--cap", "2", "--label", "auto", "gemini/models/gemini-4-neon",
             "--task", "regex-log"],
            env=self.box.env(INVBENCH_METER_CONTROL=str(control), FAKE_HARBOR_SECONDS="60", INVBENCH_METER_POLL_SEC="1"),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            for _ in range(200):
                if Path(f"{self.marker}.started").exists():
                    break
                time.sleep(0.05)
            proc.send_signal(signal.SIGTERM)
            out, err = proc.communicate(timeout=30)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual(proc.returncode, 130, err)
        self.assertIn("stopping the batch (this script got a signal)", err)
        for mark in ("terminated", "recorded"):
            self.assertTrue(Path(f"{self.marker}.{mark}").exists(), mark)
        self.assertEqual(seen[-1], ("DELETE", f"/runs/{TOKEN}", None))

    def test_the_days_cap_stops_the_batch_too(self):
        control, _ = start_control(self, (200, {"token": TOKEN}), runs=[self.listing(self.run_state(day_cap=1))])
        run = self.batch(control, "60")
        self.assertEqual(run.returncode, 130, run.stderr)
        self.assertIn("the cap for the day was reached: 1 requests of this run refused", run.stderr)
        self.assertTrue(Path(f"{self.marker}.terminated").exists())

    def test_a_run_the_proxy_dropped_stops_the_batch(self):
        # Open runs only: a run missing from the list was closed, or the proxy restarted.
        control, _ = start_control(self, (200, {"token": TOKEN}), runs=[self.listing()])
        run = self.batch(control, "60")
        self.assertEqual(run.returncode, 130, run.stderr)
        self.assertIn("the proxy has no open run by that name", run.stderr)

    def test_a_batch_that_ends_by_itself_is_left_alone(self):
        control, seen = start_control(self, (200, {"token": TOKEN}), runs=[self.listing(self.run_state())])
        run = self.batch(control, "2.5")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertNotIn("stopping the batch", run.stderr)
        self.assertFalse(Path(f"{self.marker}.terminated").exists())
        self.assertIn("GET", [s[0] for s in seen])
        self.assertEqual(seen[-1][0], "DELETE")

    def test_without_the_runs_endpoint_the_batch_runs_on(self):
        control, _ = start_control(self, (200, {"token": TOKEN}))   # GET /runs: 404
        run = self.batch(control, "2.5")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("the proxy has no GET /runs: no automatic stop for this batch", run.stderr)
        self.assertFalse(Path(f"{self.marker}.terminated").exists())

    def test_a_job_name_the_proxy_would_cut_is_refused(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        run = self.meter("run", "--cap", "1", "--label", "x" * 100, "gemini/models/gemini-4-neon", "--task", "regex-log",
                         control=control)
        self.assertEqual(run.returncode, 2)
        self.assertIn("is over 128 characters: use a shorter --label", run.stderr)
        self.assertEqual(seen, [])

    def test_a_refused_run_starts_nothing(self):
        control, seen = start_control(self, (402, {"error": "the day's cap can't hold that run"}))
        run = self.meter("run", "--cap", "500", "--label", "big", "anthropic/claude-opus-5-5", control=control)
        self.assertEqual(run.returncode, 2)
        self.assertIn("the proxy did not open the run: the day's cap can't hold that run", run.stderr)
        self.assertFalse(self.run_capture.exists())
        self.assertEqual([s[0] for s in seen], ["POST"])

    def test_a_bad_batch_is_refused_before_the_proxy(self):
        control, seen = start_control(self, (200, {"token": TOKEN}))
        for args, said in ((["--cap", "0", "--label", "x", "gemini/models/gemini-4-neon"], "--cap must be"),
                           (["--cap", "1", "gemini/models/gemini-4-neon"], "--label is needed"),
                           (["--cap", "1", "--label", "x", "gemini/models/gemini-4-neon", "--job-name", "y"],
                            "leave out --job-name"),
                           (["--cap", "1", "--label", "x", "openai/gpt-x"], "no route through the proxy")):
            run = self.meter("run", *args, control=control)
            self.assertEqual(run.returncode, 2, args)
            self.assertIn(said, run.stderr)
        self.assertEqual(seen, [])
        self.assertFalse(self.run_capture.exists())

    def test_a_blocked_batch_waits_while_another_run_holds_the_filter(self):
        # bench/run.sh would replace that run's filter and take it down at the batch's end.
        control, seen = start_control(self, (200, {"token": TOKEN}))
        held = self.meter("run", "--cap", "1", "--label", "x", "deepseek/deepseek-flash", "--task", "regex-log",
                          control=control, INVBENCH_BLOCK_BENCHMARK="1", FAKE_FILTER_UP="1")
        self.assertEqual(held.returncode, 2)
        self.assertIn("the benchmark filter (invbench-filter) is up for another run", held.stderr)
        self.assertEqual(seen, [])
        self.assertFalse(self.run_capture.exists())
        free = self.meter("run", "--cap", "1", "--label", "y", "deepseek/deepseek-flash", "--task", "regex-log",
                          control=control, INVBENCH_BLOCK_BENCHMARK="1")
        self.assertEqual(free.returncode, 0, free.stderr)
        self.assertEqual([s[0] for s in seen], ["POST", "DELETE"])

    def test_check(self):
        control, _ = start_control(self, (200, {"token": TOKEN}))
        ok = self.meter("check", control=control)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertIn("route checked", ok.stderr)
        probe = next(line for line in self.box.calls().splitlines() if line.startswith("docker run"))
        for host in ("api.deepseek.com", "generativelanguage.googleapis.com", "api.anthropic.com"):
            self.assertIn(f"--add-host {host}:172.31.242.1", probe)
        self.assertIn("--network invbench-meter-net", probe)
        for env, said in ((dict(FAKE_METER_NET=""), "run bench/meter.sh net"),
                          (dict(FAKE_PROXY_UP=""), "doesn't answer on 172.31.242.1:8787"),
                          (dict(FAKE_PROBE_RC="1"), "a container on invbench-meter-net doesn't reach the proxy")):
            bad = self.meter("check", control=control, **env)
            self.assertEqual(bad.returncode, 2, env)
            self.assertIn(said, bad.stderr)
        self.assertIn("no control socket", self.meter("check").stderr)

    def test_net(self):
        made = self.meter("net", FAKE_METER_NET="")
        self.assertEqual(made.returncode, 0, made.stderr)
        self.assertIn("docker network create --driver bridge --subnet 172.31.242.0/24 --gateway 172.31.242.1",
                      self.box.calls())
        again = self.meter("net")
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertIn("invbench-meter-net is there", again.stderr)
        wrong = self.meter("net", FAKE_METER_NET="172.31.243.0/24 172.31.243.1")
        self.assertEqual(wrong.returncode, 2)
        self.assertIn("exists but isn't 172.31.242.0/24", wrong.stderr)

    def test_only_root(self):
        _script(self.box.bin / "id", """
            #!/bin/sh
            if [ "$1" = -u ]; then echo 1000; else exec /usr/bin/id "$@"; fi
            """)
        run = self.meter("check")
        self.assertEqual(run.returncode, 2)
        self.assertIn("run as root", run.stderr)


if __name__ == "__main__":
    unittest.main()
