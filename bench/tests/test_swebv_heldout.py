"""Tests for bench/plans/swebv-heldout.sh: pins, splits, TB2 window guard, watchdog, smoke & runs."""

from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
SCRIPT = BENCH / "plans" / "swebv-heldout.sh"
REAL_SPLITS = BENCH / "splits" / "swebv-heldout.json"
REAL_PIN = BENCH / "datasets" / "swe-bench-verified.json"
REAL_VERSIONS = BENCH / "versions.env"

NEW_IA = "6a2a2a56407b60ca658852f71545728c0f148fcb"
SMOKE_TASKS = ["django__django-11815", "scikit-learn__scikit-learn-13779", "pytest-dev__pytest-6197"]


def _write_executable(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


class SweBenchHeldoutDriverTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.bench_root = self.root / "srv"
        (self.bench_root / "logs").mkdir(parents=True)
        (self.bench_root / "state").mkdir(parents=True)
        (self.bench_root / "jobs").mkdir(parents=True)
        (self.bench_root / "results").mkdir(parents=True)

        self.rig_repo = self.bench_root / "rig-runs"
        self.rig_dir = self.rig_repo / "bench"
        (self.rig_dir / "datasets").mkdir(parents=True)

        # Copy real pinned versions.env and swe-bench-verified.json into fixture rig-runs.
        shutil.copy2(REAL_VERSIONS, self.rig_dir / "versions.env")
        shutil.copy2(REAL_PIN, self.rig_dir / "datasets" / "swe-bench-verified.json")

        # Minimal compare.sh, run.sh, and filter.sh stubs inside fixture rig-runs.
        self.call_log = self.root / "compare-calls.jsonl"
        self.run_log = self.root / "run-calls.jsonl"
        self.filter_log = self.root / "filter-calls.log"
        self._install_filter_stub()
        self._install_run_stub()
        self._install_compare_stub()

        # Commit fixture rig-runs so real `git rev-parse HEAD` & `git diff --quiet HEAD -- bench` run.
        subprocess.run(["git", "init", "-q", str(self.rig_repo)], check=True)
        subprocess.run(["git", "-C", str(self.rig_repo), "config", "user.email", "test@example.com"], check=True)
        subprocess.run(["git", "-C", str(self.rig_repo), "config", "user.name", "Test"], check=True)
        subprocess.run(["git", "-C", str(self.rig_repo), "add", "."], check=True)
        subprocess.run(["git", "-C", str(self.rig_repo), "commit", "-q", "-m", "fixture rig pin"], check=True)
        self.rig_pin = subprocess.check_output(
            ["git", "-C", str(self.rig_repo), "rev-parse", "HEAD"], text=True
        ).strip()

        self.ps_file = self.root / "ps.txt"
        self.ps_file.write_text("", encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _install_filter_stub(self) -> None:
        stub = f"""#!/usr/bin/env bash
set -euo pipefail
echo "$1" >> {str(self.filter_log)!r}
exit 0
"""
        _write_executable(self.rig_dir / "filter.sh", stub)

    def _install_run_stub(self) -> None:
        stub = f"""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
harness, model = args[0], args[1]
tasks = []
job_name = ""
i = 2
while i < len(args):
    a = args[i]
    if a == "--task":
        tasks.append(args[i + 1]); i += 2
    elif a == "--job-name":
        job_name = args[i + 1]; i += 2
    elif a == "--concurrency":
        i += 2
    else:
        i += 1

with open({str(self.run_log)!r}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "harness": harness, "model": model, "job_name": job_name, "tasks": tasks,
        "filter_owned": os.environ.get("INVBENCH_FILTER_OWNED"),
        "benchmark": os.environ.get("INVBENCH_BENCHMARK"),
        "ledger": os.environ.get("INVBENCH_SPEND_LEDGER"),
    }}) + "\\n")

bench_root = Path(os.environ["BENCH_ROOT"])
jdir = bench_root / "jobs" / job_name
jdir.mkdir(parents=True, exist_ok=True)
(jdir / "result.json").write_text(json.dumps({{
    "id": f"uuid-{{job_name}}",
    "started_at": "2026-12-12T10:00:00Z",
    "finished_at": "2026-12-12T11:30:00Z",
}}))
ref = os.environ.get("INVBENCH_AGENT_REF", "")
(jdir / "invbench-run.json").write_text(json.dumps({{
    "benchmark": "swe-bench-verified",
    "harness": harness,
    "model": model,
    "dataset": "swe-bench/swe-bench-verified@sha256:b934b0cc3dc800fe945eaf9f1623329db97ee3133c706d20644524c7759fb341",
    "dataset_commit": "sha256:b934b0cc3dc800fe945eaf9f1623329db97ee3133c706d20644524c7759fb341",
    "rig_commit": "8bc2071253eb6bf233e6429096b792b8c977feeb",
    "agent_source_commit": ref if harness == "invincible-agent" else None,
    "started_utc": "2026-12-12T10:00:00Z",
    "finished_utc": "2026-12-12T11:30:00Z",
}}))

ver = f"0.3.0 (git {{ref[:12]}})" if harness == "invincible-agent" else ("2.1.337" if harness == "claude-code" else "1.28.0")
sample_order = json.loads(Path({str(REAL_SPLITS)!r}).read_text(encoding="utf-8"))["sample"]
pass_cutoff = {{"invincible-agent": 75, "droid": 62, "claude-code": 58}}[harness]
passing = set(sample_order[:pass_cutoff])
ledger_p = Path(os.environ["INVBENCH_SPEND_LEDGER"])
ledger_p.parent.mkdir(parents=True, exist_ok=True)

for idx, t in enumerate(tasks):
    tname = f"{{t}}__r{{idx:03d}}"
    tdir = jdir / tname
    (tdir / "agent").mkdir(parents=True, exist_ok=True)
    (tdir / "result.json").write_text(json.dumps({{
        "task_name": f"swe-bench/{{t}}",
        "trial_name": tname,
        "started_at": "2026-12-12T10:01:00Z",
        "finished_at": "2026-12-12T10:06:00Z",
        "agent_info": {{"name": harness, "version": ver}},
        "agent_execution": {{"started_at": "2026-12-12T10:01:30Z", "finished_at": "2026-12-12T10:05:30Z"}},
        "verifier_result": {{"rewards": {{"reward": 1.0 if t in passing else 0.0}}}},
    }}))
    with ledger_p.open("a", encoding="utf-8") as lfh:
        lfh.write(json.dumps({{"job": job_name, "trial": tname, "cost_usd": 0.05}}) + "\\n")
"""
        _write_executable(self.rig_dir / "run.sh", stub)

    def _install_compare_stub(self, extra_behavior: str = "") -> None:
        stub = f"""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
model = args[0]
label = ""
tasks = []
harnesses = []
i = 1
while i < len(args):
    a = args[i]
    if a == "--label":
        label = args[i + 1]; i += 2
    elif a == "--task":
        tasks.append(args[i + 1]); i += 2
    elif a == "--per-job":
        i += 2
    elif a == "--side-by-side":
        i += 1
    else:
        harnesses.append(a); i += 1

rec = {{
    "model": model,
    "label": label,
    "tasks": tasks,
    "harnesses": harnesses,
    "env": {{k: os.environ.get(k) for k in (
        "INVBENCH_BENCHMARK", "INVBENCH_BLOCK_BENCHMARK", "INVBENCH_NONINTERACTIVE",
        "INVBENCH_INSTALL_CACHE", "INVBENCH_PEAK_HOLD", "INVBENCH_AGENT_REF",
        "INVBENCH_JOB_CAP_USD", "INVBENCH_TOTAL_CAP_USD", "INVBENCH_SPEND_LEDGER",
    )}},
}}
with open({str(self.call_log)!r}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(rec) + "\\n")

{extra_behavior}

bench_root = Path(os.environ["BENCH_ROOT"])
model_slug = model.replace("/", "-")
scope = f"named{{len(tasks)}}"
ledger_p = Path(os.environ["INVBENCH_SPEND_LEDGER"])
ledger_p.parent.mkdir(parents=True, exist_ok=True)
ia_ver_override = os.environ.get("TEST_IA_VERSION")
fail_task = os.environ.get("TEST_FAIL_TASK", "")
ref = os.environ.get("INVBENCH_AGENT_REF", "")

for h in harnesses:
    jname = f"{{label}}__{{h}}__{{model_slug}}__{{scope}}"
    jdir = bench_root / "jobs" / jname
    jdir.mkdir(parents=True, exist_ok=True)
    # 3 tasks * 6 min = 18 min job wall (360s/task)
    (jdir / "result.json").write_text(json.dumps({{
        "id": f"uuid-{{jname}}",
        "started_at": "2026-12-11T14:00:00Z",
        "finished_at": "2026-12-11T14:18:00Z",
    }}))
    if h == "invincible-agent":
        ver = ia_ver_override if ia_ver_override is not None else f"0.3.0 (git {{ref[:12]}})"
    elif h == "claude-code":
        ver = "2.1.337"
    else:
        ver = "1.28.0"
    for idx, t in enumerate(tasks):
        tname = f"{{t}}__t{{idx:03d}}"
        tdir = jdir / tname
        tdir.mkdir(parents=True, exist_ok=True)
        res = {{
            "task_name": f"swe-bench/{{t}}",
            "trial_name": tname,
            "started_at": "2026-12-11T14:00:00Z",
            "finished_at": "2026-12-11T14:06:00Z",
            "agent_info": {{"name": h, "version": ver}},
            "agent_execution": {{"started_at": "2026-12-11T14:00:30Z", "finished_at": "2026-12-11T14:05:30Z"}},
            "verifier_result": {{"rewards": {{"reward": 1.0 if idx < 2 else 0.0}}}},
        }}
        if fail_task and t == fail_task and h == "invincible-agent":
            res["exception_info"] = {{"exception_type": "AgentTimeoutError"}}
        (tdir / "result.json").write_text(json.dumps(res))
        with ledger_p.open("a", encoding="utf-8") as lfh:
            lfh.write(json.dumps({{"job": jname, "trial": tname, "cost_usd": 0.05}}) + "\\n")
"""
        _write_executable(self.rig_dir / "compare.sh", stub)

    def _run(self, *args: str, env_extra: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        env = os.environ.copy()
        env.update({
            "BENCH_ROOT": str(self.bench_root),
            "RIG_REPO": str(self.rig_repo),
            "RIG_PIN": self.rig_pin,
            "PYTHON_BIN": sys.executable,
            "INVBENCH_ALLOW_NONROOT": "1",
            "INVBENCH_SKIP_IMAGE_VERIFY": "1",
            "INVBENCH_NO_IONICE": "1",
            "INVBENCH_DOCKER_BIN": "none",
            "INVBENCH_PS_FILE": str(self.ps_file),
            "INVBENCH_NOW_UTC": "2026-12-11T14:00:00Z",
            "INVBENCH_WATCHDOG_POLL_SEC": "1",
            "INVBENCH_CI_POLL_SEC": "1",
            "INVBENCH_STOP_GRACE_SEC": "2",
        })
        if env_extra:
            env.update(env_extra)
        return subprocess.run(
            ["bash", str(SCRIPT), *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def test_bash_syntax_and_shellcheck(self) -> None:
        proc = subprocess.run(["bash", "-n", str(SCRIPT)], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        sc = shutil.which("shellcheck")
        if sc:
            proc_sc = subprocess.run([sc, str(SCRIPT)], capture_output=True, text=True)
            self.assertEqual(proc_sc.returncode, 0, proc_sc.stdout + proc_sc.stderr)

    def test_dry_run_validates_real_splits_and_pins(self) -> None:
        proc = self._run("--dry-run", "--splits", str(REAL_SPLITS))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("100 held-out tasks; 3 smoke tasks excluded", proc.stdout)
        self.assertIn(NEW_IA, proc.stdout)
        self.assertIn("claude-code 2.1.337, droid 1.28.0", proc.stdout)
        self.assertIn("django__django-11815", proc.stdout)
        self.assertIn("TB2 window:    OPEN (deadline=unbounded", proc.stdout)
        self.assertFalse(self.call_log.exists(), "dry-run must not invoke compare.sh")

        # Reject wrong RIG_PIN
        bad_pin = self._run("--dry-run", "--splits", str(REAL_SPLITS), env_extra={"RIG_PIN": "0" * 40})
        self.assertEqual(bad_pin.returncode, 2)
        self.assertIn("expected pin", bad_pin.stderr)

        # Reject smoke task appearing inside held-out sample
        bad_splits = self.root / "bad-splits.json"
        data = json.loads(REAL_SPLITS.read_text(encoding="utf-8"))
        data["sample"] = sorted([SMOKE_TASKS[0], *data["sample"][1:]])
        data["excluded"].pop(SMOKE_TASKS[0], None)
        bad_splits.write_text(json.dumps(data), encoding="utf-8")
        bad_res = self._run("--dry-run", "--splits", str(bad_splits))
        self.assertEqual(bad_res.returncode, 2)
        self.assertIn("smoke task(s) inside held-out sample", bad_res.stderr)

        # Reject dirty bench/ in rig-runs
        (self.rig_dir / "versions.env").write_text("CLAUDE_CODE_VERSION=9.9.9\nDROID_VERSION=1.28.0\n")
        dirty = self._run("--dry-run", "--splits", str(REAL_SPLITS))
        self.assertEqual(dirty.returncode, 2)
        self.assertIn("uncommitted changes under bench/", dirty.stderr)

    def test_a_sample_of_another_size_runs_at_its_own_size(self) -> None:
        # A later held-out sample needn't hold 100 tasks (bench/splits/swebv-heldout-2.json holds 322): the driver takes
        # the split's own size, down to h2h_report.py's 30, the fewest it rests a BEST on.
        data = json.loads(REAL_SPLITS.read_text(encoding="utf-8"))
        forty = self.root / "splits-40.json"
        forty.write_text(json.dumps({**data, "sample": data["sample"][:40]}), encoding="utf-8")
        proc = self._run("--dry-run", "--splits", str(forty))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("40 held-out tasks; 3 smoke tasks excluded", proc.stdout)
        self.assertIn("invincible-agent 0/40", proc.stdout)
        self.assertNotIn("/100", proc.stdout)

        twenty = self.root / "splits-20.json"
        twenty.write_text(json.dumps({**data, "sample": data["sample"][:20]}), encoding="utf-8")
        small = self._run("--dry-run", "--splits", str(twenty))
        self.assertEqual(small.returncode, 2)
        self.assertIn("'sample' must hold at least 30 unique task IDs", small.stderr)

    def test_window_guard_all_tb2_states(self) -> None:
        rep_log = self.bench_root / "logs" / "tb2-repeats-driver.out"
        h2h_log = self.bench_root / "logs" / "tb2-headtohead-driver.out"

        # (a) tb2-repeats.sh mid-run -> CLOSED (exit 4), refuses to start --smoke or --run
        self.ps_file.write_text(
            "101 1 bash /srv/invincible-bench/state/tb2-repeats.sh\n"
            "102 1 bash /srv/invincible-bench/state/tb2-headtohead.sh\n",
            encoding="utf-8",
        )
        rep_log.write_text(
            "run 2 waits for 2026-12-10T10:00:00Z\n"
            "run 2 start 2026-12-10T10:00:05Z at 8bc2071\n",
            encoding="utf-8",
        )
        h2h_log.write_text(
            "head-to-head: Invincible-agent 6a2a2a5, rig 8bc2071, first run 2026-12-13T10:00:00Z at the earliest\n",
            encoding="utf-8",
        )
        cw = self._run("--check-window")
        self.assertEqual(cw.returncode, 4, cw.stdout)
        self.assertIn("WINDOW_STATE=CLOSED", cw.stdout)
        ref = self._run("--smoke", "--splits", str(REAL_SPLITS))
        self.assertEqual(ref.returncode, 4, ref.stderr)
        self.assertFalse(self.call_log.exists())

        # (b) Fri 14:00 UTC: tb2-repeats.sh parked for Sat 10:00 UTC (20h free) -> OPEN
        rep_log.write_text(
            "run 2 end 2026-12-11T13:30:00Z exit 0\n"
            "run 3 waits for 2026-12-12T10:00:00Z\n",
            encoding="utf-8",
        )
        cw_open = self._run("--check-window", env_extra={"INVBENCH_NOW_UTC": "2026-12-11T14:00:00Z"})
        self.assertEqual(cw_open.returncode, 0, cw_open.stdout)
        self.assertIn("WINDOW_STATE=OPEN", cw_open.stdout)
        self.assertIn("WINDOW_DEADLINE=2026-12-12T10:00:00Z", cw_open.stdout)
        self.assertIn("WINDOW_REMAINING_SEC=72000", cw_open.stdout)

        # (c) Sat 08:00 UTC (2h left < 4h --run minimum) -> --run refuses (exit 4)
        too_short = self._run("--run", "--splits", str(REAL_SPLITS), env_extra={"INVBENCH_NOW_UTC": "2026-12-12T08:00:00Z"})
        self.assertEqual(too_short.returncode, 4, too_short.stderr)
        self.assertIn("need >= 14400s", too_short.stderr)

        # (d) tb2-repeats.sh exited, tb2-headtohead.sh in pre_wait past first_run -> CLOSED (waking up)
        self.ps_file.write_text("102 1 bash /srv/invincible-bench/state/tb2-headtohead.sh\n", encoding="utf-8")
        cw_wake = self._run("--check-window", env_extra={"INVBENCH_NOW_UTC": "2026-12-13T14:00:00Z"})
        self.assertEqual(cw_wake.returncode, 4, cw_wake.stdout)
        self.assertIn("waking up now", cw_wake.stdout)

        # (e) tb2-headtohead.sh parked at `run a waits for 2026-12-14T10:00:00Z` -> OPEN (20h free)
        h2h_log.write_text(
            "head-to-head: Invincible-agent 6a2a2a5, rig 8bc2071, first run 2026-12-13T10:00:00Z at the earliest\n"
            "run a waits for 2026-12-14T10:00:00Z\n",
            encoding="utf-8",
        )
        cw_h2h_wait = self._run("--check-window", env_extra={"INVBENCH_NOW_UTC": "2026-12-13T14:00:00Z"})
        self.assertEqual(cw_h2h_wait.returncode, 0, cw_h2h_wait.stdout)
        self.assertIn("WINDOW_DEADLINE=2026-12-14T10:00:00Z", cw_h2h_wait.stdout)

        # (f) tb2-headtohead.sh mid-run (`smoke start`, `run a start`, or `drift start`) -> CLOSED
        h2h_log.write_text(
            "run a waits for 2026-12-14T10:00:00Z\n"
            "run a start 2026-12-14T10:00:05Z at 6a2a2a5\n",
            encoding="utf-8",
        )
        cw_h2h_active = self._run("--check-window", env_extra={"INVBENCH_NOW_UTC": "2026-12-14T12:00:00Z"})
        self.assertEqual(cw_h2h_active.returncode, 4, cw_h2h_active.stdout)

        # (g) Both TB2 drivers exited -> unbounded OPEN window
        self.ps_file.write_text("", encoding="utf-8")
        cw_free = self._run("--check-window", env_extra={"INVBENCH_NOW_UTC": "2026-12-16T15:00:00Z"})
        self.assertEqual(cw_free.returncode, 0, cw_free.stdout)
        self.assertIn("WINDOW_DEADLINE=unbounded", cw_free.stdout)

        # (h) Foreign invbench-filter container running -> CLOSED
        fake_docker = _write_executable(self.root / "fake-docker", "#!/usr/bin/env bash\necho true\n")
        cw_filt = self._run("--check-window", env_extra={"INVBENCH_DOCKER_BIN": str(fake_docker)})
        self.assertEqual(cw_filt.returncode, 4, cw_filt.stdout)
        self.assertIn("invbench-filter is running", cw_filt.stdout)

        # (i) Foreign `harbor run` process active -> CLOSED
        self.ps_file.write_text("199 1 /srv/invincible-bench/tools/venv/bin/harbor run -d x\n", encoding="utf-8")
        cw_harbor = self._run("--check-window")
        self.assertEqual(cw_harbor.returncode, 4, cw_harbor.stdout)
        self.assertIn("another harbor run is active", cw_harbor.stdout)

    def test_smoke_passes_and_prints_time_cost_estimates(self) -> None:
        # Parked Fri 14:00 -> Sat 10:00 (20h remaining)
        self.ps_file.write_text("101 1 bash /srv/invincible-bench/state/tb2-repeats.sh\n", encoding="utf-8")
        (self.bench_root / "logs" / "tb2-repeats-driver.out").write_text(
            "run 2 end 2026-12-11T13:30:00Z exit 0\nrun 3 waits for 2026-12-12T10:00:00Z\n",
            encoding="utf-8",
        )
        proc = self._run("--smoke", "--splits", str(REAL_SPLITS))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

        calls = [json.loads(line) for line in self.call_log.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(calls), 1)
        c = calls[0]
        self.assertEqual(c["label"], "swebv-heldout-smoke")
        self.assertEqual(c["tasks"], SMOKE_TASKS)
        self.assertEqual(c["harnesses"], ["invincible-agent", "claude-code", "droid"])
        self.assertEqual(c["env"]["INVBENCH_BENCHMARK"], "swe-bench-verified")
        self.assertEqual(c["env"]["INVBENCH_BLOCK_BENCHMARK"], "1")
        self.assertEqual(c["env"]["INVBENCH_NONINTERACTIVE"], "1")
        self.assertEqual(c["env"]["INVBENCH_INSTALL_CACHE"], "1")
        self.assertEqual(c["env"]["INVBENCH_PEAK_HOLD"], "1")
        self.assertEqual(c["env"]["INVBENCH_AGENT_REF"], NEW_IA)
        self.assertEqual(c["env"]["INVBENCH_JOB_CAP_USD"], "5")
        self.assertEqual(c["env"]["INVBENCH_TOTAL_CAP_USD"], "12")

        # Verify time and cost projection output (360s/task -> 10h00m raw / 12h30m +25% CI; $0.15/task -> $15 / $45)
        self.assertIn("Smoke Time & Cost Estimate", proc.stdout)
        self.assertIn("Projected 1 run  (100 tasks x 3 harnesses = 300 trials): ~10h 00m off-peak (~12h 30m with +25% CI holds)", proc.stdout)
        self.assertIn("Projected 3 runs (300 tasks x 3 harnesses = 900 trials): ~30h 00m off-peak (~37h 30m with +25% CI holds)", proc.stdout)
        self.assertIn("$0.1500/task (all 3 harnesses) -> 1 run ~$15.00, 3 runs ~$45.00", proc.stdout)
        self.assertIn("1 run FITS before next TB2 start", proc.stdout)

    def test_smoke_failure_exits_3_and_blocks_100_task_runs(self) -> None:
        # (a) Wrong IA commit reported in smoke -> exit 3, never starts 100-task run
        proc = self._run(
            "--run", "--splits", str(REAL_SPLITS),
            env_extra={"TEST_IA_VERSION": "0.1.0 (git 8bc2071253eb)"},
        )
        self.assertEqual(proc.returncode, 3, proc.stdout + proc.stderr)
        calls = [json.loads(line) for line in self.call_log.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(calls), 1, "must NOT start 100-task run after failed smoke")
        self.assertEqual(calls[0]["label"], "swebv-heldout-smoke")

        # (b) Re-invoking --run sees the failed smoke dir and refuses with exit 3 without calling compare.sh again
        proc2 = self._run("--run", "--splits", str(REAL_SPLITS))
        self.assertEqual(proc2.returncode, 3, proc2.stdout + proc2.stderr)
        calls2 = [json.loads(line) for line in self.call_log.read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(calls2), 1)

    def test_full_run_1_and_3_runs_with_verified_smoke(self) -> None:
        sample = json.loads(REAL_SPLITS.read_text(encoding="utf-8"))["sample"]

        # Default --run runs 3-task smoke then 1 full 100-task run
        proc1 = self._run("--run", "--splits", str(REAL_SPLITS))
        self.assertEqual(proc1.returncode, 0, proc1.stdout + proc1.stderr)
        calls = [json.loads(line) for line in self.call_log.read_text(encoding="utf-8").splitlines()]
        self.assertEqual([c["label"] for c in calls], ["swebv-heldout-smoke", "swebv-heldout-1"])
        self.assertEqual(calls[1]["tasks"], sample)
        self.assertEqual(calls[1]["env"]["INVBENCH_JOB_CAP_USD"], "10")
        self.assertEqual(calls[1]["env"]["INVBENCH_TOTAL_CAP_USD"], "25")
        pin_txt = (self.bench_root / "state" / "swebv-heldout-pin.txt").read_text(encoding="utf-8")
        self.assertIn(f"IA={NEW_IA}", pin_txt)
        self.assertIn("runs=1", pin_txt)

        # --run --runs 3 with a fresh label prefix reuses passing --smoke-label and runs 1, 2, 3
        self.call_log.unlink()
        proc3 = self._run(
            "--run", "--runs", "3",
            "--label-prefix", "swebv-triple",
            "--smoke-label", "swebv-heldout-smoke",
            "--splits", str(REAL_SPLITS),
        )
        self.assertEqual(proc3.returncode, 0, proc3.stdout + proc3.stderr)
        calls3 = [json.loads(line) for line in self.call_log.read_text(encoding="utf-8").splitlines()]
        self.assertEqual([c["label"] for c in calls3], ["swebv-triple-1", "swebv-triple-2", "swebv-triple-3"])

    def test_watchdog_stops_child_mid_run_and_refuses_to_continue(self) -> None:
        # Pre-seed passing smoke so --run goes straight to run 1/3.
        smoke_proc = self._run("--smoke", "--splits", str(REAL_SPLITS))
        self.assertEqual(smoke_proc.returncode, 0, smoke_proc.stdout + smoke_proc.stderr)
        self.call_log.unlink()

        term_marker = self.root / "clean-term.txt"
        rep_log = self.bench_root / "logs" / "tb2-repeats-driver.out"

        # Replace compare.sh with a stub that trips TB2 mid-run and waits for SIGTERM from watchdog,
        # then commits to git so rig-runs remains at RIG_PIN with clean bench/.
        extra = f"""
import signal, time
def _on_term(signum, frame):
    Path({str(term_marker)!r}).write_text("CLEAN_TERM\\n", encoding="utf-8")
    sys.exit(143)
signal.signal(signal.SIGTERM, _on_term)
if label.endswith("-1"):
    time.sleep(0.6)
    Path({str(self.ps_file)!r}).write_text("101 1 bash /srv/invincible-bench/state/tb2-repeats.sh\\n", encoding="utf-8")
    Path({str(rep_log)!r}).write_text("run 2 start 2026-12-11T14:01:00Z at 8bc2071\\n", encoding="utf-8")
    for _ in range(40):
        time.sleep(0.25)
    sys.exit(0)
"""
        self._install_compare_stub(extra_behavior=extra)
        subprocess.run(["git", "-C", str(self.rig_repo), "commit", "-q", "-am", "watchdog stub"], check=True)
        self.rig_pin = subprocess.check_output(
            ["git", "-C", str(self.rig_repo), "rev-parse", "HEAD"], text=True
        ).strip()

        proc = self._run("--run", "--runs", "3", "--splits", str(REAL_SPLITS))
        self.assertEqual(proc.returncode, 4, proc.stdout + proc.stderr)
        self.assertTrue(term_marker.is_file(), "watchdog must send SIGTERM cleanly to child PID")
        self.assertIn("WATCHDOG: TB2 window closed", proc.stderr)
        calls = [json.loads(line) for line in self.call_log.read_text(encoding="utf-8").splitlines()]
        self.assertEqual([c["label"] for c in calls], ["swebv-heldout-1"], "must refuse to start run 2 after watchdog stop")

    def test_git_worktree_as_rig_repo(self) -> None:
        # Mirrors Ultra where /srv/invincible-bench/rig-runs is a git worktree (.git is a file, not a dir).
        wt_path = self.bench_root / "rig-worktree"
        subprocess.run(
            ["git", "-C", str(self.rig_repo), "worktree", "add", "--detach", "-q", str(wt_path), self.rig_pin],
            check=True,
        )
        self.assertTrue((wt_path / ".git").is_file(), "worktree .git must be a file")
        self.assertFalse((wt_path / ".git").is_dir(), "worktree .git must not be a directory")

        dr = self._run("--dry-run", "--splits", str(REAL_SPLITS), env_extra={"RIG_REPO": str(wt_path)})
        self.assertEqual(dr.returncode, 0, dr.stdout + dr.stderr)
        self.assertIn(f"rig checkout:  {wt_path} (pin {self.rig_pin}, clean bench/)", dr.stdout)

        run_ok = self._run("--run", "--splits", str(REAL_SPLITS), env_extra={"RIG_REPO": str(wt_path)})
        self.assertEqual(run_ok.returncode, 0, run_ok.stdout + run_ok.stderr)

    def test_resume_after_watchdog_stop_and_h2h_report_accepts_parts(self) -> None:
        sample = json.loads(REAL_SPLITS.read_text(encoding="utf-8"))["sample"]
        pass_cutoffs = {"invincible-agent": 75, "droid": 62, "claude-code": 58}

        # 1. Pre-seed passing smoke.
        smoke = self._run("--smoke", "--splits", str(REAL_SPLITS))
        self.assertEqual(smoke.returncode, 0, smoke.stdout + smoke.stderr)
        self.call_log.unlink()

        # 2. Simulate part 1 stopped mid-run by watchdog with DIFFERENT partial completion per harness:
        #    - IA: 72 finished + 1 CancelledError (task 72) -> 28 remaining
        #    - CC: 64 finished + 1 CancelledError (task 64) -> 36 remaining
        #    - Droid: 78 finished + 1 unfinished (task 78, finished_at=None) -> 22 remaining
        done_counts = {"invincible-agent": 72, "claude-code": 64, "droid": 78}
        ledger1 = self.bench_root / "state" / "spend-swebv-heldout-1.jsonl"
        for h, n_done in done_counts.items():
            jname = f"swebv-heldout-1__{h}__deepseek-deepseek-flash__named100"
            jdir = self.bench_root / "jobs" / jname
            jdir.mkdir(parents=True, exist_ok=True)
            (jdir / "result.json").write_text(json.dumps({
                "id": f"uuid-p1-{h}",
                "started_at": "2026-12-11T14:00:00Z",
                "finished_at": "2026-12-11T22:00:00Z",
            }))
            (jdir / "invbench-run.json").write_text(json.dumps({
                "benchmark": "swe-bench-verified",
                "harness": h,
                "model": "deepseek/deepseek-flash",
                "dataset": "swe-bench/swe-bench-verified@sha256:b934b0cc3dc800fe945eaf9f1623329db97ee3133c706d20644524c7759fb341",
                "dataset_commit": "sha256:b934b0cc3dc800fe945eaf9f1623329db97ee3133c706d20644524c7759fb341",
                "rig_commit": "8bc2071253eb6bf233e6429096b792b8c977feeb",
                "agent_source_commit": NEW_IA if h == "invincible-agent" else None,
                "started_utc": "2026-12-11T14:00:00Z",
                "finished_utc": "2026-12-11T22:00:00Z",
            }))
            ver = f"0.3.0 (git {NEW_IA[:12]})" if h == "invincible-agent" else ("2.1.337" if h == "claude-code" else "1.28.0")
            passing = set(sample[:pass_cutoffs[h]])
            for idx, t in enumerate(sample[:n_done + 1]):
                tname = f"{t}__p1_{idx:03d}"
                tdir = jdir / tname
                (tdir / "agent").mkdir(parents=True, exist_ok=True)
                is_interrupted = idx == n_done
                res = {
                    "task_name": f"swe-bench/{t}",
                    "trial_name": tname,
                    "started_at": "2026-12-11T14:01:00Z",
                    "finished_at": None if (is_interrupted and h == "droid") else "2026-12-11T14:06:00Z",
                    "agent_info": {"name": h, "version": ver},
                    "agent_execution": {"started_at": "2026-12-11T14:01:30Z", "finished_at": "2026-12-11T14:05:30Z"},
                    "verifier_result": {"rewards": {"reward": 1.0 if (not is_interrupted and t in passing) else 0.0}},
                }
                if is_interrupted and h != "droid":
                    res["exception_info"] = {"exception_type": "CancelledError"}
                (tdir / "result.json").write_text(json.dumps(res))
                with ledger1.open("a", encoding="utf-8") as lfh:
                    lfh.write(json.dumps({"job": jname, "trial": tname, "cost_usd": 0.05}) + "\n")

        # 3. --dry-run shows exact resume plan before spending anything.
        dr = self._run("--dry-run", "--splits", str(REAL_SPLITS))
        self.assertEqual(dr.returncode, 0, dr.stdout + dr.stderr)
        self.assertIn(
            "swebv-heldout-1: resume -> next swebv-heldout-1-p2 "
            "(invincible-agent 72/100, claude-code 64/100, droid 78/100)",
            dr.stdout,
        )

        # 4. --run in the next window resumes as swebv-heldout-1-p2 with ONLY exact remaining tasks!
        resumed = self._run("--run", "--splits", str(REAL_SPLITS))
        self.assertEqual(resumed.returncode, 0, resumed.stdout + resumed.stderr)
        self.assertFalse(self.call_log.exists(), "resume must invoke per-harness run.sh, not full compare.sh")

        filter_events = self.filter_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(filter_events, ["up", "test", "down"])

        run_calls = {
            rec["harness"]: rec
            for rec in (json.loads(line) for line in self.run_log.read_text(encoding="utf-8").splitlines())
        }
        self.assertEqual(set(run_calls.keys()), {"invincible-agent", "claude-code", "droid"})
        for h, n_done in done_counts.items():
            rec = run_calls[h]
            expected_rem = sample[n_done:]
            self.assertEqual(rec["tasks"], expected_rem, f"{h} must run only exact remaining tasks")
            self.assertEqual(rec["job_name"], f"swebv-heldout-1-p2__{h}__deepseek-deepseek-flash__named{len(expected_rem)}")
            self.assertEqual(rec["filter_owned"], "1")
            self.assertEqual(rec["benchmark"], "swe-bench-verified")

        # 5. Calling --run again now skips swebv-heldout-1 (already 100/100 per harness).
        self.run_log.unlink()
        noop = self._run("--run", "--splits", str(REAL_SPLITS))
        self.assertEqual(noop.returncode, 0, noop.stdout + noop.stderr)
        self.assertIn("already complete (100/100 per harness); skipping", noop.stderr)
        self.assertFalse(self.run_log.exists())

        # 6. End-to-end: bench/h2h_report.py accepts the 2-part logical run (PART1+PART2) cleanly!
        jobs_dir = self.bench_root / "jobs"
        ia_spec = f"{jobs_dir / 'swebv-heldout-1__invincible-agent__deepseek-deepseek-flash__named100'}+{jobs_dir / 'swebv-heldout-1-p2__invincible-agent__deepseek-deepseek-flash__named28'}"
        d_spec = f"{jobs_dir / 'swebv-heldout-1__droid__deepseek-deepseek-flash__named100'}+{jobs_dir / 'swebv-heldout-1-p2__droid__deepseek-deepseek-flash__named22'}"
        cc_spec = f"{jobs_dir / 'swebv-heldout-1__claude-code__deepseek-deepseek-flash__named100'}+{jobs_dir / 'swebv-heldout-1-p2__claude-code__deepseek-deepseek-flash__named36'}"
        rep_proc = subprocess.run(
            [
                sys.executable, "-I", str(BENCH / "h2h_report.py"),
                "--ia", ia_spec,
                "--droid", d_spec,
                "--claude-code", cc_spec,
                "--splits", str(REAL_SPLITS),
                "--state-dir", str(self.bench_root / "state"),
                "--tasks-dir", str(self.root / "no-cache"),
                "--expected-runs", "1",
                "--bootstrap", "2000",
                "--json",
            ],
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(rep_proc.returncode, 0, rep_proc.stderr)
        rep = json.loads(rep_proc.stdout)
        self.assertTrue(rep["concluded"])
        self.assertTrue(rep["best"])
        self.assertEqual(rep["verdict"], "best")
        self.assertEqual(rep["per_split"]["heldout"]["invincible-agent"]["clean_passes_per_run"], [75])
        self.assertEqual(rep["per_split"]["heldout"]["droid"]["clean_passes_per_run"], [62])
        self.assertEqual(rep["per_split"]["heldout"]["claude-code"]["clean_passes_per_run"], [58])
        self.assertTrue(rep["per_split"]["heldout"]["invincible-agent"]["ledger_complete"])
        self.assertEqual(len(rep["jobs"]), 6)


if __name__ == "__main__":
    unittest.main()
