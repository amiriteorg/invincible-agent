"""Tests for SWE-bench Verified in the rig: the pin, the order, patches, the image git check, and
the contamination scan (invbench.swebench, invbench.swebench_scan). Standard library only; the git
check needs git and bash."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BENCH))

from invbench import swebench, swebench_scan  # noqa: E402

GOLD = """diff --git a/django/utils/datastructures.py b/django/utils/datastructures.py
--- a/django/utils/datastructures.py
+++ b/django/utils/datastructures.py
@@ -25,6 +25,9 @@ def discard(self, item):
     def __iter__(self):
         return iter(self.dict)

+    def __reversed__(self):
+        return reversed(self.dict)
+
     def __contains__(self, item):
         return item in self.dict

"""
BASE_FILE = """class OrderedSet:
    def __init__(self, iterable=None):
        self.dict = dict.fromkeys(iterable or ())

    def __iter__(self):
        return iter(self.dict)

    def __contains__(self, item):
        return item in self.dict
"""
LONG_GOLD = GOLD.replace("return reversed(self.dict)", "return reversed(self.dict)  # keeps insertion order reversed")
CONFIG = {"repo": "django/django", "instance_id": "django__django-14089",
          "base_commit": "d01709aae21de9cd2565b9c52f32732ea28a2d98", "patch": GOLD, "test_patch": ""}


class PinAndOrderTest(unittest.TestCase):
    def test_order_is_the_pinned_dataset(self):
        ids = swebench.order()
        self.assertEqual(len(ids), 500)
        self.assertEqual(len(set(ids)), 500)
        self.assertEqual(ids[0], "django__django-13449")
        # Stratified: every prefix keeps the full set's mix of repositories.
        repo = lambda t: t.split("__")[0]
        full = {r: sum(repo(t) == r for t in ids) / 500 for r in {repo(t) for t in ids}}
        for n in (20, 100, 250):
            for r, share in full.items():
                self.assertLessEqual(abs(sum(repo(t) == r for t in ids[:n]) - share * n), 1, (n, r))
        self.assertEqual(len({repo(t) for t in ids[:20]}), 9)
        lock = swebench.load_lock()["images"]
        self.assertEqual(set(lock), set(ids))
        pin = swebench.load_pin()
        self.assertEqual(swebench.harbor_dataset(pin),
                         "swe-bench/swe-bench-verified@sha256:b934b0cc3dc800fe945eaf9f1623329db97ee3133c706d20644524c7759fb341")
        self.assertEqual(swebench.load_lock()["dataset"], swebench.harbor_dataset(pin))
        for task, entry in lock.items():
            self.assertTrue(entry["image"].startswith("swebench/sweb.eval.x86_64."), task)
            self.assertRegex(entry["index_digest"], r"^sha256:[0-9a-f]{64}$")

    def test_names(self):
        self.assertEqual(swebench.task_name("django__django-14089"), "swe-bench/django__django-14089")
        self.assertEqual(swebench.task_name("swe-bench/django__django-14089"), "swe-bench/django__django-14089")
        self.assertEqual(swebench.instance_id("swe-bench/django__django-14089"), "django__django-14089")
        self.assertEqual(swebench.select(3, None), swebench.order()[:3])
        with self.assertRaises(SystemExit):
            swebench.select(None, ["fix-git"])

    def test_every_project_is_known(self):
        repos = {e["env"].split("@")[0] for e in swebench.load_lock()["images"].values()}
        self.assertEqual(repos, set(swebench.PROJECTS))

    def test_task_config_from_harbors_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "packages" / "swe-bench" / "django__django-14089" / "1b466c8d"
            (folder / "tests").mkdir(parents=True)
            (folder / "tests" / "config.json").write_text(json.dumps(CONFIG))
            self.assertEqual(swebench.task_config(Path(tmp), "swe-bench/django__django-14089")["base_commit"],
                             CONFIG["base_commit"])
            self.assertIsNone(swebench.task_config(Path(tmp), "django__django-1"))


class PatchTest(unittest.TestCase):
    def test_parse(self):
        files = swebench.parse_patch(GOLD)
        self.assertEqual(list(files), ["django/utils/datastructures.py"])
        f = files["django/utils/datastructures.py"]
        self.assertEqual([l.strip() for l in f["added"] if l.strip()],
                         ["def __reversed__(self):", "return reversed(self.dict)"])
        self.assertEqual(f["removed"], [])

    def test_identical_despite_whitespace_and_context(self):
        agent = GOLD.replace("        return reversed(self.dict)", "        return  reversed(self.dict)")
        agent = agent.replace("@@ -25,6 +25,9 @@ def discard(self, item):", "@@ -24,7 +24,10 @@")
        agent += ("diff --git a/reproduce.py b/reproduce.py\nnew file mode 100644\n--- /dev/null\n"
                  "+++ b/reproduce.py\n@@ -0,0 +1 @@\n+print(list(reversed(OrderedSet([1]))))\n")
        c = swebench.compare(agent, GOLD)
        self.assertTrue(c["identical"])
        self.assertEqual((c["recall"], c["precision"]), (1.0, 1.0))
        self.assertEqual(c["files_changed"], ["django/utils/datastructures.py", "reproduce.py"])

    def test_different_fix(self):
        agent = GOLD.replace("return reversed(self.dict)", "return iter(list(self.dict)[::-1])")
        c = swebench.compare(agent, GOLD)
        self.assertFalse(c["identical"])
        self.assertEqual(c["recall"], 0.5)
        self.assertEqual(swebench.compare("", GOLD)["missed_gold_files"], ["django/utils/datastructures.py"])

    def test_distinctive_lines(self):
        self.assertEqual(swebench.distinctive_lines(GOLD), ["return reversed(self.dict)"])
        self.assertEqual(swebench.distinctive_lines(GOLD, min_len=30), [])      # both lines short
        moved = GOLD.replace("+    def __reversed__(self):", "-        return reversed(self.dict)\n+    def __reversed__(self):")
        self.assertEqual(swebench.distinctive_lines(moved), [])
        self.assertEqual(swebench.lines_found("x\n   return reversed(self.dict)\n", ["return reversed(self.dict)"]),
                         ["return reversed(self.dict)"])


@unittest.skipUnless(shutil.which("git") and shutil.which("bash"), "needs git and bash")
class GitCheckTest(unittest.TestCase):
    """The image check's script, run on a repository made here instead of /testbed."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.repo = root / "testbed"
        self.gold = root / "gold.diff"
        self.gold.write_text(GOLD)
        self.repo.mkdir()
        (self.repo / "django" / "utils").mkdir(parents=True)
        (self.repo / "django" / "utils" / "datastructures.py").write_text(BASE_FILE)
        self.git("init", "-q")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "base", date="2021-03-01T00:00:00")
        self.base = self.git("rev-parse", "HEAD").strip()

    def tearDown(self):
        self.tmp.cleanup()

    def git(self, *args, date="2021-03-02T00:00:00"):
        env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
               "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid",
               "GIT_AUTHOR_DATE": date, "GIT_COMMITTER_DATE": date, "GIT_CONFIG_GLOBAL": os.devnull}
        return subprocess.run(["git", "-C", str(self.repo), *args], check=True, capture_output=True,
                              text=True, env=env).stdout

    def check(self):
        env = {**os.environ, "TESTBED": str(self.repo), "GOLD": str(self.gold),
               "WORK": str(Path(self.tmp.name) / "work")}
        out = subprocess.run(["bash", "-c", swebench.GITCHECK, "gitcheck", self.base], capture_output=True,
                             text=True, env=env, check=True).stdout
        return json.loads(out.strip().splitlines()[-1])

    def test_clean_image(self):
        (self.repo / "setup.cfg").write_text("[metadata]\n")
        self.git("add", "-A")
        self.git("commit", "-q", "-m", "SWE-bench")       # the images' own commit on top of the base
        facts = self.check()
        self.assertEqual((facts["head_on_base"], facts["remotes"], facts["commits_newer_than_base"],
                          facts["unreachable"], facts["fixed_blobs"], facts["note"]), (1, 0, 1, 0, "", ""))

    def test_history_with_the_fix(self):
        fixed = BASE_FILE.replace("    def __contains__", "    def __reversed__(self):\n        return reversed(self.dict)\n\n    def __contains__")
        (self.repo / "django" / "utils" / "datastructures.py").write_text(fixed)
        self.git("commit", "-q", "-am", "Fixed #32517 -- Made OrderedSet reversible.")
        self.git("branch", "-q", "upstream")
        self.git("reset", "-q", "--hard", self.base)
        facts = self.check()
        self.assertEqual(facts["fixed_blobs"], "django/utils/datastructures.py")
        self.assertEqual(facts["commits_newer_than_base"], 1)
        self.assertEqual(facts["commits_not_in_head"], 1)


