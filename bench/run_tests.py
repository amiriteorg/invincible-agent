"""Run the bench's tests as `python -m unittest discover -s bench/tests` does, and say what was skipped and why.

    python -I bench/run_tests.py [start_dir]

The summary, in Markdown, goes to $GITHUB_STEP_SUMMARY when that is set (a CI job's summary page), else to stdout after
the run: the counts, every skipped test with its reason, and every failure. Many tests skip when Harbor isn't importable.
With BENCH_REQUIRE_HARBOR=1 (CI, which installs Harbor from requirements.lock) such a skip fails the run, since there
it means the install is broken, not that the host lacks Harbor. Exit 0 only when nothing failed.
"""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from typing import IO

HARBOR = "Harbor not importable"


def summary(result: unittest.TestResult, require_harbor: bool) -> str:
    failed = [*result.failures, *result.errors]
    lines = [f"## bench/tests: {result.testsRun} run, {len(failed)} failed, {len(result.skipped)} skipped", ""]
    harbor = [test for test, why in result.skipped if why.startswith(HARBOR)]
    if require_harbor and harbor:
        lines += [f"**Harbor is required here (BENCH_REQUIRE_HARBOR=1), and {len(harbor)} tests skipped without it: the install is broken.**", ""]
    if failed:
        lines += ["### Failed", ""] + [f"- `{test.id()}`" for test, _ in failed] + [""]
    if result.skipped:
        by_reason: dict[str, list[str]] = {}
        for test, why in result.skipped:
            by_reason.setdefault(why, []).append(test.id())
        lines += ["### Skipped, by reason", "", "| Reason | Tests |", "|---|---|"]
        for why, tests in sorted(by_reason.items(), key=lambda kv: (-len(kv[1]), kv[0])):
            names = "<br>".join(f"`{t}`" for t in sorted(tests))
            lines.append(f"| {why.replace('|', '/')} ({len(tests)}) | {names} |")
        lines.append("")
    return "\n".join(lines)


def main(argv: list[str], stream: IO[str] | None = None) -> int:
    start = argv[0] if argv else str(Path(__file__).resolve().parent / "tests")
    suite = unittest.defaultTestLoader.discover(start_dir=start)
    result = unittest.TextTestRunner(stream=stream or sys.stderr, verbosity=2).run(suite)
    require_harbor = os.environ.get("BENCH_REQUIRE_HARBOR") == "1"
    text = summary(result, require_harbor)
    out = os.environ.get("GITHUB_STEP_SUMMARY")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            f.write(text + "\n")
    else:
        print(text)
    harbor_skipped = any(why.startswith(HARBOR) for _, why in result.skipped)
    return 0 if result.wasSuccessful() and not (require_harbor and harbor_skipped) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
