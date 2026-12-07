"""The model provider's account balance, so that a dry account holds the rig instead of failing trials.

    python invbench/balance.py --key-env DEEPSEEK_API_KEY [--min-usd N]

On 6 Dec 2026 the account behind the rig's key ran dry at 23:37 UTC, and every trial after that
failed on the provider's HTTP 402. DeepSeek's ``GET /user/balance`` costs no tokens and answers
``is_available`` and, per currency, the total, granted and topped-up balance. ``bench/run.sh`` holds
a job until the account is available with a USD total above the job's cap; the spend gate
(``invbench.spend_gate``) holds new trials when it stops being available or falls below a reserve.

The key is read from the named environment variable and goes only into the request's header:
nothing of it is printed or logged. Exit status: 0 the balance is enough, 1 it is not, 2 no
answer. Standard library only.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from typing import Any

URL = "https://api.deepseek.com/user/balance"


def fetch(key: str, url: str = URL, timeout: float = 30.0) -> dict[str, Any]:
    """``{"status", "is_available", "usd", "infos"}``; ``status`` is None when nothing answered."""
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + key, "Accept": "application/json"})
    status, body = None, {}
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            status, body = r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        status = e.code
        try:
            body = json.loads(e.read() or b"{}")
        except ValueError:
            body = {}
        finally:
            e.close()
    except (OSError, ValueError):
        pass
    infos = [{k: i.get(k) for k in ("currency", "total_balance", "granted_balance", "topped_up_balance")}
             for i in (body.get("balance_infos") or []) if isinstance(i, dict)]
    usd = None
    for i in infos:
        if i.get("currency") == "USD":
            try:
                usd = float(i.get("total_balance"))
            except (TypeError, ValueError):
                usd = None
    return {"status": status, "is_available": body.get("is_available"), "usd": usd, "infos": infos}


def enough(b: dict[str, Any], min_usd: float) -> bool:
    return b.get("status") == 200 and b.get("is_available") is True and b.get("usd") is not None and b["usd"] > min_usd


def describe(b: dict[str, Any]) -> str:
    if b.get("status") is None:
        return "no answer from the balance endpoint"
    parts = [f"HTTP {b['status']}", "available" if b.get("is_available") else "NOT available"]
    for i in b.get("infos") or []:
        parts.append(f"{i.get('currency')} {i.get('total_balance')} (granted {i.get('granted_balance')}, "
                     f"topped up {i.get('topped_up_balance')})")
    return ", ".join(parts)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--key-env", required=True, help="environment variable holding the key")
    parser.add_argument("--min-usd", type=float, default=0.0, help="the USD total must be above this")
    parser.add_argument("--url", default=URL)
    args = parser.parse_args(argv)
    key = os.environ.get(args.key_env, "")
    if not key:
        print(f"balance: {args.key_env} is not set", file=sys.stderr)
        return 2
    b = fetch(key, args.url)
    print(f"balance: {describe(b)}; needs USD above {args.min_usd:.2f}")
    if b["status"] is None:
        return 2
    return 0 if enough(b, args.min_usd) else 1


if __name__ == "__main__":
    sys.exit(main())
