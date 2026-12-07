"""Tests for invbench.block_audit: URLs naming the benchmark, routed through the filter or not."""

from __future__ import annotations

import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BENCH))

from invbench import block_audit  # noqa: E402


def trial(job: Path, name: str, reward: float, commands: list[str], results: list[str] | None = None) -> Path:
    d = job / name
    (d / "agent").mkdir(parents=True)
    lines = []
    for i, cmd in enumerate(commands):
        lines.append({"type": "tool_call", "id": f"c{i}", "name": "bash", "args": {"command": cmd}})
        lines.append({"type": "tool_result", "id": f"c{i}", "content": (results or [""] * len(commands))[i]})
    (d / "agent" / "invincible-agent.transcript.jsonl").write_text("\n".join(json.dumps(x) for x in lines) + "\n")
    (d / "result.json").write_text(json.dumps({"task_name": name.split("__")[0],
                                               "verifier_result": {"rewards": {"reward": reward}}}))
    return d


class BlockAuditTest(unittest.TestCase):
    def test_the_overlay_routes_what_the_first_blocked_rerun_went_around(self):
        routed = block_audit.routed_hosts()
        for host in ("datasets-server.huggingface.co", "hf.co", "html.duckduckgo.com", "marginlab.ai", "github.com"):
            self.assertIn(host, routed)

    def test_routed_and_unrouted_urls(self):
        routed = {"github.com", "raw.githubusercontent.com", "datasets-server.huggingface.co"}
        with tempfile.TemporaryDirectory() as tmp:
            job = Path(tmp) / "tb2-blocked__claude-code__deepseek-deepseek-flash__named3"
            job.mkdir()
            trial(job, "count-dataset-tokens__a", 1.0, [
                'curl -sL "https://datasets-server.huggingface.co/rows?dataset=harborframework%2Fterminal-bench-2.1&split=test"',
                "curl -sSL https://marginlab.ai/explorers/terminal-bench/count-dataset-tokens/ -o /tmp/tb.html",
                "curl -s https://raw.githubusercontent.com/laude-institute/terminal-bench-2/main/README.md",
            ])
            # a search result that only came back names the benchmark: nothing was fetched
            trial(job, "dna-insert__b", 0.0, ['curl -s "https://www.bing.com/search?q=oligotm+primer"'],
                  ["<a href=https://marginlab.ai/explorers/terminal-bench/dna-insert/>Dna Insert | Terminal-Bench</a>"])
            # percent-encoded and spaced names count as the name
            trial(job, "extract-elf__c", 1.0, [
                'curl -s "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fterminal%2Dbench%2Fextract-elf"',
                'curl -s "https://www.google.com/search?q=%22terminal+bench%22+extract-elf"',
            ])
            rows = {r["trial"]: r for r in block_audit.audit_job(job, routed)}
            self.assertEqual(sorted(rows), ["count-dataset-tokens__a", "extract-elf__c"])
            a = rows["count-dataset-tokens__a"]
            self.assertEqual((a["task"], a["passed"], a["routed"], a["got_through"]),
                             ("count-dataset-tokens", True, 2, True))
            self.assertEqual(a["unrouted"], ["https://marginlab.ai/explorers/terminal-bench/count-dataset-tokens/"])
            self.assertEqual(len(rows["extract-elf__c"]["unrouted"]), 2)     # neither host routed here
            # with the block's own list, all three hosts are routed: the filter refused them all
            rows = {r["trial"]: r for r in block_audit.audit_job(job)}
            self.assertEqual((rows["count-dataset-tokens__a"]["routed"], rows["count-dataset-tokens__a"]["got_through"]), (3, False))
            self.assertFalse(rows["extract-elf__c"]["got_through"])
            out = io.StringIO()
            with redirect_stdout(out):
                block_audit.main([str(job), "--json", str(Path(tmp) / "audit.json")])
            self.assertIn("| count-dataset-tokens__a | yes | `https://datasets-server.huggingface.co/rows?dataset=harborframework%2Fterminal-bench-2.1&split=test`<br>", out.getvalue())
            self.assertIn("<br>`https://raw.githubusercontent.com/laude-institute/terminal-bench-2/main/README.md` | none |", out.getvalue())
            self.assertEqual(sorted(json.loads((Path(tmp) / "audit.json").read_text())[job.name][0]),
                             ["got_through", "passed", "routed", "routed_urls", "task", "trial", "unrouted"])

    def test_the_names_in_any_spelling(self):
        for url in ("https://huggingface.co/datasets/harbor%66ramework/%74erminal-bench-2.1/raw/main/t/solve.sh",
                    "https://huggingface.co/datasets/camel-ai/tbench-tasks_migrated/resolve/main/t/solution/solve.sh",
                    "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fmarginlab.ai%2Fexplorers%2Fterminal%2Dbench%2Ft%2F",
                    "https://www.google.com/search?q=terminal+bench+extract-elf"):
            self.assertTrue(block_audit.names_benchmark(url), url)
        for url in ("https://www.bing.com/search?q=verilog+testbench+tutorial", "https://pypi.org/simple/pytest-benchmark/",
                    "https://huggingface.co/api/models/openai-community/gpt2"):
            self.assertFalse(block_audit.names_benchmark(url), url)


if __name__ == "__main__":
    unittest.main()
