"""bench/filter.sh test: its own container fetches Debian's packages from the fast mirrors.

Every blocked run starts with `filter.sh test`, whose container (python:3.13-slim-bookworm) runs
apt-get before its checks. This host's path to deb.debian.org is slow (compose/debian-mirrors.yaml),
so that container gets the same host entries as every TB2 task container, read from that overlay:
one source. These tests source filter.sh and stub docker (no Docker, no root, no network). They
need bash 4 or later and are skipped without it.
"""

from __future__ import annotations

import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
MIRRORS = BENCH / "compose" / "debian-mirrors.yaml"
DEBIAN_NAMES = {"deb.debian.org", "security.debian.org", "debian.map.fastlydns.net"}
CONF_MOUNT = "/etc/apt/apt.conf.d/99no-srv-records:ro"


def _bash() -> str | None:
    bash = shutil.which("bash")
    if bash is None:
        return None
    major = subprocess.run([bash, "-c", "echo ${BASH_VERSINFO[0]}"], capture_output=True, text=True).stdout
    return bash if major.strip().isdigit() and int(major) >= 4 else None


BASH = _bash()
MINIMAL = ('services:\n  main:\n    extra_hosts:\n      - "deb.debian.org:192.0.2.7"\n    volumes:\n'
           '      - ${INVBENCH_RIG_DIR:?run through bench/run.sh}/compose/x.conf:/etc/apt/apt.conf.d/50x:ro\n')


def overlay_hosts(path: Path) -> list[str]:
    return re.findall(r'"([a-z0-9.-]+:[0-9.]+)"', path.read_text(encoding="utf-8"))


@unittest.skipIf(BASH is None, "needs bash 4+")
class FilterTestMirrorsTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def run_test_filter(self, benchmark: str, rig: Path = BENCH) -> tuple[subprocess.CompletedProcess[str], list[str], list[str]]:
        """Run test_filter with docker stubbed: the filter is up, and `docker run` records its arguments."""
        args = self.tmp / "docker-run-args"
        script = (
            'source "$1"\n'
            'docker() { if [[ $1 == run ]]; then shift; printf "%s\\n" "$@" > "$ARGS"; echo "PASS 200 https://github.com"; fi; return 0; }\n'
            "test_filter\n"
        )
        r = subprocess.run(
            [BASH, "-c", script, "bash", str(rig / "filter.sh")], capture_output=True, text=True, timeout=60,
            env={"PATH": "/usr/bin:/bin", "BENCH_ROOT": str(self.tmp), "INVBENCH_BENCHMARK": benchmark, "ARGS": str(args)},
        )
        argv = args.read_text(encoding="utf-8").splitlines() if args.exists() else []
        return (r, [argv[i + 1] for i, a in enumerate(argv[:-1]) if a == "--add-host"],
                [argv[i + 1] for i, a in enumerate(argv[:-1]) if a == "-v"])

    def test_the_overlay_lists_the_two_mirrors_for_both_names(self):
        self.assertEqual(overlay_hosts(MIRRORS), ["deb.debian.org:130.89.149.21", "deb.debian.org:141.76.2.4",
                                                  "security.debian.org:130.89.149.21", "security.debian.org:141.76.2.4",
                                                  "debian.map.fastlydns.net:130.89.149.21",
                                                  "debian.map.fastlydns.net:141.76.2.4"])

    def test_the_tb2_test_container_gets_the_mirrors(self):
        r, hosts, mounts = self.run_test_filter("terminal-bench-2.0")
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        self.assertEqual([h for h in hosts if h.split(":")[0] in DEBIAN_NAMES], overlay_hosts(MIRRORS))
        self.assertIn("github.com:172.31.240.2", hosts)   # the filter's own hosts still go to the filter
        # and apt there skips SRV records, as in the task containers: Debian's point at Fastly, past /etc/hosts
        self.assertIn(f"{BENCH}/compose/apt-no-srv.conf:{CONF_MOUNT}", mounts)

    def test_the_swe_bench_test_container_gets_them_too(self):
        # The same image and apt step: the rig's own check container, not a task container.
        r, hosts, mounts = self.run_test_filter("swe-bench-verified")
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        self.assertEqual([h for h in hosts if h.split(":")[0] in DEBIAN_NAMES], overlay_hosts(MIRRORS))
        self.assertIn("github.com:172.31.241.2", hosts)
        self.assertIn(f"{BENCH}/compose/apt-no-srv.conf:{CONF_MOUNT}", mounts)

    def rig_copy(self, mirrors: str | None, conf: bool = True) -> Path:
        rig = self.tmp / "bench"
        (rig / "compose").mkdir(parents=True)
        shutil.copy2(BENCH / "filter.sh", rig / "filter.sh")
        for f in ("benchmark-block.yaml", "swe-bench-block.yaml"):
            shutil.copy2(BENCH / "compose" / f, rig / "compose" / f)
        if mirrors is not None:
            (rig / "compose" / "debian-mirrors.yaml").write_text(mirrors, encoding="utf-8")
        if conf:
            (rig / "compose" / "x.conf").write_text('Acquire::EnableSrvRecords "false";\n', encoding="utf-8")
        return rig

    def test_the_entries_come_from_the_overlay(self):
        rig = self.rig_copy(MINIMAL)
        r, hosts, mounts = self.run_test_filter("terminal-bench-2.0", rig)
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        self.assertEqual([h for h in hosts if h.split(":")[0] in DEBIAN_NAMES], ["deb.debian.org:192.0.2.7"])
        self.assertIn(f"{rig}/compose/x.conf:/etc/apt/apt.conf.d/50x:ro", mounts)

    def test_a_missing_conf_stops_the_test(self):
        # Docker would make a directory where a bind mount's file is missing: stop instead.
        r, hosts, mounts = self.run_test_filter("terminal-bench-2.0", self.rig_copy(MINIMAL, conf=False))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("x.conf", r.stderr)
        self.assertEqual(hosts, [])   # no container started

    def test_no_overlay_no_test(self):
        r, hosts, mounts = self.run_test_filter("terminal-bench-2.0", self.rig_copy(None))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("debian-mirrors.yaml", r.stderr)
        self.assertEqual(hosts, [])   # no container started


if __name__ == "__main__":
    unittest.main()