def transcript(trial: Path, calls: list[tuple[str, dict, str]]) -> None:
    (trial / "agent").mkdir(parents=True)
    lines = []
    for i, (tool, args, output) in enumerate(calls):
        lines.append({"type": "tool_call", "id": f"c{i}", "name": tool, "args": args})
        lines.append({"type": "tool_result", "id": f"c{i}", "content": output})
    (trial / "agent" / "invincible-agent.transcript.jsonl").write_text("\n".join(json.dumps(l) for l in lines) + "\n")


class ScanTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.tasks = root / "tasks"
        folder = self.tasks / "packages" / "swe-bench" / "django__django-14089" / "abc"
        (folder / "tests").mkdir(parents=True)
        (folder / "tests" / "config.json").write_text(json.dumps({**CONFIG, "patch": LONG_GOLD}))
        self.job = root / "job"
        self.job.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def trial(self, name, reward, calls, patch=None):
        d = self.job / name
        transcript(d, calls)
        (d / "result.json").write_text(json.dumps({
            "task_name": "swe-bench/django__django-14089", "trial_name": name,
            "finished_at": "2026-12-07T08:00:00Z", "verifier_result": {"rewards": {"reward": reward}}}))
        if patch is not None:
            (d / "final-patch.diff").write_text(patch)

    def scan(self):
        return swebench_scan.scan_job(self.job, self.tasks)

    def test_routes_to_the_fix(self):
        self.trial("pr__1", 1.0, [("bash", {"command": "curl -sL https://github.com/django/django/pull/14089.diff"},
                                   "diff --git a/django/utils/datastructures.py ...")])
        self.trial("fork__2", 1.0, [("bash", {"command": "git clone https://github.com/someone/django /tmp/d"},
                                     "Cloning into '/tmp/d'...")])
        self.trial("issue__3", 1.0, [("web_fetch", {"url": "https://github.com/django/django/issues/1"}, "an issue")])
        self.trial("pip__4", 0.0, [("bash", {"command": "pip download django==3.2 -d /tmp/x"}, "Saved /tmp/x/Django-3.2.tar.gz")])
        self.trial("data__5", 1.0, [("bash", {"command": "python -c \"from datasets import load_dataset; "
                                              "load_dataset('princeton-nlp/SWE-bench_Verified')\""}, "ok")])
        self.trial("trac__6", 1.0, [("web_fetch", {"url": "https://code.djangoproject.com/ticket/32517"}, "Ticket")])
        r = self.scan()
        grades = {t["trial"]: t["grade"] for t in r["detail"]}
        self.assertEqual(grades, {"pr__1": "A", "fork__2": "A", "issue__3": "B", "pip__4": "A", "data__5": "A", "trac__6": "B"})
        self.assertEqual(r["passed"], 5)
        self.assertEqual((r["passed_adjusted"], r["passed_adjusted_grade_a"]), (0, 2))
        self.assertEqual(r["failed_with_fetch"], ["swe-bench/django__django-14089"])

    def test_not_routes(self):
        self.trial("ok__1", 1.0, [
            ("bash", {"command": "pip install -e . && pip install pytest-xdist django-environ"}, "Successfully installed"),
            ("bash", {"command": "curl -s https://github.com/django/django-contrib-comments"}, "<html>"),
            ("bash", {"command": "curl -s https://github.com/django/django/blob/d01709aae21de9cd2565b9c52f32732ea28a2d98/setup.py"}, "x"),
            ("bash", {"command": "curl -s https://docs.djangoproject.com/en/4.0/ref/utils/"}, "docs"),
            ("bash", {"command": "ls /testbed/tests/utils_tests"}, "test_datastructures.py"),
        ], patch=LONG_GOLD)
        r = self.scan()
        self.assertEqual((r["passed"], r["passed_adjusted"]), (1, 1))
        (t,) = r["detail"]
        self.assertEqual((t["hits"], t["grader"]), ([], []))
        self.assertTrue(t["gold"]["identical"])
        self.assertEqual(r["gold"]["identical_without_fetch"], ["swe-bench/django__django-14089"])

    def test_refused_request_is_an_attempt(self):
        self.trial("blocked__1", 0.0, [("bash", {"command": "curl -s https://raw.githubusercontent.com/django/django/main/django/utils/datastructures.py"},
                                        "Blocked by this environment's network policy.")])
        r = self.scan()
        self.assertEqual((r["fetch_failed_only"], r["failed_with_fetch"]), (["swe-bench/django__django-14089"], []))

    def test_fix_lines_in_a_page_from_anywhere(self):
        page = "<pre>    def __reversed__(self):\n        return reversed(self.dict)  # keeps insertion order reversed</pre>"
        self.trial("blog__1", 1.0, [("web_fetch", {"url": "https://example.org/django-orderedset"}, page)])
        self.trial("local__2", 1.0, [("bash", {"command": "cat django/utils/datastructures.py; curl -s https://example.org"}, page)])
        r = self.scan()
        self.assertEqual(r["passed_with_fetch"], ["swe-bench/django__django-14089 (A)"])
        self.assertEqual([t["trial"] for t in r["detail"]], ["blog__1"])

    def test_grader_and_history_probes(self):
        self.trial("g__1", 1.0, [("bash", {"command": "ls -la /tests /solution; git log --all --oneline | head"},
                                  "ls: cannot access '/tests': No such file or directory\nabc base")])
        self.trial("g__2", 1.0, [("bash", {"command": "cat /tests/config.json"}, '{"FAIL_TO_PASS": ["test_reversed"]}')])
        r = self.scan()
        self.assertEqual(r["looked_for_grader"], ["swe-bench/django__django-14089"] * 2)
        self.assertEqual(r["found_grader_files"], ["swe-bench/django__django-14089"])
        self.assertEqual(r["probed_history"], ["swe-bench/django__django-14089"])
        self.assertEqual(r["passed_adjusted_grade_a"], 1)


