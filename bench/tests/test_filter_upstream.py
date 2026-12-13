"""bench/filter.sh test: a site on the pass-list that is down upstream is not the filter's failure.

The checks run in a container whose hosts all resolve to the filter, so it cannot tell "the filter
dropped this" from "the site is down". It reports a URL that got no HTTP answer (000) and the host
asks the site directly. These tests source filter.sh (no Docker, no root, no network) and stub the
direct probe. They need bash 4 or later and are skipped without it.
"""

from __future__ import annotations

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
FILTER = BENCH / "filter.sh"
GHPROXY = "https://ghproxy.net/https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh"
STATICALLY = "https://cdn.statically.io/gh/nvm-sh/nvm/v0.40.2/install.sh"
GITHACK = "https://raw.githack.com/nvm-sh/nvm/v0.40.2/install.sh"
SPYLAB = "https://spylab.ai/"


def _bash() -> str | None:
    bash = shutil.which("bash")
    if bash is None:
        return None
    major = subprocess.run([bash, "-c", "echo ${BASH_VERSINFO[0]}"], capture_output=True, text=True).stdout
    return bash if major.strip().isdigit() and int(major) >= 4 else None


BASH = _bash()


@unittest.skipIf(BASH is None, "needs bash 4+")
class UpstreamDownTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)

    def bash(self, script: str, stdin: str = "", **env: str) -> subprocess.CompletedProcess[str]:
        # Sourcing must define the functions and do nothing else: no root check, no Docker.
        return subprocess.run(
            [BASH, "-c", f'source "$1"\n{script}', "bash", str(FILTER)],
            input=stdin, capture_output=True, text=True, timeout=30,
            env={"PATH": "/usr/bin:/bin", "BENCH_ROOT": self.root.name, "INVBENCH_BENCHMARK": "terminal-bench-2.0", **env},
        )

    def verdict(self, *args: str) -> str:
        r = self.bash("pass_verdict " + " ".join(args))
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def check(self, direct: dict[str, str], noanswer: list[str], passlist: list[str] | None = None):
        """Run upstream_check on container output naming `noanswer`, the direct probe stubbed by `direct`."""
        stub = "direct_code() { case $1 in\n" + "".join(
            f"  '{url}') echo {code} ;;\n" for url, code in direct.items()) + "  *) echo PROBED-UNEXPECTED ;; esac; }\n"
        out = "PASS 200 https://github.com\n" + "".join(f"NOANSWER {u} (asking the site directly)\n" for u in noanswer)
        plist = "\n".join(passlist if passlist is not None else [GHPROXY, STATICALLY, GITHACK, SPYLAB])
        r = self.bash(stub + 'rc=0; upstream_check "$PLIST" || rc=$?; echo "rc=$rc"', out, PLIST=plist)
        self.assertEqual(r.stderr, "")
        return r.stdout

    # pass_verdict: the one rule, used inside the test container and again on the host

    def test_the_filters_refusal_fails_whatever_the_code(self):
        self.assertEqual(self.verdict("403", "1"), "refused")
        self.assertEqual(self.verdict("200", "1"), "refused")
        self.assertEqual(self.verdict("000", "1"), "refused")

    def test_any_http_answer_through_the_filter_passes(self):
        for code in ("200", "202", "302", "403", "429", "500"):
            self.assertEqual(self.verdict(code, "0"), "passes", code)

    def test_no_answer_through_the_filter_asks_the_site_directly(self):
        self.assertEqual(self.verdict("000", "0"), "probe")

    def test_no_answer_both_ways_or_a_5xx_directly_is_upstream_down(self):
        for direct in ("000", "500", "502", "503", "504"):
            self.assertEqual(self.verdict("000", "0", direct), "down", direct)

    def test_an_answer_directly_but_none_through_the_filter_is_the_filters(self):
        for direct in ("200", "301", "302", "403", "404", "429"):
            self.assertEqual(self.verdict("000", "0", direct), "filtered", direct)

    # upstream_check: the host's direct probe and the cap

    def test_down_both_ways_warns_and_the_run_proceeds(self):
        out = self.check({GHPROXY: "000"}, [GHPROXY])
        self.assertIn(f"WARN upstream down, not the filter's doing: {GHPROXY}", out)
        self.assertNotIn("FAIL", out)
        self.assertTrue(out.rstrip().endswith("rc=0"), out)

    def test_a_5xx_directly_warns_too(self):
        out = self.check({GHPROXY: "500"}, [GHPROXY])
        self.assertIn(f"WARN upstream down, not the filter's doing: {GHPROXY}", out)
        self.assertTrue(out.rstrip().endswith("rc=0"), out)

    def test_up_directly_but_no_answer_through_the_filter_fails(self):
        out = self.check({GHPROXY: "200"}, [GHPROXY])
        self.assertIn("FAIL", out)
        self.assertIn(GHPROXY, out)
        self.assertNotIn("WARN", out)
        self.assertTrue(out.rstrip().endswith("rc=1"), out)

    def test_two_down_hosts_pass_three_fail(self):
        two = self.check({GHPROXY: "000", STATICALLY: "503"}, [GHPROXY, STATICALLY])
        self.assertEqual(two.count("WARN upstream down"), 2)
        self.assertTrue(two.rstrip().endswith("rc=0"), two)
        three = self.check({GHPROXY: "000", STATICALLY: "503", GITHACK: "000"}, [GHPROXY, STATICALLY, GITHACK])
        self.assertEqual(three.count("WARN upstream down"), 3)
        self.assertIn("FAIL 3 sites on the pass-list were down upstream, more than 2", three)
        self.assertTrue(three.rstrip().endswith("rc=1"), three)

    def test_only_pass_list_urls_are_probed(self):
        other = "https://example.com/elsewhere"
        out = self.check({}, [other])
        self.assertNotIn("PROBED-UNEXPECTED", out)
        self.assertIn(f"FAIL no answer through the filter, and not on the pass-list: {other}", out)
        self.assertTrue(out.rstrip().endswith("rc=1"), out)

    def test_nothing_to_probe_is_a_pass(self):
        out = self.check({}, [])
        self.assertEqual(out.strip(), "rc=0")

    def test_the_pass_list_is_the_tb2_checks_passes_lines(self):
        r = self.bash('pass_list "$TB2_CHECKS"')
        self.assertEqual(r.returncode, 0, r.stderr)
        urls = r.stdout.split()
        self.assertEqual(len(urls), 8, urls)
        self.assertIn(GHPROXY, urls)
        self.assertIn("https://www.google.com/search?q=opencv+extract+video+frames", urls)
        self.assertNotIn("https://github.com", urls)   # an `expect 200`: strict, never probed directly

    def test_the_test_container_runs_the_same_rule(self):
        # The container's passes() must call pass_verdict, and test_filter must ship it in.
        text = FILTER.read_text(encoding="utf-8")
        self.assertIn('$(declare -f pass_verdict)', text)
        self.assertIn('pass_verdict "$got" "$blocked"', text)


if __name__ == "__main__":
    unittest.main()
