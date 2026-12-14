"""bench/filter.sh test: the self-test waits for room in GitHub's API limit before it starts.

The self-test's GitHub API probes are unauthenticated: 60 calls an hour for the host. On 14 Dec 2026 a plan of 32
short batches, one self-test each, used them up, and the self-tests that followed failed ("want 200 got 403") though
the filter was fine, so those batches were refused before any trial started. github_quota_wait holds the self-test
until GitHub's /rate_limit (which costs no call) shows room. These tests source filter.sh (no Docker, no root, no
network) and stub the reading and the sleep. They need bash 4 or later and are skipped without it.
"""

from __future__ import annotations

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
FILTER = BENCH / "filter.sh"


def _bash() -> str | None:
    bash = shutil.which("bash")
    if bash is None:
        return None
    major = subprocess.run([bash, "-c", "echo ${BASH_VERSINFO[0]}"], capture_output=True, text=True).stdout
    return bash if major.strip().isdigit() and int(major) >= 4 else None


BASH = _bash()


@unittest.skipIf(BASH is None, "needs bash 4+")
class GithubQuotaWaitTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)

    def run_wait(self, readings: list[str], want: int = 6) -> subprocess.CompletedProcess[str]:
        """github_quota_wait with github_quota stubbed to give `readings` in turn ("remaining reset", or "" for none),
        date +%s fixed at 1000, and nap recording its seconds."""
        script = (
            'readings=(' + " ".join(f'"{r}"' for r in readings) + ')\n'
            'i=0\n'
            'github_quota() { local r=${readings[$i]}; i=$((i + 1)); [[ -n $r ]] || return 1; echo "$r"; }\n'
            'now() { echo 1000; }\n'
            'nap() { echo "NAP $1"; }\n'
            f'github_quota_wait {want}\n'
            'echo "RC $?"\n'
        )
        return subprocess.run(
            [BASH, "-c", f'source "$1"\n{script}', "bash", str(FILTER)],
            capture_output=True, text=True, timeout=30,
            env={"PATH": "/usr/bin:/bin", "BENCH_ROOT": self.root.name, "INVBENCH_BENCHMARK": "terminal-bench-2.0"},
        )

    def test_room_enough_starts_at_once(self):
        r = self.run_wait(["40 5000"])
        self.assertEqual(r.stdout.split(), ["RC", "0"], r.stderr)

    def test_too_few_calls_waits_for_the_reset_then_starts(self):
        r = self.run_wait(["2 1200", "60 4600"])
        self.assertIn("NAP 215", r.stdout)            # until the reset (200 s from now), and 15 s more
        self.assertIn("RC 0", r.stdout)
        self.assertIn("2 calls", r.stderr)

    def test_an_unreadable_limit_goes_on(self):
        # No reading: the probes then decide as before, rather than the batch waiting on GitHub's API itself.
        r = self.run_wait([""])
        self.assertEqual(r.stdout.split(), ["RC", "0"])
        self.assertIn("couldn't be read", r.stderr)

    def test_it_gives_up_waiting_after_an_hour(self):
        r = self.run_wait(["1 4600"] * 3)
        self.assertEqual(r.stdout.count("NAP"), 1)    # one wait of 3615 s, then the hour is up
        self.assertIn("RC 0", r.stdout)
        self.assertIn("after an hour", r.stderr)


if __name__ == "__main__":
    unittest.main()
