"""Tests for invbench.balance: the provider's balance, read without the network, and the key kept out."""

from __future__ import annotations

import io
import json
import os
import sys
import unittest
import urllib.error
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from invbench import balance  # noqa: E402

KEY = "sk-test-0123456789abcdef"


def answer(status: int, body: dict):
    """A stand-in for urllib.request.urlopen that answers once with this status and body."""
    def urlopen(req, timeout=None):
        assert req.get_header("Authorization") == "Bearer " + KEY
        if status != 200:
            raise urllib.error.HTTPError(req.full_url, status, "err", {}, io.BytesIO(json.dumps(body).encode()))
        resp = mock.MagicMock()
        resp.status = status
        resp.read.return_value = json.dumps(body).encode()
        resp.__enter__.return_value = resp
        return resp
    return urlopen


FUNDED = {"is_available": True, "balance_infos": [
    {"currency": "USD", "total_balance": "99.00", "granted_balance": "0.00", "topped_up_balance": "99.00"}]}
DRY = {"is_available": False, "balance_infos": [
    {"currency": "USD", "total_balance": "-0.01", "granted_balance": "0.00", "topped_up_balance": "-0.01"}]}


class BalanceTest(unittest.TestCase):
    def test_funded_account_is_enough_above_the_cap(self):
        with mock.patch.object(balance.urllib.request, "urlopen", answer(200, FUNDED)):
            b = balance.fetch(KEY)
        self.assertEqual((b["status"], b["is_available"], b["usd"]), (200, True, 99.0))
        self.assertTrue(balance.enough(b, 40))
        self.assertFalse(balance.enough(b, 99))       # the total must be above the floor
        self.assertIn("USD 99.00 (granted 0.00, topped up 99.00)", balance.describe(b))

    def test_dry_account_is_not_enough(self):
        with mock.patch.object(balance.urllib.request, "urlopen", answer(200, DRY)):
            b = balance.fetch(KEY)
        self.assertFalse(balance.enough(b, 0))
        self.assertIn("NOT available", balance.describe(b))

    def test_refused_key_and_no_answer(self):
        with mock.patch.object(balance.urllib.request, "urlopen", answer(401, {"error": {"message": "bad key"}})):
            b = balance.fetch(KEY)
        self.assertEqual(b["status"], 401)
        self.assertFalse(balance.enough(b, 0))
        with mock.patch.object(balance.urllib.request, "urlopen", side_effect=OSError("unreachable")):
            b = balance.fetch(KEY)
        self.assertIsNone(b["status"])
        self.assertEqual(balance.describe(b), "no answer from the balance endpoint")

    def test_cli_exit_codes_and_the_key_never_printed(self):
        for body, status, want in ((FUNDED, 200, 0), (DRY, 200, 1)):
            out = io.StringIO()
            with mock.patch.dict(os.environ, {"TEST_KEY": KEY}), \
                 mock.patch.object(balance.urllib.request, "urlopen", answer(status, body)), redirect_stdout(out):
                self.assertEqual(balance.main(["--key-env", "TEST_KEY", "--min-usd", "40"]), want)
            self.assertNotIn(KEY, out.getvalue())
            self.assertNotIn(KEY[-8:], out.getvalue())
        with mock.patch.dict(os.environ, {"TEST_KEY": KEY}), \
             mock.patch.object(balance.urllib.request, "urlopen", side_effect=OSError("down")), redirect_stdout(io.StringIO()):
            self.assertEqual(balance.main(["--key-env", "TEST_KEY"]), 2)
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(balance.main(["--key-env", "TEST_KEY"]), 2)


if __name__ == "__main__":
    unittest.main()
