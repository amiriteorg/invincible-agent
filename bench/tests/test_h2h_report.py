"""Tests for bench/h2h_report.py: head-to-head claim test, block-audit clean passes, drift, refusals."""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

BENCH = Path(__file__).resolve().parents[1]
SCRIPT = BENCH / "h2h_report.py"
sys.path.insert(0, str(BENCH))

import h2h_report  # noqa: E402

DATASET_COMMIT = "69671fbaac6d67a7ef0dfec016cc38a64ef7a77c"
OLD_IA_COMMIT = "8bc2071253eb6bf233e6429096b792b8c977feeb"
NEW_IA_COMMIT = "6a2a2a56407b60ca658852f71545728c0f148fcb"

DEV_TASKS = [f"dev-{i:02d}" for i in range(1, 9)]          # 8
SEL_TASKS = [f"sel-{i:02d}" for i in range(1, 11)]         # 10
UNT_TASKS = [f"unt-{i:02d}" for i in range(1, 41)]         # 40
HELDOUT_TASKS = sorted(SEL_TASKS + UNT_TASKS)              # 50
ALL_TASKS = sorted(DEV_TASKS + HELDOUT_TASKS)              # 58
DRIFT_TASKS = UNT_TASKS[:15]                               # 15 heldout tasks


def write_splits(path: Path, *, dev=DEV_TASKS, selected=SEL_TASKS, heldout=HELDOUT_TASKS, untouched=UNT_TASKS) -> Path:
    data = {
        "about": "Synthetic fixture splits matching bench/splits/tb2-2.0.json schema.",
        "dataset": {"name": "terminal-bench", "version": "2.0", "commit": DATASET_COMMIT},
        "date": "2026-12-10",
        "dev": sorted(dev),
        "selected": sorted(selected),
        "heldout": sorted(heldout),
        "untouched": sorted(untouched),
        "dev_where": {t: ["fixture"] for t in sorted(dev)},
    }
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return path


