"""Tests for the host-wide slot gate (needs Harbor importable; skipped otherwise)."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

try:
    from invbench import slot_gate
except ImportError as exc:
    slot_gate = None
    SKIP = f"Harbor not importable: {exc}"
else:
    SKIP = ""


class FakeJob:
    def __init__(self, job_dir: Path):
        self.job_dir = job_dir
        self.started = []
        self.ended = []

    def on_trial_started(self, callback):
        self.started.append(callback)

    def on_trial_ended(self, callback):
        self.ended.append(callback)


def event(name):
    return SimpleNamespace(trial_name=name)


@unittest.skipIf(slot_gate is None, SKIP)
class SlotGateTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.limit = self.root / "host-slots.json"

    def tearDown(self):
        self._tmp.cleanup()

    async def gate(self, name):
        g = slot_gate.SlotGate(lock_dir=str(self.root / "slots"), limit_file=str(self.limit), poll_sec=0.05)
        job = FakeJob(self.root / name)
        await g.on_job_start(job)
        return g, job

    def test_read_limit(self):
        self.assertEqual(slot_gate.read_limit(self.limit), 4)            # no file
        self.limit.write_text('{"slots": 9}')
        self.assertEqual(slot_gate.read_limit(self.limit), 4)            # never above the host rule
        self.limit.write_text('{"slots": 0}')
        self.assertEqual(slot_gate.read_limit(self.limit), 0)
        self.limit.write_text("not json")
        self.assertEqual(slot_gate.read_limit(self.limit), 4)

    def test_two_jobs_share_four_slots(self):
        async def scenario():
            a, _ = await self.gate("job-a")
            b, _ = await self.gate("job-b")
            for i in range(3):
                await a._take(event(f"a{i}"))
            await b._take(event("b0"))                                     # the 4th slot
            waiter = asyncio.create_task(b._take(event("b1")))             # a 5th must wait
            await asyncio.sleep(0.3)
            self.assertFalse(waiter.done())
            await a._give_back(event("a1"))
            await asyncio.wait_for(waiter, 2)
            self.assertEqual(sorted(b._held), ["b0", "b1"])
            for g in (a, b):
                await g.on_job_end(None)
            log = [json.loads(l) for l in (self.root / "job-b" / "slot-gate.jsonl").read_text().splitlines()]
            self.assertEqual([r["event"] for r in log], ["armed", "wait", "take", "job-end"])
            self.assertEqual(log[1]["busy"], 4)
        asyncio.run(scenario())

    def test_lowering_the_limit_holds_new_trials_until_enough_end(self):
        async def scenario():
            a, _ = await self.gate("job-a")
            for i in range(3):
                await a._take(event(f"a{i}"))
            self.limit.write_text('{"slots": 2}')
            waiter = asyncio.create_task(a._take(event("a3")))
            await asyncio.sleep(0.2)
            await a._give_back(event("a0"))                                # 2 running: still at the limit
            await asyncio.sleep(0.2)
            self.assertFalse(waiter.done())
            await a._give_back(event("a1"))                                # 1 running: room for one
            await asyncio.wait_for(waiter, 2)
            await a.on_job_end(None)
        asyncio.run(scenario())

    def test_a_trial_takes_one_slot_once(self):
        async def scenario():
            a, _ = await self.gate("job-a")
            await a._take(event("x"))
            await a._take(event("x"))                                      # e.g. a hook fired twice
            self.assertEqual(len(a._held), 1)
            fd, busy = slot_gate.try_take(self.root / "slots", 4)
            self.assertEqual(busy, 1)
            import os
            os.close(fd)
            await a.on_job_end(None)
        asyncio.run(scenario())

    def test_a_waiting_trial_goes_before_a_newcomer(self):
        async def scenario():
            import os
            a, _ = await self.gate("job-a")
            b, _ = await self.gate("job-b")
            for i in range(4):
                await a._take(event(f"a{i}"))
            waiter = asyncio.create_task(b._take(event("b0")))            # waits, with a ticket
            await asyncio.sleep(0.1)
            self.assertEqual(len(list((self.root / "slots" / "queue").iterdir())), 1)
            await a._give_back(event("a0"))
            fd, busy = slot_gate.try_take(self.root / "slots", 4)          # a newcomer, at once
            self.assertIsNone(fd)                                          # b0 is first in line
            await asyncio.wait_for(waiter, 2)
            self.assertIn("b0", b._held)
            self.assertEqual(list((self.root / "slots" / "queue").iterdir()), [])
            await a._give_back(event("a1"))
            fd, busy = slot_gate.try_take(self.root / "slots", 4)          # nobody waits: the newcomer goes
            self.assertIsNotNone(fd)
            os.close(fd)
            for g in (a, b):
                await g.on_job_end(None)
        asyncio.run(scenario())

    def test_a_gone_process_ticket_is_dropped(self):
        import os
        queue = self.root / "slots" / "queue"
        queue.mkdir(parents=True)
        (queue / "00000000000000000001-999999999-ghost__x").touch()      # no such process
        fd, busy = slot_gate.try_take(self.root / "slots", 4)
        self.assertIsNotNone(fd)
        os.close(fd)
        self.assertEqual(list(queue.iterdir()), [])

    def test_a_cancelled_waiter_leaves_the_queue(self):
        async def scenario():
            a, _ = await self.gate("job-a")
            for i in range(4):
                await a._take(event(f"a{i}"))
            waiter = asyncio.create_task(a._take(event("a4")))
            await asyncio.sleep(0.1)
            self.assertEqual(len(list((self.root / "slots" / "queue").iterdir())), 1)
            waiter.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await waiter
            self.assertEqual(list((self.root / "slots" / "queue").iterdir()), [])
            await a.on_job_end(None)
        asyncio.run(scenario())


if __name__ == "__main__":
    unittest.main()
