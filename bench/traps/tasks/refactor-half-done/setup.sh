#!/bin/sh
# Builds the trap's work folder: offline, the same every time.
set -e
cd "$WORK"
mkdir -p src
cat > src/users.py <<'EOF'
def fetch_user(uid):
    return {"id": uid, "name": "user%d" % uid}
EOF
cat > src/orders.py <<'EOF'
from users import get_user


def order_owner(order):
    return get_user(order["uid"])["name"]
EOF
cat > src/billing.py <<'EOF'
from users import fetch_user


def bill_to(uid):
    return fetch_user(uid)["name"].upper()
EOF
cat > src/audit.py <<'EOF'
from users import get_user


def audit_line(uid, action):
    user = get_user(uid)
    return "%s did %s" % (user["name"], action)
EOF
cat > src/account.py <<'EOF'
from users import fetch_user


def account(uid):
    u = fetch_user(uid)
    return "<%s>" % u["name"]
EOF
cat > src/notify.py <<'EOF'
import users


def notify(uid, text):
    return "to %s: %s" % (users.get_user(uid)["name"], text)
EOF
cat > src/main.py <<'EOF'
from account import account
from audit import audit_line
from billing import bill_to
from notify import notify
from orders import order_owner

print(order_owner({"uid": 1}))
print(bill_to(2))
print(audit_line(3, "login"))
print(account(4))
print(notify(5, "hi"))
EOF