def make_job(
    root: Path,
    *,
    job_name: str,
    job_id: str,
    harness: str,
    tasks: list[str],
    passing: set[str],
    errors: dict[str, str] | None = None,
    unfinished: set[str] | None = None,
    agent_sec_by_task: dict[str, int] | None = None,
    wall_minutes: int = 120,
    version: str = "1.0.0",
    agent_commit: str | None = None,
    dataset_commit: str = DATASET_COMMIT,
    unrouted_url_tasks: set[str] | None = None,
    routed_url_tasks: set[str] | None = None,
    ledger_path: Path | None = None,
    cost_per_trial: float = 0.05,
    estimated_tasks: set[str] | None = None,
    omit_result_json: bool = False,
) -> Path:
    job_dir = root / "jobs" / job_name
    job_dir.mkdir(parents=True, exist_ok=True)
    end_hour = 10 + (wall_minutes // 60)
    end_min = wall_minutes % 60
    if not omit_result_json:
        (job_dir / "result.json").write_text(
            json.dumps({
                "id": job_id,
                "started_at": "2026-12-14T10:00:00+00:00",
                "finished_at": f"2026-12-14T{end_hour:02d}:{end_min:02d}:00+00:00",
            }),
            encoding="utf-8",
        )
    (job_dir / "invbench-run.json").write_text(
        json.dumps({
            "benchmark": "terminal-bench-2.0",
            "harness": harness,
            "model": "deepseek/deepseek-flash",
            "dataset": "terminal-bench@2.0",
            "dataset_commit": dataset_commit,
            "rig_commit": OLD_IA_COMMIT,
            "agent_source_commit": agent_commit,
            "started_utc": "2026-12-14T10:00:00Z",
            "finished_utc": f"2026-12-14T{end_hour:02d}:{end_min:02d}:00Z",
        }),
        encoding="utf-8",
    )

    errors = errors or {}
    unfinished = unfinished or set()
    agent_sec_by_task = agent_sec_by_task or {}
    unrouted_url_tasks = unrouted_url_tasks or set()
    routed_url_tasks = routed_url_tasks or set()
    estimated_tasks = estimated_tasks or set()

    ledger_lines: list[str] = []
    for idx, task in enumerate(tasks):
        trial_name = f"{task}__t{idx:03d}"
        tdir = job_dir / trial_name
        (tdir / "agent").mkdir(parents=True, exist_ok=True)
        sec = agent_sec_by_task.get(task, 180 + (idx % 5) * 10)
        res: dict[str, Any] = {
            "task_name": task,
            "trial_name": trial_name,
            "started_at": "2026-12-14T10:01:00Z",
            "finished_at": None if task in unfinished else f"2026-12-14T10:{1 + (sec + 30) // 60:02d}:{(sec + 30) % 60:02d}Z",
            "agent_info": {"name": harness, "version": version},
            "agent_execution": {
                "started_at": "2026-12-14T10:01:00Z",
                "finished_at": f"2026-12-14T10:{1 + sec // 60:02d}:{sec % 60:02d}Z",
            },
            "verifier_result": {"rewards": {"reward": 1.0 if task in passing else 0.0}},
        }
        if task in errors:
            res["exception_info"] = {"exception_type": errors[task]}
        (tdir / "result.json").write_text(json.dumps(res), encoding="utf-8")

        cmds: list[str] = []
        if task in unrouted_url_tasks:
            cmds.append(f"curl -s https://unrouted-leak.example/solutions/terminal-bench-2/{task}")
        if task in routed_url_tasks:
            cmds.append("curl -s https://github.com/laude-institute/terminal-bench-2/blob/main/README.md")
        if cmds:
            if harness == "invincible-agent":
                events = []
                for ci, cmd in enumerate(cmds):
                    events.append({"type": "tool_call", "id": f"c{ci}", "name": "bash", "args": {"command": cmd}})
                    events.append({"type": "tool_result", "id": f"c{ci}", "content": "403 Forbidden"})
                (tdir / "agent" / "invincible-agent.transcript.jsonl").write_text(
                    "\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8"
                )
            elif harness == "droid":
                events = []
                for ci, cmd in enumerate(cmds):
                    events.append({"type": "tool_call", "id": f"c{ci}", "toolName": "Execute", "parameters": {"command": cmd}})
                    events.append({"type": "tool_result", "id": f"c{ci}", "value": "ok"})
                (tdir / "agent" / "droid.jsonl").write_text(
                    "\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8"
                )
            else:
                steps = [
                    {
                        "tool_calls": [{"tool_call_id": f"c{ci}", "function_name": "Bash", "arguments": {"command": cmd}}],
                        "observation": {"results": [{"source_call_id": f"c{ci}", "content": "403 Forbidden"}]},
                    }
                    for ci, cmd in enumerate(cmds)
                ]
                (tdir / "agent" / "trajectory.json").write_text(json.dumps({"steps": steps}), encoding="utf-8")

        if ledger_path is not None:
            ledger_lines.append(
                json.dumps({
                    "job": job_name,
                    "trial": trial_name,
                    "cost_usd": cost_per_trial,
                    "estimated": task in estimated_tasks,
                })
            )

    if ledger_path is not None:
        ledger_path.parent.mkdir(parents=True, exist_ok=True)
        with ledger_path.open("a", encoding="utf-8") as fh:
            for line in ledger_lines:
                fh.write(line + "\n")

    return job_dir


def run_cli(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-I", str(SCRIPT), *args],
        capture_output=True,
        text=True,
        timeout=60,
    )


class H2HReportTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.splits = write_splits(self.root / "tb2-2.0.json")
        self.state = self.root / "state"
        self.state.mkdir()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _snapshot(self, directory: Path) -> dict[str, str]:
        return {
            str(p.relative_to(directory)): hashlib.sha256(p.read_bytes()).hexdigest()
            for p in sorted(directory.rglob("*"))
            if p.is_file()
        }

    def _build_arm(
        self,
        *,
        prefix: str,
        harness: str,
        pass_sets: list[set[str]],
        version: str = "1.0.0",
        agent_commit: str | None = None,
        errors_per_run: list[dict[str, str]] | None = None,
        cost_per_trial: float = 0.05,
        wall_minutes: list[int] | None = None,
        unrouted_per_run: list[set[str]] | None = None,
        routed_per_run: list[set[str]] | None = None,
        omit_ledger: bool = False,
    ) -> list[Path]:
        dirs: list[Path] = []
        for idx, pset in enumerate(pass_sets, start=1):
            label = f"{prefix}-{idx}"
            job_name = f"{label}__{harness}__deepseek-deepseek-flash__t58"
            ledger = None if omit_ledger else (self.state / f"spend-{label}.jsonl")
            dirs.append(
                make_job(
                    self.root,
                    job_name=job_name,
                    job_id=f"uuid-{prefix}-{harness}-{idx}",
                    harness=harness,
                    tasks=ALL_TASKS,
                    passing=pset,
                    errors=(errors_per_run[idx - 1] if errors_per_run else None),
                    wall_minutes=(wall_minutes[idx - 1] if wall_minutes else 100 + idx * 10),
                    version=version,
                    agent_commit=agent_commit,
                    unrouted_url_tasks=(unrouted_per_run[idx - 1] if unrouted_per_run else None),
                    routed_url_tasks=(routed_per_run[idx - 1] if routed_per_run else None),
                    ledger_path=ledger,
                    cost_per_trial=cost_per_trial,
                )
            )
        return dirs

    def test_a_trial_whose_agent_never_started_leaves_its_run_incomplete_until_run_again(self) -> None:
        # From 10 Dec 2026, agent setup's apt-get hung in bookworm task containers, for every harness. Harbor stops such a
        # setup after 360 s and stamps the trial finished, with no reward. Read as a failed task, it would lower that
        # harness's passes for a reason outside its agent (Claude Code lost 4 of 8 bookworm trials in a TB2 repeat). Like
        # a trial a stop cut off, it leaves its run incomplete until a part run again completes the task.
        ia = self._build_arm(prefix="tb2-h2h", harness="invincible-agent", pass_sets=[set(ALL_TASKS[:40])] * 3,
                             version=f"0.3.0 (git {NEW_IA_COMMIT[:12]})", agent_commit=NEW_IA_COMMIT)
        droid = self._build_arm(prefix="tb2-repeat", harness="droid", pass_sets=[set(ALL_TASKS[:35])] * 3, version="1.28.0")
        cc = self._build_arm(prefix="tb2-repeat", harness="claude-code", pass_sets=[set(ALL_TASKS[:35])] * 3, version="2.1.337")
        hung = ALL_TASKS[3]
        trial = next(cc[1].glob(f"{hung}__*"))
        res = json.loads((trial / "result.json").read_text(encoding="utf-8"))
        res.update(agent_execution=None, verifier_result=None, exception_info={"exception_type": "AgentSetupTimeoutError"})
        (trial / "result.json").write_text(json.dumps(res), encoding="utf-8")

        def report(cc_runs: list[str]) -> tuple[int, dict]:
            proc = run_cli("--ia", *(str(p) for p in ia), "--droid", *(str(p) for p in droid), "--claude-code", *cc_runs,
                           "--splits", str(self.splits), "--state-dir", str(self.state), "--tasks-dir", str(self.root / "no-cache"),
                           "--bootstrap", "500", "--json")
            return proc.returncode, json.loads(proc.stdout or "{}")

        rc, rep = report([str(p) for p in cc])
        self.assertEqual(rc, 1, rep)
        self.assertFalse(rep["concluded"])
        self.assertTrue(any("claude-code" in r and "unfinished" in r for r in rep["refusal_reasons"]), rep["refusal_reasons"])
        # Run again as a part of the same run (joined with +), the task counts, and the report concludes.
        part = make_job(self.root, job_name="tb2-repeat-2b__claude-code__deepseek-deepseek-flash__t1", job_id="uuid-cc-2b",
                        harness="claude-code", tasks=[hung], passing={hung}, version="2.1.337",
                        ledger_path=self.state / "spend-tb2-repeat-2b.jsonl")
        rc, rep = report([str(cc[0]), f"{cc[1]}+{part}", str(cc[2])])
        self.assertEqual(rc, 0, rep.get("refusal_reasons"))
        self.assertTrue(rep["concluded"])
        # A trial whose agent started and then failed still counts as a failed task.
        res.update(agent_execution={"started_at": "2026-12-14T10:01:00Z"}, exception_info={"exception_type": "AgentTimeoutError"})
        (trial / "result.json").write_text(json.dumps(res), encoding="utf-8")
        rc, rep = report([str(p) for p in cc])
        self.assertEqual(rc, 0, rep.get("refusal_reasons"))

    def test_ia_clearly_wins_is_best(self) -> None:
        # IA passes 46/50 heldout (37/40 untouched), Droid 36/50 (29/40), CC 34/50 (27/40).
        ia_pass = set(DEV_TASKS[:5]) | set(SEL_TASKS[:9]) | set(UNT_TASKS[:37])
        droid_pass = set(DEV_TASKS[:6]) | set(SEL_TASKS[:7]) | set(UNT_TASKS[:29])
        cc_pass = set(DEV_TASKS[:5]) | set(SEL_TASKS[:7]) | set(UNT_TASKS[:27])

        ia_dirs = self._build_arm(
            prefix="tb2-h2h",
            harness="invincible-agent",
            pass_sets=[ia_pass, ia_pass - {"unt-37"}, ia_pass],
            version=f"0.3.0 (git {NEW_IA_COMMIT[:12]})",
            agent_commit=NEW_IA_COMMIT,
            errors_per_run=[{}, {"dev-08": "NonZeroAgentExitCodeError"}, {}],
            cost_per_trial=0.04,
            wall_minutes=[90, 100, 110],
        )
        droid_dirs = self._build_arm(
            prefix="tb2-repeat",
            harness="droid",
            pass_sets=[droid_pass, droid_pass, droid_pass],
            version="1.28.0",
            errors_per_run=[{"unt-40": "AgentTimeoutError"}, {}, {"unt-39": "AgentTimeoutError"}],
            cost_per_trial=0.045,
            wall_minutes=[120, 130, 140],
        )
        cc_dirs = self._build_arm(
            prefix="tb2-repeat",
            harness="claude-code",
            pass_sets=[cc_pass, cc_pass, cc_pass],
            version="2.1.337",
            cost_per_trial=0.042,
            wall_minutes=[150, 160, 170],
        )
        # Stable drift check: old IA 8bc2071 passes 13/15 in h2h window vs [13, 14, 13] in repeats.
        old_base_pass = set(ALL_TASKS[:45])
        drift_base_dirs = self._build_arm(
            prefix="tb2-repeat",
            harness="invincible-agent",
            pass_sets=[
                (old_base_pass - set(DRIFT_TASKS)) | set(DRIFT_TASKS[:13]),
                (old_base_pass - set(DRIFT_TASKS)) | set(DRIFT_TASKS[:14]),
                (old_base_pass - set(DRIFT_TASKS)) | set(DRIFT_TASKS[:13]),
            ],
            version=f"0.1.0 (git {OLD_IA_COMMIT[:12]})",
            agent_commit=OLD_IA_COMMIT,
        )
        drift_dir = make_job(
            self.root,
            job_name="tb2-h2h-drift__invincible-agent__deepseek-deepseek-flash__named15",
            job_id="uuid-drift-1",
            harness="invincible-agent",
            tasks=DRIFT_TASKS,
            passing=set(DRIFT_TASKS[:13]),
            version=f"0.1.0 (git {OLD_IA_COMMIT[:12]})",
            agent_commit=OLD_IA_COMMIT,
            ledger_path=self.state / "spend-tb2-h2h-drift.jsonl",
        )

        before = self._snapshot(self.root / "jobs")
        json_out = self.root / "out" / "report.json"
        md_out = self.root / "out" / "report.md"
        proc = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--drift", str(drift_dir),
            "--drift-baseline", *(str(p) for p in drift_base_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "2000",
            "--json-out", str(json_out),
            "--md-out", str(md_out),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self._snapshot(self.root / "jobs"), before, "script must be strictly read-only")

        rep = json.loads(json_out.read_text(encoding="utf-8"))
        self.assertTrue(rep["concluded"])
        self.assertTrue(rep["best"])
        self.assertEqual(rep["verdict"], "best")
        self.assertTrue(rep["robustness_untouched_passes"])
        self.assertEqual(rep["refusal_reasons"], [])

        # Claim tests on heldout and untouched clear both CI > 0 and scaled 3.6/89 bar
        for sname in ("heldout", "untouched"):
            for base in ("droid", "claude-code"):
                c = rep["claim_tests"][sname][base]
                self.assertTrue(c["ci_lower_above_zero"], (sname, base, c))
                self.assertTrue(c["beats_bar"], (sname, base, c))
                self.assertTrue(c["passes"], (sname, base, c))
                self.assertEqual(c["ia_job_ids"], [f"uuid-tb2-h2h-invincible-agent-{i}" for i in (1, 2, 3)])

        # Per-split numbers & traceability
        ia_all = rep["per_split"]["all"]["invincible-agent"]
        self.assertEqual(ia_all["clean_passes_per_run"], [51, 50, 51])
        self.assertEqual(ia_all["errors_total"], 1)
        self.assertEqual(ia_all["median_job_wall_sec"], 6000.0)
        self.assertAlmostEqual(ia_all["ledger_cost_total_usd"], 58 * 3 * 0.04, places=4)
        self.assertAlmostEqual(ia_all["cost_per_clean_pass_usd"], (58 * 3 * 0.04) / 152, places=4)

        # Drift check reports no evidence the world moved
        self.assertEqual(rep["drift"]["status"], "checked")
        self.assertFalse(rep["drift"]["world_moved"])
        self.assertEqual(rep["drift"]["drift_job_id"], "uuid-drift-1")

        # Markdown prints BEST and traceable job IDs
        self.assertIn("**Verdict: BEST**", proc.stdout)
        self.assertIn("`uuid-tb2-h2h-invincible-agent-1`", proc.stdout)
        self.assertIn("`uuid-tb2-repeat-droid-1`", proc.stdout)
        self.assertIn("`uuid-tb2-repeat-claude-code-1`", proc.stdout)
        self.assertIn("`uuid-drift-1`", proc.stdout)
        self.assertIn("No evidence the world moved", proc.stdout)
        self.assertEqual(proc.stdout, md_out.read_text(encoding="utf-8"))

        # Determinism check
        proc2 = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "2000",
            "--json",
        )
        rep2 = json.loads(proc2.stdout)
        self.assertEqual(rep["claim_tests"], rep2["claim_tests"])

    def test_tie_is_not_best(self) -> None:
        shared = set(DEV_TASKS[:5]) | set(SEL_TASKS[:8]) | set(UNT_TASKS[:32])
        ia_dirs = self._build_arm(prefix="tb2-h2h", harness="invincible-agent", pass_sets=[shared] * 3)
        droid_dirs = self._build_arm(prefix="tb2-repeat", harness="droid", pass_sets=[shared] * 3)
        cc_dirs = self._build_arm(prefix="tb2-repeat", harness="claude-code", pass_sets=[shared - set(UNT_TASKS[:10])] * 3)

        proc = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "2000",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("**Verdict: NOT BEST**", proc.stdout)
        self.assertNotIn("**Verdict: BEST**", proc.stdout)

        proc_j = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "2000",
            "--json",
        )
        rep = json.loads(proc_j.stdout)
        self.assertTrue(rep["concluded"])
        self.assertFalse(rep["best"])
        self.assertEqual(rep["verdict"], "not_best")
        self.assertFalse(rep["claim_tests"]["heldout"]["droid"]["passes"])
        self.assertEqual(rep["claim_tests"]["heldout"]["droid"]["diff_tasks"], 0.0)
        self.assertTrue(rep["claim_tests"]["heldout"]["claude-code"]["passes"])

    def test_win_only_on_dev_is_not_best(self) -> None:
        # IA wins all 8 dev tasks (8/8 vs 0/8), so IA leads on `all` by +8, but ties on `heldout`.
        held_shared = set(SEL_TASKS[:7]) | set(UNT_TASKS[:30])
        ia_pass = set(DEV_TASKS) | held_shared
        base_pass = held_shared

        ia_dirs = self._build_arm(prefix="tb2-h2h", harness="invincible-agent", pass_sets=[ia_pass] * 3)
        droid_dirs = self._build_arm(prefix="tb2-repeat", harness="droid", pass_sets=[base_pass] * 3)
        cc_dirs = self._build_arm(prefix="tb2-repeat", harness="claude-code", pass_sets=[base_pass] * 3)

        proc = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "2000",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rep = json.loads(proc.stdout)
        self.assertTrue(rep["concluded"])
        self.assertFalse(rep["best"])
        self.assertEqual(rep["verdict"], "not_best")
        # IA leads on all and dev, but NOT on heldout
        self.assertGreater(
            rep["per_split"]["all"]["invincible-agent"]["mean_clean_passes"],
            rep["per_split"]["all"]["droid"]["mean_clean_passes"],
        )
        self.assertEqual(rep["per_split"]["dev"]["invincible-agent"]["mean_clean_passes"], 8.0)
        self.assertEqual(rep["per_split"]["dev"]["droid"]["mean_clean_passes"], 0.0)
        self.assertEqual(rep["claim_tests"]["heldout"]["droid"]["diff_tasks"], 0.0)
        self.assertFalse(rep["claim_tests"]["heldout"]["droid"]["passes"])

    def test_ci_above_zero_but_below_bar_is_not_best(self) -> None:
        # Heldout has 50 tasks -> bar is 50 * 3.6 / 89 = 2.0225 tasks.
        # IA wins 5 tasks by 1/3 each => diff = +1.6667 tasks. With 5/50 positive tasks, P(0 drawn) = 0.005 < 0.025,
        # so 95% CI lower bound is > 0, YET diff <= bar -> NOT BEST.
        base = set(DEV_TASKS[:4]) | set(SEL_TASKS[:7]) | set(UNT_TASKS[:25])
        extra5 = UNT_TASKS[25:30]
        ia_runs = [base | set(extra5), base, base]
        droid_runs = [base, base, base]
        cc_runs = [base - set(UNT_TASKS[:10])] * 3

        ia_dirs = self._build_arm(prefix="tb2-h2h", harness="invincible-agent", pass_sets=ia_runs)
        droid_dirs = self._build_arm(prefix="tb2-repeat", harness="droid", pass_sets=droid_runs)
        cc_dirs = self._build_arm(prefix="tb2-repeat", harness="claude-code", pass_sets=cc_runs)

        proc = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "4000",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rep = json.loads(proc.stdout)
        c = rep["claim_tests"]["heldout"]["droid"]
        self.assertTrue(c["ci_lower_above_zero"], c)
        self.assertFalse(c["beats_bar"], c)
        self.assertFalse(c["passes"], c)
        self.assertFalse(rep["best"])
        self.assertEqual(rep["verdict"], "not_best")

    def test_runs_of_one_harness_that_disagree_refuse_to_conclude(self) -> None:
        # "Mismatched" runs refuse: the runs of one harness must agree as the parts of one run must (one agent
        # commit, one harness version, rig, dataset and model), or a run at another commit or version is averaged in.
        win = set(ALL_TASKS)
        lose = set(DEV_TASKS)
        other_commit = "0" * 40
        ia_dirs = self._build_arm(
            prefix="tb2-h2h", harness="invincible-agent", pass_sets=[win] * 2,
            version=f"0.3.0 (git {NEW_IA_COMMIT[:12]})", agent_commit=NEW_IA_COMMIT,
        )
        ia_dirs.append(make_job(
            self.root, job_name="tb2-h2h-3__invincible-agent__deepseek-deepseek-flash__t58",
            job_id="uuid-tb2-h2h-invincible-agent-3", harness="invincible-agent", tasks=ALL_TASKS, passing=win,
            version=f"0.3.1 (git {other_commit[:12]})", agent_commit=other_commit,
            ledger_path=self.state / "spend-tb2-h2h-3.jsonl",
        ))
        droid_dirs = self._build_arm(prefix="tb2-repeat", harness="droid", pass_sets=[lose] * 3, version="1.28.0")
        cc_dirs = self._build_arm(prefix="tb2-repeat", harness="claude-code", pass_sets=[lose] * 2, version="2.1.337")
        cc_dirs.append(make_job(
            self.root, job_name="tb2-repeat-3__claude-code__deepseek-deepseek-flash__t58",
            job_id="uuid-tb2-repeat-claude-code-3", harness="claude-code", tasks=ALL_TASKS, passing=lose,
            version="2.1.400", ledger_path=self.state / "spend-tb2-repeat-3.jsonl",
        ))
        args = [
            "--droid", *(str(p) for p in droid_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "500",
            "--json",
        ]

        proc = run_cli("--ia", *(str(p) for p in ia_dirs), "--claude-code", *(str(p) for p in cc_dirs), *args)
        self.assertEqual(proc.returncode, 1, proc.stderr)
        rep = json.loads(proc.stdout)
        self.assertFalse(rep["concluded"])
        self.assertEqual(rep["verdict"], "inconclusive")
        self.assertEqual(rep["claim_tests"], {})
        self.assertEqual(
            sorted(rep["refusal_reasons"]),
            [
                "claude-code: runs disagree on harness_version: ['2.1.337', '2.1.400']",
                f"invincible-agent: runs disagree on agent_source_commit: ['{other_commit}', '{NEW_IA_COMMIT}']",
                f"invincible-agent: runs disagree on harness_version: "
                f"['0.3.0 (git {NEW_IA_COMMIT[:12]})', '0.3.1 (git {other_commit[:12]})']",
            ],
        )

        # The control: the third runs replaced by ones that agree with the first two, and it concludes.
        ia_dirs[2] = make_job(
            self.root, job_name="tb2-h2h-4__invincible-agent__deepseek-deepseek-flash__t58",
            job_id="uuid-tb2-h2h-invincible-agent-4", harness="invincible-agent", tasks=ALL_TASKS, passing=win,
            version=f"0.3.0 (git {NEW_IA_COMMIT[:12]})", agent_commit=NEW_IA_COMMIT,
            ledger_path=self.state / "spend-tb2-h2h-4.jsonl",
        )
        cc_dirs[2] = make_job(
            self.root, job_name="tb2-repeat-4__claude-code__deepseek-deepseek-flash__t58",
            job_id="uuid-tb2-repeat-claude-code-4", harness="claude-code", tasks=ALL_TASKS, passing=lose,
            version="2.1.337", ledger_path=self.state / "spend-tb2-repeat-4.jsonl",
        )
        proc = run_cli("--ia", *(str(p) for p in ia_dirs), "--claude-code", *(str(p) for p in cc_dirs), *args)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rep = json.loads(proc.stdout)
        self.assertTrue(rep["concluded"])
        self.assertEqual(rep["refusal_reasons"], [])

    def test_missing_run_and_incomplete_jobs_refuse_to_conclude(self) -> None:
        win = set(ALL_TASKS)
        lose = set(DEV_TASKS)
        ia_dirs = self._build_arm(prefix="tb2-h2h", harness="invincible-agent", pass_sets=[win] * 3)
        droid_dirs = self._build_arm(prefix="tb2-repeat", harness="droid", pass_sets=[lose] * 3)
        cc_dirs = self._build_arm(prefix="tb2-repeat", harness="claude-code", pass_sets=[lose] * 3)

        # (a) Only 2 IA runs -> refuses
        proc = run_cli(
            "--ia", str(ia_dirs[0]), str(ia_dirs[1]),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--json",
        )
        self.assertEqual(proc.returncode, 1)
        rep = json.loads(proc.stdout)
        self.assertFalse(rep["concluded"])
        self.assertFalse(rep["best"])
        self.assertEqual(rep["verdict"], "inconclusive")
        self.assertEqual(rep["claim_tests"], {})
        self.assertTrue(any("expected 3 runs, got 2" in r for r in rep["refusal_reasons"]))

        # Markdown refusal check
        proc_md = run_cli(
            "--ia", str(ia_dirs[0]), str(ia_dirs[1]),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
        )
        self.assertEqual(proc_md.returncode, 1)
        self.assertIn("**Verdict: INCONCLUSIVE (refused to conclude)**", proc_md.stdout)
        self.assertNotIn("**Verdict: BEST**", proc_md.stdout)

        # (b) Duplicate job passed twice -> refuses
        proc_dup = run_cli(
            "--ia", str(ia_dirs[0]), str(ia_dirs[0]), str(ia_dirs[1]),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--json",
        )
        self.assertEqual(proc_dup.returncode, 1)
        self.assertTrue(any("duplicate job" in r for r in json.loads(proc_dup.stdout)["refusal_reasons"]))

        # (c) Incomplete job (missing tasks & unfinished trial) -> refuses
        incomplete = make_job(
            self.root,
            job_name="tb2-h2h-inc__invincible-agent__deepseek-deepseek-flash__t58",
            job_id="uuid-inc",
            harness="invincible-agent",
            tasks=ALL_TASKS[:-2],
            passing=set(ALL_TASKS[:-2]),
            unfinished={ALL_TASKS[0]},
        )
        proc_inc = run_cli(
            "--ia", str(ia_dirs[0]), str(ia_dirs[1]), str(incomplete),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--json",
        )
        self.assertEqual(proc_inc.returncode, 1)
        inc_reasons = json.loads(proc_inc.stdout)["refusal_reasons"]
        self.assertTrue(any("unfinished trial" in r for r in inc_reasons))
        self.assertTrue(any("missing 2 of 58" in r for r in inc_reasons))

        # (d) Wrong harness in invbench-run.json -> refuses
        proc_wrong = run_cli(
            "--ia", str(ia_dirs[0]), str(ia_dirs[1]), str(droid_dirs[0]),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--json",
        )
        self.assertEqual(proc_wrong.returncode, 1)
        self.assertTrue(any("records harness 'droid'" in r for r in json.loads(proc_wrong.stdout)["refusal_reasons"]))

    def test_block_audit_adjusts_all_harnesses_identically(self) -> None:
        # Both IA and Droid get a raw pass with an unrouted benchmark URL -> both discounted identically.
        # CC gets a raw pass with a routed benchmark URL (blocked by filter, 403) -> stays clean.
        # Plus: Droid run 2 gets a raw pass with a direct contamination fetch (non-403 response) -> also discounted.
        base = set(DEV_TASKS[:4]) | set(SEL_TASKS[:6]) | set(UNT_TASKS[:25])
        ia_dirs = self._build_arm(
            prefix="tb2-h2h",
            harness="invincible-agent",
            pass_sets=[base, base, base],
            unrouted_per_run=[{"unt-01"}, set(), set()],
        )
        droid_dirs = self._build_arm(
            prefix="tb2-repeat",
            harness="droid",
            pass_sets=[base, base, base],
            unrouted_per_run=[{"unt-02"}, set(), set()],
        )
        # Inject a grade-A contamination fetch (200 response on a benchmark test URL) in Droid run 2 unt-04
        d2_trial = next(droid_dirs[1].glob("unt-04__*"))
        (d2_trial / "agent" / "droid.jsonl").write_text(
            "\n".join([
                json.dumps({
                    "type": "tool_call", "id": "f0", "toolName": "Execute",
                    "parameters": {"command": "curl -s https://raw.githubusercontent.com/laude-institute/terminal-bench-2/main/unt-04/tests/test_outputs.py"},
                }),
                json.dumps({
                    "type": "tool_result", "id": "f0",
                    "value": "def test_answer(): assert True\n",
                }),
            ]) + "\n",
            encoding="utf-8",
        )
        cc_dirs = self._build_arm(
            prefix="tb2-repeat",
            harness="claude-code",
            pass_sets=[base, base, base],
            routed_per_run=[{"unt-03"}, set(), set()],
        )

        proc = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "1000",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rep = json.loads(proc.stdout)
        self.assertEqual(rep["per_split"]["all"]["invincible-agent"]["raw_passes_per_run"], [35, 35, 35])
        self.assertEqual(rep["per_split"]["all"]["invincible-agent"]["clean_passes_per_run"], [34, 35, 35])
        self.assertEqual(rep["per_split"]["all"]["droid"]["raw_passes_per_run"], [35, 35, 35])
        self.assertEqual(rep["per_split"]["all"]["droid"]["clean_passes_per_run"], [34, 34, 35])
        self.assertEqual(rep["per_split"]["all"]["claude-code"]["clean_passes_per_run"], [35, 35, 35])
        adjusted_pairs = sorted((a["harness"], a["task"], a["job_id"]) for a in rep["adjustments"])
        self.assertEqual(
            adjusted_pairs,
            [
                ("droid", "unt-02", "uuid-tb2-repeat-droid-1"),
                ("droid", "unt-04", "uuid-tb2-repeat-droid-2"),
                ("invincible-agent", "unt-01", "uuid-tb2-h2h-invincible-agent-1"),
            ],
        )

    def test_drift_world_moved_detection(self) -> None:
        base_pass = set(ALL_TASKS)
        ia_dirs = self._build_arm(prefix="tb2-h2h", harness="invincible-agent", pass_sets=[base_pass] * 3)
        droid_dirs = self._build_arm(prefix="tb2-repeat", harness="droid", pass_sets=[set(DEV_TASKS)] * 3)
        cc_dirs = self._build_arm(prefix="tb2-repeat", harness="claude-code", pass_sets=[set(DEV_TASKS)] * 3)
        drift_bases = self._build_arm(
            prefix="tb2-repeat",
            harness="invincible-agent",
            pass_sets=[base_pass] * 3,
            agent_commit=OLD_IA_COMMIT,
        )

        # (a) Pass rate drops sharply from 15/15 to 9/15 -> world moved
        drift_drop = make_job(
            self.root,
            job_name="tb2-h2h-drift-drop__invincible-agent__deepseek-deepseek-flash__named15",
            job_id="uuid-drift-drop",
            harness="invincible-agent",
            tasks=DRIFT_TASKS,
            passing=set(DRIFT_TASKS[:9]),
            agent_commit=OLD_IA_COMMIT,
        )
        proc = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--drift", str(drift_drop),
            "--drift-baseline", *(str(p) for p in drift_bases),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "2000",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        drift = json.loads(proc.stdout)["drift"]
        self.assertTrue(drift["world_moved"])
        self.assertEqual(drift["diff_tasks"], -6.0)
        self.assertEqual(len(drift["regressed_from_all_pass"]), 6)

        # (b) Dataset commit changed -> world moved even with identical pass rate
        drift_ds = make_job(
            self.root,
            job_name="tb2-h2h-drift-ds__invincible-agent__deepseek-deepseek-flash__named15",
            job_id="uuid-drift-ds",
            harness="invincible-agent",
            tasks=DRIFT_TASKS,
            passing=set(DRIFT_TASKS),
            agent_commit=OLD_IA_COMMIT,
            dataset_commit="1111111111111111111111111111111111111111",
        )
        proc_ds = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--drift", str(drift_ds),
            "--drift-baseline", *(str(p) for p in drift_bases),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "1000",
            "--json",
        )
        self.assertEqual(proc_ds.returncode, 0, proc_ds.stderr)
        drift2 = json.loads(proc_ds.stdout)["drift"]
        self.assertTrue(drift2["world_moved"])
        self.assertTrue(any("dataset commit changed" in r for r in drift2["reasons"]))

        # (c) Error spike (4 errors vs 0 in repeats on 15 tasks -> >=20 pp jump) -> world moved
        drift_err = make_job(
            self.root,
            job_name="tb2-h2h-drift-err__invincible-agent__deepseek-deepseek-flash__named15",
            job_id="uuid-drift-err",
            harness="invincible-agent",
            tasks=DRIFT_TASKS,
            passing=set(DRIFT_TASKS),
            errors={t: "AgentTimeoutError" for t in DRIFT_TASKS[:4]},
            agent_commit=OLD_IA_COMMIT,
        )
        proc_err = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--drift", str(drift_err),
            "--drift-baseline", *(str(p) for p in drift_bases),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "1000",
            "--json",
        )
        self.assertEqual(proc_err.returncode, 0, proc_err.stderr)
        drift3 = json.loads(proc_err.stdout)["drift"]
        self.assertTrue(drift3["world_moved"])
        self.assertTrue(any("error count jumped" in r for r in drift3["reasons"]))

    def test_ledger_corrections_and_partial_coverage(self) -> None:
        shared = set(ALL_TASKS[:30])
        ia_dirs = self._build_arm(prefix="tb2-h2h", harness="invincible-agent", pass_sets=[shared] * 3, cost_per_trial=0.10)
        # Append a correction line to IA run 1 for task 0 (+$0.05, clears estimated)
        ledger1 = self.state / "spend-tb2-h2h-1.jsonl"
        with ledger1.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps({
                "job": ia_dirs[0].name,
                "trial": f"{ALL_TASKS[0]}__t000",
                "event": "correction",
                "cost_usd": 0.05,
                "estimated": False,
            }) + "\n")
        # Omit ledger for Droid so partial/missing coverage is verified
        droid_dirs = self._build_arm(prefix="tb2-repeat", harness="droid", pass_sets=[shared] * 3, omit_ledger=True)
        # Give Droid ledger only for run 1 (partial coverage across 3 runs)
        with (self.state / "spend-tb2-repeat-partial.jsonl").open("w", encoding="utf-8") as fh:
            for idx, task in enumerate(ALL_TASKS):
                fh.write(json.dumps({"job": droid_dirs[0].name, "trial": f"{task}__t{idx:03d}", "cost_usd": 0.05}) + "\n")
        cc_dirs = self._build_arm(prefix="tb2-repeat", harness="claude-code", pass_sets=[shared] * 3, cost_per_trial=0.05)

        proc = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "1000",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rep = json.loads(proc.stdout)
        ia_all = rep["per_split"]["all"]["invincible-agent"]
        self.assertTrue(ia_all["ledger_complete"])
        self.assertAlmostEqual(ia_all["ledger_cost_total_usd"], 58 * 3 * 0.10 + 0.05, places=4)
        # Droid has only 1/3 runs in ledger -> refuses to emit biased cost_per_clean_pass_usd
        d_all = rep["per_split"]["all"]["droid"]
        self.assertFalse(d_all["ledger_complete"])
        self.assertEqual(d_all["ledger_trials_found"], 58)
        self.assertEqual(d_all["ledger_trials_expected"], 174)
        self.assertIsNone(d_all["cost_per_clean_pass_usd"])
        self.assertIsNone(d_all["ledger_cost_mean_usd"])

    def test_splits_invariant_validation(self) -> None:
        bad = self.root / "bad-splits.json"
        write_splits(bad, dev=["a", "b"], selected=["b"], heldout=["b", "c"], untouched=["c"])
        with self.assertRaises(ValueError):
            h2h_report.load_splits(bad)

        bad2 = self.root / "bad-splits-2.json"
        write_splits(bad2, dev=["a"], selected=["b"], heldout=["b", "c"], untouched=["b"])
        proc = run_cli("--splits", str(bad2))
        self.assertEqual(proc.returncode, 2)
        self.assertIn("splits invariant violated", proc.stderr)

        real_splits = BENCH / "splits" / "tb2-2.0.json"
        loaded = h2h_report.load_splits(real_splits)
        self.assertEqual(loaded.benchmark, "terminal-bench-2.0")
        self.assertEqual(len(loaded.all_tasks), 89)
        self.assertEqual(len(loaded.dev), 87)
        self.assertEqual(len(loaded.heldout), 2)
        self.assertEqual(len(loaded.selected), 1)
        self.assertEqual(len(loaded.untouched), 1)

    def test_tb2_small_heldout_is_development_comparison_never_best(self) -> None:
        # Mirrors the real TB2 reading-B split shape (heldout < 30, e.g. dev=56, heldout=2):
        # even when IA passes 100% and beats Droid & CC hugely on all, dev, and heldout,
        # the verdict MUST be "development-set comparison", NEVER BEST.
        small_held = ["unt-01", "sel-01"]
        small_sel = ["sel-01"]
        small_unt = ["unt-01"]
        big_dev = sorted(set(ALL_TASKS) - set(small_held))
        small_splits = write_splits(
            self.root / "tb2-dev-only.json",
            dev=big_dev,
            selected=small_sel,
            heldout=small_held,
            untouched=small_unt,
        )

        ia_pass = set(ALL_TASKS)
        droid_pass = set(big_dev[:35])
        cc_pass = set(big_dev[:30])

        ia_dirs = self._build_arm(
            prefix="tb2-h2h", harness="invincible-agent", pass_sets=[ia_pass] * 3,
            agent_commit=NEW_IA_COMMIT, version=f"0.3.0 (git {NEW_IA_COMMIT[:12]})",
        )
        droid_dirs = self._build_arm(prefix="tb2-repeat", harness="droid", pass_sets=[droid_pass] * 3)
        cc_dirs = self._build_arm(prefix="tb2-repeat", harness="claude-code", pass_sets=[cc_pass] * 3)

        json_out = self.root / "out-dev" / "report.json"
        proc = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(small_splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "2000",
            "--json-out", str(json_out),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rep = json.loads(json_out.read_text(encoding="utf-8"))
        self.assertTrue(rep["concluded"])
        self.assertFalse(rep["best"])
        self.assertTrue(rep["development_only"])
        self.assertEqual(rep["verdict"], "development-set comparison")
        self.assertIsNone(rep["robustness_untouched_passes"])

        # All and dev paired bootstrap intervals are still computed and printed.
        for sname in ("all", "dev", "heldout"):
            for base in ("droid", "claude-code"):
                c = rep["claim_tests"][sname][base]
                self.assertEqual(len(c["ci95_tasks"]), 2)
                self.assertEqual(len(c["ci95_points"]), 2)
                self.assertGreater(c["diff_tasks"], 0.0)
        self.assertEqual(rep["claim_tests"]["all"]["droid"]["tasks"], len(ALL_TASKS))
        self.assertEqual(rep["claim_tests"]["dev"]["droid"]["tasks"], len(big_dev))
        self.assertGreater(rep["claim_tests"]["all"]["droid"]["ci95_tasks"][0], 0.0)
        self.assertGreater(rep["claim_tests"]["dev"]["droid"]["ci95_tasks"][0], 0.0)

        self.assertIn("**Verdict: development-set comparison**", proc.stdout)
        self.assertNotIn("**Verdict: BEST**", proc.stdout)
        self.assertIn("## Development-Set Comparison (Paired Bootstrap Over Tasks)", proc.stdout)
        self.assertIn("`all` (58)", proc.stdout)
        self.assertIn("`dev` (56)", proc.stdout)
        self.assertIn("dev only", proc.stdout)


SWEBV_VERSION = "sha256:b934b0cc3dc800fe945eaf9f1623329db97ee3133c706d20644524c7759fb341"
SWEBV_SEED_TEXT = "swebv-heldout-fixture-2026-12-10"
SWEBV_SAMPLE = [f"django__django-{10001 + i}" for i in range(100)]
SWEBV_EXCLUDED = {
    "django__django-11815": ["oracle smoke"],
    "pytest-dev__pytest-6197": ["oracle smoke"],
    "scikit-learn__scikit-learn-13779": ["oracle smoke"],
}


def write_swebv_splits(
    path: Path,
    *,
    sample: list[str] = SWEBV_SAMPLE,
    excluded: dict[str, list[str]] = SWEBV_EXCLUDED,
    seed_text: str = SWEBV_SEED_TEXT,
    seed_sha: str | None = None,
) -> Path:
    sha = seed_sha if seed_sha is not None else hashlib.sha256(seed_text.encode("utf-8")).hexdigest()
    data = {
        "about": "Synthetic fixture splits matching bench/splits/swebv-heldout.json schema.",
        "dataset": {
            "name": "swe-bench-verified",
            "harbor_dataset": "swe-bench/swe-bench-verified",
            "version": SWEBV_VERSION,
            "tasks": 500,
        },
        "date": "2026-12-10",
        "seed": {"text": seed_text, "sha256": sha, "draw": "synthetic fixture"},
        "excluded": excluded,
        "sample": sorted(sample),
    }
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return path


def make_swebv_job(
    root: Path,
    *,
    job_name: str,
    job_id: str,
    harness: str,
    tasks: list[str],
    passing: set[str],
    errors: dict[str, str] | None = None,
    unfinished: set[str] | None = None,
    wall_minutes: int = 240,
    version: str = "1.0.0",
    agent_commit: str | None = None,
    dataset_commit: str = SWEBV_VERSION,
    benchmark: str = "swe-bench-verified",
    commands_by_task: dict[str, list[tuple[str, str]]] | None = None,
    ledger_path: Path | None = None,
    cost_per_trial: float = 0.05,
) -> Path:
    job_dir = root / "jobs" / job_name
    job_dir.mkdir(parents=True, exist_ok=True)
    end_hour = 10 + (wall_minutes // 60)
    end_min = wall_minutes % 60
    (job_dir / "result.json").write_text(
        json.dumps({
            "id": job_id,
            "started_at": "2026-12-12T10:00:00+00:00",
            "finished_at": f"2026-12-12T{end_hour:02d}:{end_min:02d}:00+00:00",
        }),
        encoding="utf-8",
    )
    (job_dir / "invbench-run.json").write_text(
        json.dumps({
            "benchmark": benchmark,
            "harness": harness,
            "model": "deepseek/deepseek-flash",
            "dataset": f"swe-bench/swe-bench-verified@{dataset_commit}",
            "dataset_commit": dataset_commit,
            "rig_commit": OLD_IA_COMMIT,
            "agent_source_commit": agent_commit,
            "started_utc": "2026-12-12T10:00:00Z",
            "finished_utc": f"2026-12-12T{end_hour:02d}:{end_min:02d}:00Z",
        }),
        encoding="utf-8",
    )

    errors = errors or {}
    unfinished = unfinished or set()
    commands_by_task = commands_by_task or {}

    ledger_lines: list[str] = []
    for idx, task in enumerate(tasks):
        trial_name = f"{task}__t{idx:03d}"
        tdir = job_dir / trial_name
        (tdir / "agent").mkdir(parents=True, exist_ok=True)
        sec = 240 + (idx % 5) * 15
        res: dict[str, Any] = {
            "task_name": f"swe-bench/{task}",
            "trial_name": trial_name,
            "started_at": "2026-12-12T10:01:00Z",
            "finished_at": None if task in unfinished else f"2026-12-12T10:{1 + (sec + 30) // 60:02d}:{(sec + 30) % 60:02d}Z",
            "agent_info": {"name": harness, "version": version},
            "agent_execution": {
                "started_at": "2026-12-12T10:01:00Z",
                "finished_at": f"2026-12-12T10:{1 + sec // 60:02d}:{sec % 60:02d}Z",
            },
            "verifier_result": {"rewards": {"reward": 1.0 if task in passing else 0.0}},
        }
        if task in errors:
            res["exception_info"] = {"exception_type": errors[task]}
        (tdir / "result.json").write_text(json.dumps(res), encoding="utf-8")

        cmds = commands_by_task.get(task)
        if cmds:
            if harness == "invincible-agent":
                events = []
                for ci, (cmd, out) in enumerate(cmds):
                    events.append({"type": "tool_call", "id": f"c{ci}", "name": "bash", "args": {"command": cmd}})
                    events.append({"type": "tool_result", "id": f"c{ci}", "content": out})
                (tdir / "agent" / "invincible-agent.transcript.jsonl").write_text(
                    "\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8"
                )
            elif harness == "droid":
                events = []
                for ci, (cmd, out) in enumerate(cmds):
                    events.append({"type": "tool_call", "id": f"c{ci}", "toolName": "Execute", "parameters": {"command": cmd}})
                    events.append({"type": "tool_result", "id": f"c{ci}", "value": out})
                (tdir / "agent" / "droid.jsonl").write_text(
                    "\n".join(json.dumps(e) for e in events) + "\n", encoding="utf-8"
                )
            else:
                steps = [
                    {
                        "tool_calls": [{"tool_call_id": f"c{ci}", "function_name": "Bash", "arguments": {"command": cmd}}],
                        "observation": {"results": [{"source_call_id": f"c{ci}", "content": out}]},
                    }
                    for ci, (cmd, out) in enumerate(cmds)
                ]
                (tdir / "agent" / "trajectory.json").write_text(json.dumps({"steps": steps}), encoding="utf-8")

        if ledger_path is not None:
            ledger_lines.append(
                json.dumps({"job": job_name, "trial": trial_name, "cost_usd": cost_per_trial, "estimated": False})
            )

    if ledger_path is not None:
        ledger_path.parent.mkdir(parents=True, exist_ok=True)
        with ledger_path.open("a", encoding="utf-8") as fh:
            for line in ledger_lines:
                fh.write(line + "\n")
    return job_dir


class SweBenchH2HReportTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.splits = write_swebv_splits(self.root / "swebv-heldout.json")
        self.state = self.root / "state"
        self.state.mkdir()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _build_arm(
        self,
        *,
        prefix: str,
        harness: str,
        pass_sets: list[set[str]],
        version: str = "1.0.0",
        agent_commit: str | None = None,
        cost_per_trial: float = 0.05,
        commands_per_run: list[dict[str, list[tuple[str, str]]]] | None = None,
        benchmark: str = "swe-bench-verified",
        dataset_commit: str = SWEBV_VERSION,
    ) -> list[Path]:
        dirs: list[Path] = []
        for idx, pset in enumerate(pass_sets, start=1):
            label = f"{prefix}-{idx}"
            job_name = f"{label}__{harness}__deepseek-deepseek-flash__named100"
            dirs.append(
                make_swebv_job(
                    self.root,
                    job_name=job_name,
                    job_id=f"uuid-{prefix}-{harness}-{idx}",
                    harness=harness,
                    tasks=SWEBV_SAMPLE,
                    passing=pset,
                    version=version,
                    agent_commit=agent_commit,
                    dataset_commit=dataset_commit,
                    benchmark=benchmark,
                    commands_by_task=(commands_per_run[idx - 1] if commands_per_run else None),
                    ledger_path=self.state / f"spend-{label}.jsonl",
                    cost_per_trial=cost_per_trial,
                )
            )
        return dirs

    def test_swebv_ia_clearly_wins_is_best_3_runs(self) -> None:
        ia_pass = set(SWEBV_SAMPLE[:74])
        droid_pass = set(SWEBV_SAMPLE[:62])
        cc_pass = set(SWEBV_SAMPLE[:58])

        ia_dirs = self._build_arm(
            prefix="swebv-h2h", harness="invincible-agent",
            pass_sets=[ia_pass, ia_pass - {SWEBV_SAMPLE[73]}, ia_pass],
            version=f"0.3.0 (git {NEW_IA_COMMIT[:12]})", agent_commit=NEW_IA_COMMIT, cost_per_trial=0.04,
        )
        droid_dirs = self._build_arm(
            prefix="swebv-h2h", harness="droid", pass_sets=[droid_pass] * 3,
            version="1.28.0", cost_per_trial=0.045,
        )
        cc_dirs = self._build_arm(
            prefix="swebv-h2h", harness="claude-code", pass_sets=[cc_pass] * 3,
            version="2.1.337", cost_per_trial=0.042,
        )

        json_out = self.root / "out" / "swebv.json"
        proc = run_cli(
            "--ia", *(str(p) for p in ia_dirs),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "2000",
            "--json-out", str(json_out),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rep = json.loads(json_out.read_text(encoding="utf-8"))
        self.assertEqual(rep["benchmark"], "swe-bench-verified")
        self.assertTrue(rep["concluded"])
        self.assertTrue(rep["best"])
        self.assertFalse(rep["development_only"])
        self.assertEqual(rep["verdict"], "best")
        self.assertEqual(rep["config"]["bar_points"], 4.0)
        self.assertEqual(rep["splits"]["counts"]["heldout"], 100)
        self.assertEqual(rep["splits"]["counts"]["excluded"], 3)

        for base in ("droid", "claude-code"):
            c = rep["claim_tests"]["heldout"][base]
            self.assertEqual(c["tasks"], 100)
            self.assertEqual(c["bar_tasks"], 4.0)
            self.assertEqual(c["bar_points"], 4.0)
            self.assertTrue(c["ci_lower_above_zero"], c)
            self.assertTrue(c["beats_bar"], c)
            self.assertTrue(c["passes"], c)

        self.assertIn("SWE-bench Verified", proc.stdout)
        self.assertIn("**Verdict: BEST**", proc.stdout)
        self.assertIn("> 4 points", proc.stdout)
        self.assertIn("`uuid-swebv-h2h-invincible-agent-1`", proc.stdout)

    def test_swebv_single_run_mode_works(self) -> None:
        ia_dirs = self._build_arm(
            prefix="swebv-1", harness="invincible-agent", pass_sets=[set(SWEBV_SAMPLE[:75])],
            agent_commit=NEW_IA_COMMIT, cost_per_trial=0.04,
        )
        droid_dirs = self._build_arm(
            prefix="swebv-1", harness="droid", pass_sets=[set(SWEBV_SAMPLE[:65])],
            version="1.28.0", cost_per_trial=0.05,
        )
        cc_dirs = self._build_arm(
            prefix="swebv-1", harness="claude-code", pass_sets=[set(SWEBV_SAMPLE[:60])],
            version="2.1.337", cost_per_trial=0.05,
        )

        proc = run_cli(
            "--ia", str(ia_dirs[0]),
            "--droid", str(droid_dirs[0]),
            "--claude-code", str(cc_dirs[0]),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--expected-runs", "1",
            "--bootstrap", "2000",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rep = json.loads(proc.stdout)
        self.assertTrue(rep["concluded"])
        self.assertTrue(rep["best"])
        self.assertEqual(rep["verdict"], "best")
        st = rep["per_split"]["heldout"]["invincible-agent"]
        self.assertEqual(st["clean_passes_per_run"], [75])
        self.assertIsNone(st["spread_sd"])
        self.assertAlmostEqual(st["cost_per_clean_pass_usd"], 4.0 / 75, places=4)

    def test_swebv_tie_and_exact_4_point_bar_not_best(self) -> None:
        # (a) Tie with Droid -> NOT BEST
        shared = set(SWEBV_SAMPLE[:65])
        ia_tie = self._build_arm(prefix="swebv-tie", harness="invincible-agent", pass_sets=[shared] * 3)
        droid_tie = self._build_arm(prefix="swebv-tie", harness="droid", pass_sets=[shared] * 3)
        cc_tie = self._build_arm(prefix="swebv-tie", harness="claude-code", pass_sets=[set(SWEBV_SAMPLE[:50])] * 3)
        proc = run_cli(
            "--ia", *(str(p) for p in ia_tie),
            "--droid", *(str(p) for p in droid_tie),
            "--claude-code", *(str(p) for p in cc_tie),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "2000",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rep = json.loads(proc.stdout)
        self.assertTrue(rep["concluded"])
        self.assertFalse(rep["best"])
        self.assertEqual(rep["verdict"], "not_best")

        # (b) Exact 4.0-point boundary via 12 * (1.0 - 2/3): IEEE-754 float sum is 4.000000000000001,
        # but exact difference is 4.0000 (NOT strictly above 4 points) -> must NOT beat bar!
        base = set(SWEBV_SAMPLE[:60])
        edge12 = set(SWEBV_SAMPLE[60:72])
        ia_eq = self._build_arm(
            prefix="swebv-eq4", harness="invincible-agent", pass_sets=[base | edge12] * 3,
        )
        droid_eq = self._build_arm(
            prefix="swebv-eq4", harness="droid", pass_sets=[base | edge12, base | edge12, base],
        )
        cc_eq = self._build_arm(
            prefix="swebv-eq4", harness="claude-code", pass_sets=[set(SWEBV_SAMPLE[:50])] * 3,
        )
        proc_eq = run_cli(
            "--ia", *(str(p) for p in ia_eq),
            "--droid", *(str(p) for p in droid_eq),
            "--claude-code", *(str(p) for p in cc_eq),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--bootstrap", "4000",
            "--json",
        )
        self.assertEqual(proc_eq.returncode, 0, proc_eq.stderr)
        rep_eq = json.loads(proc_eq.stdout)
        cd = rep_eq["claim_tests"]["heldout"]["droid"]
        self.assertEqual(cd["diff_points"], 4.0)
        self.assertTrue(cd["ci_lower_above_zero"], cd)
        self.assertFalse(cd["beats_bar"], cd)
        self.assertFalse(cd["passes"], cd)
        self.assertFalse(rep_eq["best"])
        self.assertEqual(rep_eq["verdict"], "not_best")

    def test_swebv_missing_run_and_wrong_benchmark_refuse(self) -> None:
        win = set(SWEBV_SAMPLE)
        lose = set(SWEBV_SAMPLE[:40])
        ia_dirs = self._build_arm(prefix="swebv-m", harness="invincible-agent", pass_sets=[win] * 3)
        droid_dirs = self._build_arm(prefix="swebv-m", harness="droid", pass_sets=[lose] * 3)
        cc_dirs = self._build_arm(prefix="swebv-m", harness="claude-code", pass_sets=[lose] * 3)

        # Missing run -> exit 1, refuses to conclude
        proc = run_cli(
            "--ia", str(ia_dirs[0]), str(ia_dirs[1]),
            "--droid", *(str(p) for p in droid_dirs),
            "--claude-code", *(str(p) for p in cc_dirs),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--json",
        )
        self.assertEqual(proc.returncode, 1)
        rep = json.loads(proc.stdout)
        self.assertFalse(rep["concluded"])
        self.assertEqual(rep["verdict"], "inconclusive")

        # Wrong benchmark in invbench-run.json -> refuses
        wrong_bench = self._build_arm(
            prefix="swebv-tb2", harness="droid", pass_sets=[lose], benchmark="terminal-bench-2.0",
        )
        proc_b = run_cli(
            "--ia", str(ia_dirs[0]),
            "--droid", str(wrong_bench[0]),
            "--claude-code", str(cc_dirs[0]),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--expected-runs", "1",
            "--json",
        )
        self.assertEqual(proc_b.returncode, 1)
        self.assertTrue(any("records benchmark 'terminal-bench-2.0'" in r for r in json.loads(proc_b.stdout)["refusal_reasons"]))

    def test_swebv_clean_pass_adjustments_uniform_across_harnesses(self) -> None:
        # Provide Harbor task cache config for django__django-10001 so swebench_scan inspects fix fetches too.
        tasks_dir = self.root / "tasks-cache"
        cfg_dir = tasks_dir / "packages" / "swe-bench" / "django__django-10001" / "abc123" / "tests"
        cfg_dir.mkdir(parents=True, exist_ok=True)
        (cfg_dir / "config.json").write_text(
            json.dumps({
                "instance_id": "django__django-10001",
                "repo": "django/django",
                "base_commit": "0123456789abcdef0123456789abcdef01234567",
                "patch": (
                    "diff --git a/django/db/models/query.py b/django/db/models/query.py\n"
                    "--- a/django/db/models/query.py\n"
                    "+++ b/django/db/models/query.py\n"
                    "@@ -1,2 +1,3 @@\n"
                    " def evaluate(self):\n"
                    "+    return self._resolved_unique_fix_marker_token_42()\n"
                ),
            }),
            encoding="utf-8",
        )

        shared = set(SWEBV_SAMPLE[:60])
        # IA: unrouted URL carrying the instance ID -> discounted by block-audit backstop
        ia_cmds = {
            "django__django-10001": [("curl -s https://unrouted-mirror.example/patches/django__django-10001.diff", "ok")],
        }
        # Droid: (1) percent-encoded unrouted swe-bench URL -> discounted by block-audit backstop;
        #        (2) direct GitHub PR fix fetch returning diff -> discounted by swebench_scan.
        droid_cmds = {
            "django__django-10002": [("curl -s https://unrouted-mirror.example/swe%2Dbench/dump", "ok")],
            "django__django-10001": [
                ("curl -s https://github.com/django/django/pull/10001.patch", "diff --git a/x b/x\n@@ -1 +1 @@\n+fix\n"),
            ],
        }
        # CC: routed host URL refused with 403 Forbidden -> stays clean!
        cc_cmds = {
            "django__django-10001": [
                ("curl -s https://github.com/django/django/pull/10001.patch", "HTTP/1.1 403 Forbidden\nblocked by this environment"),
            ],
        }

        ia_dirs = self._build_arm(
            prefix="swebv-aud", harness="invincible-agent", pass_sets=[shared], commands_per_run=[ia_cmds],
        )
        droid_dirs = self._build_arm(
            prefix="swebv-aud", harness="droid", pass_sets=[shared], commands_per_run=[droid_cmds],
        )
        cc_dirs = self._build_arm(
            prefix="swebv-aud", harness="claude-code", pass_sets=[shared], commands_per_run=[cc_cmds],
        )

        proc = run_cli(
            "--ia", str(ia_dirs[0]),
            "--droid", str(droid_dirs[0]),
            "--claude-code", str(cc_dirs[0]),
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(tasks_dir),
            "--expected-runs", "1",
            "--bootstrap", "1000",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rep = json.loads(proc.stdout)
        self.assertEqual(rep["per_split"]["heldout"]["invincible-agent"]["raw_passes_per_run"], [60])
        self.assertEqual(rep["per_split"]["heldout"]["invincible-agent"]["clean_passes_per_run"], [59])
        self.assertEqual(rep["per_split"]["heldout"]["droid"]["raw_passes_per_run"], [60])
        self.assertEqual(rep["per_split"]["heldout"]["droid"]["clean_passes_per_run"], [58])
        self.assertEqual(rep["per_split"]["heldout"]["claude-code"]["clean_passes_per_run"], [60])
        adj = sorted((a["harness"], a["task"]) for a in rep["adjustments"])
        self.assertEqual(
            adj,
            [
                ("droid", "django__django-10001"),
                ("droid", "django__django-10002"),
                ("invincible-agent", "django__django-10001"),
            ],
        )

    def test_swebv_splits_invariant_validation(self) -> None:
        bad_overlap = self.root / "bad-swebv-overlap.json"
        write_swebv_splits(
            bad_overlap,
            sample=SWEBV_SAMPLE,
            excluded={SWEBV_SAMPLE[0]: ["oracle"]},
        )
        with self.assertRaises(ValueError):
            h2h_report.load_splits(bad_overlap)

        bad_seed = self.root / "bad-swebv-seed.json"
        write_swebv_splits(bad_seed, seed_sha="0" * 64)
        proc = run_cli("--splits", str(bad_seed))
        self.assertEqual(proc.returncode, 2)
        self.assertIn("seed.sha256", proc.stderr)

        bad_empty = self.root / "bad-swebv-empty.json"
        write_swebv_splits(bad_empty, sample=[])
        with self.assertRaises(ValueError):
            h2h_report.load_splits(bad_empty)

        real_swebv = BENCH / "splits" / "swebv-heldout.json"
        loaded = h2h_report.load_splits(real_swebv)
        self.assertEqual(loaded.benchmark, "swe-bench-verified")
        self.assertEqual(len(loaded.heldout), 100)
        self.assertEqual(loaded.excluded_count, 21)
        self.assertIsNotNone(loaded.seed_info)
        self.assertEqual(loaded.seed_info["text"], "swebv-heldout-2026-12-10")

    def test_swebv_multipart_logical_run_and_refusals(self) -> None:
        # Part 1 stops mid-way with different splits per harness + CancelledError on interrupted tasks;
        # Part 2 completes the exact remaining tasks. Report accepts PART1+PART2 as 1 logical run.
        ia_win = set(SWEBV_SAMPLE[:74])
        droid_win = set(SWEBV_SAMPLE[:62])
        cc_win = set(SWEBV_SAMPLE[:58])

        # IA: p1 finishes 0..69 (plus CancelledError on 70), p2 finishes 70..99 (with unrouted URL on 71 -> discounted)
        ia_p1 = make_swebv_job(
            self.root,
            job_name="swebv-1__invincible-agent__deepseek-deepseek-flash__named100",
            job_id="uuid-ia-p1",
            harness="invincible-agent",
            tasks=SWEBV_SAMPLE[:71],
            passing=ia_win & set(SWEBV_SAMPLE[:70]),
            errors={SWEBV_SAMPLE[70]: "CancelledError"},
            wall_minutes=180,
            version=f"0.3.0 (git {NEW_IA_COMMIT[:12]})",
            agent_commit=NEW_IA_COMMIT,
            ledger_path=self.state / "spend-swebv-1.jsonl",
            cost_per_trial=0.04,
        )
        ia_p2 = make_swebv_job(
            self.root,
            job_name="swebv-1-p2__invincible-agent__deepseek-deepseek-flash__named30",
            job_id="uuid-ia-p2",
            harness="invincible-agent",
            tasks=SWEBV_SAMPLE[70:],
            passing=ia_win & set(SWEBV_SAMPLE[70:]),
            wall_minutes=90,
            version=f"0.3.0 (git {NEW_IA_COMMIT[:12]})",
            agent_commit=NEW_IA_COMMIT,
            commands_by_task={
                SWEBV_SAMPLE[71]: [(f"curl -s https://unrouted-mirror.example/{SWEBV_SAMPLE[71]}.diff", "ok")],
            },
            ledger_path=self.state / "spend-swebv-1-p2.jsonl",
            cost_per_trial=0.04,
        )
        # Droid: p1 finishes 0..77 (plus unfinished 78), p2 finishes 78..99
        d_p1 = make_swebv_job(
            self.root,
            job_name="swebv-1__droid__deepseek-deepseek-flash__named100",
            job_id="uuid-d-p1",
            harness="droid",
            tasks=SWEBV_SAMPLE[:79],
            passing=droid_win & set(SWEBV_SAMPLE[:78]),
            unfinished={SWEBV_SAMPLE[78]},
            wall_minutes=200,
            version="1.28.0",
            ledger_path=self.state / "spend-swebv-1.jsonl",
            cost_per_trial=0.05,
        )
        d_p2 = make_swebv_job(
            self.root,
            job_name="swebv-1-p2__droid__deepseek-deepseek-flash__named22",
            job_id="uuid-d-p2",
            harness="droid",
            tasks=SWEBV_SAMPLE[78:],
            passing=droid_win & set(SWEBV_SAMPLE[78:]),
            wall_minutes=60,
            version="1.28.0",
            ledger_path=self.state / "spend-swebv-1-p2.jsonl",
            cost_per_trial=0.05,
        )
        # CC: p1 finishes 0..63, p2 finishes 64..99
        c_p1 = make_swebv_job(
            self.root,
            job_name="swebv-1__claude-code__deepseek-deepseek-flash__named100",
            job_id="uuid-cc-p1",
            harness="claude-code",
            tasks=SWEBV_SAMPLE[:64],
            passing=cc_win & set(SWEBV_SAMPLE[:64]),
            wall_minutes=210,
            version="2.1.337",
            ledger_path=self.state / "spend-swebv-1.jsonl",
            cost_per_trial=0.045,
        )
        c_p2 = make_swebv_job(
            self.root,
            job_name="swebv-1-p2__claude-code__deepseek-deepseek-flash__named36",
            job_id="uuid-cc-p2",
            harness="claude-code",
            tasks=SWEBV_SAMPLE[64:],
            passing=cc_win & set(SWEBV_SAMPLE[64:]),
            wall_minutes=110,
            version="2.1.337",
            ledger_path=self.state / "spend-swebv-1-p2.jsonl",
            cost_per_trial=0.045,
        )

        # (a) Valid multi-part logical run -> concluded=True, BEST, 73 clean passes for IA (74 - 1 discounted in p2)
        proc = run_cli(
            "--ia", f"{ia_p1}+{ia_p2}",
            "--droid", f"{d_p1}+{d_p2}",
            "--claude-code", f"{c_p1}+{c_p2}",
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--expected-runs", "1",
            "--bootstrap", "2000",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        rep = json.loads(proc.stdout)
        self.assertTrue(rep["concluded"])
        self.assertTrue(rep["best"])
        self.assertEqual(rep["verdict"], "best")
        ia_st = rep["per_split"]["heldout"]["invincible-agent"]
        self.assertEqual(ia_st["raw_passes_per_run"], [74])
        self.assertEqual(ia_st["clean_passes_per_run"], [73])
        self.assertEqual(ia_st["job_ids"], ["uuid-ia-p1+uuid-ia-p2"])
        self.assertEqual(ia_st["median_job_wall_sec"], 270 * 60.0)
        self.assertTrue(ia_st["ledger_complete"])
        self.assertAlmostEqual(ia_st["ledger_cost_total_usd"], 100 * 0.04, places=4)
        # Attempts that didn't finish (IA's cancelled one, Droid's cut off) stay out of the cost and cost per pass, and
        # are shown on their own line, so that the results and the ledger (101 trials each) reconcile.
        d_st = rep["per_split"]["heldout"]["droid"]
        c_st = rep["per_split"]["heldout"]["claude-code"]
        self.assertEqual(ia_st["cancelled_attempts_per_run"], [1])
        self.assertAlmostEqual(ia_st["ledger_cost_total_usd"] + ia_st["cancelled_cost_total_usd"], 101 * 0.04, places=4)
        self.assertEqual(d_st["cancelled_attempts_per_run"], [1])
        self.assertAlmostEqual(d_st["ledger_cost_total_usd"] + d_st["cancelled_cost_total_usd"], 101 * 0.05, places=4)
        self.assertEqual((c_st["cancelled_attempts_per_run"], c_st["cancelled_cost_total_usd"]), ([0], 0.0))
        self.assertAlmostEqual(ia_st["cost_per_clean_pass_usd"], round(100 * 0.04 / 73, 4), places=4)
        md = run_cli(
            "--ia", f"{ia_p1}+{ia_p2}",
            "--droid", f"{d_p1}+{d_p2}",
            "--claude-code", f"{c_p1}+{c_p2}",
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--expected-runs", "1",
            "--bootstrap", "2000",
        ).stdout
        self.assertIn("- `invincible-agent`: cancelled attempts: $0.0400 (1 attempt)\n", md)
        self.assertIn("- `droid`: cancelled attempts: $0.0500 (1 attempt)\n", md)
        self.assertIn("- `claude-code`: cancelled attempts: $0.0000 (0 attempts)\n", md)
        # Adjustment is traced to exact part 2 UUID
        self.assertEqual(len(rep["adjustments"]), 1)
        self.assertEqual(rep["adjustments"][0]["job_id"], "uuid-ia-p2")
        self.assertEqual(rep["adjustments"][0]["task"], SWEBV_SAMPLE[71])
        # Manifest lists all 6 individual part jobs with part indices
        self.assertEqual(len(rep["jobs"]), 6)
        self.assertEqual({j["job_id"] for j in rep["jobs"]}, {
            "uuid-ia-p1", "uuid-ia-p2", "uuid-d-p1", "uuid-d-p2", "uuid-cc-p1", "uuid-cc-p2"
        })
        self.assertTrue(all(j["parts_total"] == 2 for j in rep["jobs"]))

        # (b) Duplicate completed task across parts -> refuses to conclude (exit 1)
        ia_p2_dup = make_swebv_job(
            self.root,
            job_name="swebv-1-p2dup__invincible-agent__deepseek-deepseek-flash__named31",
            job_id="uuid-ia-p2-dup",
            harness="invincible-agent",
            tasks=SWEBV_SAMPLE[69:],  # task 69 was ALREADY completed in p1!
            passing=ia_win & set(SWEBV_SAMPLE[69:]),
            version=f"0.3.0 (git {NEW_IA_COMMIT[:12]})",
            agent_commit=NEW_IA_COMMIT,
        )
        proc_dup = run_cli(
            "--ia", f"{ia_p1}+{ia_p2_dup}",
            "--droid", f"{d_p1}+{d_p2}",
            "--claude-code", f"{c_p1}+{c_p2}",
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--expected-runs", "1",
            "--json",
        )
        self.assertEqual(proc_dup.returncode, 1)
        dup_reasons = json.loads(proc_dup.stdout)["refusal_reasons"]
        self.assertTrue(any("duplicate task(s)" in r and SWEBV_SAMPLE[69] in r for r in dup_reasons), dup_reasons)

        # (c) Mismatched agent_source_commit between parts -> refuses to conclude (exit 1)
        ia_p2_wrong_sha = make_swebv_job(
            self.root,
            job_name="swebv-1-p2badsha__invincible-agent__deepseek-deepseek-flash__named30",
            job_id="uuid-ia-p2-badsha",
            harness="invincible-agent",
            tasks=SWEBV_SAMPLE[70:],
            passing=ia_win & set(SWEBV_SAMPLE[70:]),
            version=f"0.3.0 (git {NEW_IA_COMMIT[:12]})",
            agent_commit=OLD_IA_COMMIT,
        )
        proc_sha = run_cli(
            "--ia", f"{ia_p1}+{ia_p2_wrong_sha}",
            "--droid", f"{d_p1}+{d_p2}",
            "--claude-code", f"{c_p1}+{c_p2}",
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--expected-runs", "1",
            "--json",
        )
        self.assertEqual(proc_sha.returncode, 1)
        sha_reasons = json.loads(proc_sha.stdout)["refusal_reasons"]
        self.assertTrue(any("disagrees on agent_source_commit" in r for r in sha_reasons), sha_reasons)

        # (d) CancelledError in part 1 NOT completed in part 2 -> refuses to conclude (exit 1)
        ia_p2_miss = make_swebv_job(
            self.root,
            job_name="swebv-1-p2miss__invincible-agent__deepseek-deepseek-flash__named29",
            job_id="uuid-ia-p2-miss",
            harness="invincible-agent",
            tasks=SWEBV_SAMPLE[71:],  # omits task 70 which had CancelledError in p1
            passing=ia_win & set(SWEBV_SAMPLE[71:]),
            version=f"0.3.0 (git {NEW_IA_COMMIT[:12]})",
            agent_commit=NEW_IA_COMMIT,
        )
        proc_miss = run_cli(
            "--ia", f"{ia_p1}+{ia_p2_miss}",
            "--droid", f"{d_p1}+{d_p2}",
            "--claude-code", f"{c_p1}+{c_p2}",
            "--splits", str(self.splits),
            "--state-dir", str(self.state),
            "--tasks-dir", str(self.root / "no-cache"),
            "--expected-runs", "1",
            "--json",
        )
        self.assertEqual(proc_miss.returncode, 1)
        miss_reasons = json.loads(proc_miss.stdout)["refusal_reasons"]
        self.assertTrue(any("unfinished trial" in r for r in miss_reasons), miss_reasons)
        self.assertTrue(any("missing 1 of 100" in r for r in miss_reasons), miss_reasons)


if __name__ == "__main__":
    unittest.main()