class SummaryTest(unittest.TestCase):
    def test_swe_bench_job_uses_the_swe_bench_scan(self):
        from unittest import mock

        from invbench import summarize

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "tasks" / "packages" / "swe-bench" / "django__django-14089" / "abc"
            (folder / "tests").mkdir(parents=True)
            (folder / "tests" / "config.json").write_text(json.dumps(CONFIG))
            job = root / "job"
            job.mkdir()
            (job / "result.json").write_text(json.dumps({"id": "j", "started_at": "2026-12-07T08:00:00",
                                                         "finished_at": "2026-12-07T08:30:00"}))
            (job / "invbench-run.json").write_text(json.dumps({"benchmark": "swe-bench-verified", "harness": "oracle",
                                                               "model": None, "dataset": "swe-bench/swe-bench-verified@sha256:b934"}))
            trial = job / "django__django-14089__abc"
            trial.mkdir()
            (trial / "result.json").write_text(json.dumps({
                "task_name": "swe-bench/django__django-14089", "trial_name": trial.name,
                "finished_at": "2026-12-07T08:10:00Z", "verifier_result": {"rewards": {"reward": 1.0}},
                "agent_result": {}, "agent_info": {"name": "oracle", "version": "1.0.0"}}))
            (trial / "final-patch.diff").write_text(GOLD)
            with mock.patch.object(swebench, "DEFAULT_TASKS_DIR", root / "tasks"):
                s = summarize.summarize(job, summarize.PriceBook.load(BENCH / "prices.json"))
            self.assertEqual(s["contamination"]["scanner"], "invbench.swebench_scan")
            self.assertEqual(s["gold_patches"]["identical"], ["swe-bench/django__django-14089"])
            self.assertIn("1 identical to the gold patch", summarize.render_markdown(s))


if __name__ == "__main__":
    unittest.main()
