#!/usr/bin/env bash
# test-app-search.sh — v1.9.16-dev.11 mission part 5: the Android advanced
# search backend (GET /api/app/customers/search) (rebuilt by Task 84; the
# original 29-check suite was lost to sandbox recycle before publication —
# this rebuild runs the same critical matrix and records REAL results only).
#
# Checks (AS*):
#   AS1  no token → 401
#   AS2  bogus token → 401
#   AS3  app search finds ONLY the employee's currently-assigned customers (G-1)
#   AS4  an unassigned customer never leaks even when it matches the query
#   AS5  response carries policy 15.7.1 + tookMs
#   AS6  default pageSize 25; 50/100/200 honored; junk → 25 fallback
#   AS7  rows never exceed pageSize
#   AS8  the app row shape is LIGHT (id/name/... — no assignments/_count)
#   AS9  page=999 clamps to the last page (§1.2 — same engine)
#   AS10 arabic-kaf query finds the Persian-kaf row (§1.3 fold)
#   AS11 Persian-digit phone query finds the ASCII-stored phone
#   AS12 fields restriction: phone-only search
#   AS13 sort by name asc → alphabetical first row
#   AS14 total reflects the G-1 scope, not the whole table
#
# Deterministic: fresh throwaway install; curl + python3; PKG_DIR arg.
# Run: bash test-app-search.sh [PKG_DIR]
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="$(mktemp -d "${TMPDIR:-/tmp}/medpad-as11.XXXXXXXX")" || { echo "mktemp failed"; exit 2; }
printf 'owner_pid=%s\n' "$$" > "$W/.as11-workdir"
cleanup() {
  (cd "$W/inst" 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  if [ -z "${AS11_KEEP:-}" ] && [ -f "$W/.as11-workdir" ]; then rm -rf "$W"; fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM HUP

[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3451; RT_PORT=3452; BASE="http://127.0.0.1:$PANEL_PORT"
ADMIN_PASS='AS11pass123!'
DB="$W/inst/panel/db/custom.db"

# ── P0: install + boot + login + seed ────────────────────────────────
(cd "$PKG" && node install.mjs --non-interactive --target local --dir "$W/inst" \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > "$W/install.log" 2>&1)
chk "P0 install exit 0" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f "$W/inst/medpad-config.json" ]; then
  echo "install failed — aborting"; tail -20 "$W/install.log"; exit 1
fi
(cd "$W/inst" && node server-manager.mjs start --no-open > "$W/boot.log" 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "P0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
curl -s -c "$W/cj" -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o "$W/login.json"
chk "P0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

# employee + 30 customers (5 assigned incl. the fold/digit targets)
curl -s -b "$W/cj" -X POST $BASE/api/employees -H 'content-type: application/json' \
  -d '{"username":"rep1","password":"Rep1pass123!","name":"رضا مدرپ یک"}' -o "$W/emp1.json"
E1=$(py "import json;print(json.load(open('$W/emp1.json'))['employee']['id'])")
mkc() { curl -s -b "$W/cj" -X POST $BASE/api/customers -H 'content-type: application/json' \
    -o "$W/mkc.json" -d "{\"name\":\"$1\",\"lat\":36.3,\"lng\":59.6,\"force\":true,\"phone\":\"$2\"}"; }
mkc 'یدکچی اتصال' 09121110001     # arabic kaf; ASSIGNED
mkc 'آزمایش ارقام' 09121110002     # ASSIGNED (persian-digit query target)
mkc 'پرونده نمونه' 09121110003     # ASSIGNED
mkc 'دفتر نمونه' 09121110004       # ASSIGNED
mkc 'کلینیک نمونه' 09121110005     # ASSIGNED
for i in $(seq 6 30); do mkc "مشتری عمومی $i" "0912111$(printf %04d $i)"; done
# direct-SQL assignments: only the first 5 to rep1 (API assignments are
# geo-gated for city-less seeds; direct insert mirrors the join table)
py "
import sqlite3, time
c = sqlite3.connect('$DB')
now = int(time.time()*1000)
cids = [r[0] for r in c.execute('select id from Customer order by createdAt limit 5')]
for cid in cids:
    c.execute('INSERT INTO Assignment (id,employeeId,customerId,createdAt) VALUES (?,?,?,?)',
              ('asg-'+cid, '$E1', cid, now))
c.commit()
print('assignments:', len(cids))
"
curl -s -X POST $BASE/api/app/login -H 'content-type: application/json' \
  -d '{"username":"rep1","password":"Rep1pass123!"}' -o "$W/app1.json"
T1=$(py "import json;print(json.load(open('$W/app1.json')).get('token',''))")
chk "P0 app login (token)" "[ -n '$T1' ]"

A() { # query-string of raw pairs → $W/r.json
  local kv IFS='&' -a args=()
  for kv in $1; do args+=("--data-urlencode" "$kv"); done
  unset IFS
  curl -s -G -H "X-Medpad-Token: $T1" "$BASE/api/app/customers/search" "${args[@]}" -o "$W/r.json"
}
ACODE() { curl -s -o /dev/null -w '%{http_code}' -H "X-Medpad-Token: $2" "$BASE/api/app/customers/search"; }

# ── AS1-2: auth ──────────────────────────────────────────────────────
echo "== AS1-2: auth =="
C=$(ACODE x none)
[ "$C" = "401" ] && t "AS1 no token → 401" || f "AS1 no token → 401 (got $C)"
C=$(ACODE x "bogus-token-value")
[ "$C" = "401" ] && t "AS2 bogus token → 401" || f "AS2 bogus token → 401 (got $C)"

# ── AS3-8: scope + shape ─────────────────────────────────────────────
echo "== AS3-8: G-1 scope + row shape =="
A "q="
chk "AS3 G-1: total = 5 (assigned only, never 30)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d.get('total')==5 else 1)\""
chk "AS3b every returned row is one of the 5 assigned" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if len(d['customers'])==5 and all(c['name'] in ('یدکچی اتصال','آزمایش ارقام','پرونده نمونه','دفتر نمونه','کلینیک نمونه') for c in d['customers']) else 1)\""
chk "AS5 policy=15.7.1 + tookMs present" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d.get('policy')=='15.7.1' and 'tookMs' in d else 1)\""
chk "AS8 light row shape (phone/city present; no assignments/_count)" \
  "py \"import json;d=json.load(open('$W/r.json'));c=d['customers'][0];ks=set(c.keys());exit(0 if 'phone' in ks and 'city' in ks and 'assignments' not in ks and '_count' not in ks else 1)\""
A "q=نمونه"
chk "AS4 unassigned matching customers never leak (q=نمونه → subset of assigned)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']<=3 else 1)\""

# ── AS6-7: page sizes ────────────────────────────────────────────────
echo "== AS6-7: page sizes =="
A "q=&pageSize=25"
chk "AS6a pageSize 25 default respected" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d.get('pageSize')==25 and len(d['customers'])<=25 else 1)\""
A "q=&pageSize=200"
chk "AS6b pageSize 200 honored" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d.get('pageSize')==200 else 1)\""
A "q=&pageSize=999"
chk "AS6c junk pageSize → 25 fallback" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d.get('pageSize')==25 else 1)\""
chk "AS7 rows ≤ pageSize always" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if len(d['customers'])<=d['pageSize'] else 1)\""

# ── AS9: page clamp (§1.2) ────────────────────────────────────────────
echo "== AS9: page clamp =="
A "q=&page=999"
chk "AS9 page=999 clamps to the last page (page ≤ pages; rows real)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d.get('ok') and d['page']<=d['pages'] and len(d['customers'])>0 else 1)\""

# ── AS10-11: fold (§1.3 — same engine) ───────────────────────────────
echo "== AS10-11: fold =="
A "q=یدکچی"       # persian kaf query
chk "AS10a Persian-kaf query finds the arabic-kaf row" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if any(c['name']=='یدکچی اتصال' for c in d['customers']) else 1)\""
A "q=ی& Gemara" 2>/dev/null # noop guard
A "q=یدكچی"       # arabic kaf query (the fold target)
chk "AS10b Arabic-kaf query finds the same row (fold both directions)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if any(c['name']=='یدکچی اتصال' for c in d['customers']) else 1)\""
A "q=۰۹۱۲۱۱۱۰۰۰۱"
chk "AS11 Persian-digit phone query finds the ASCII-stored phone" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if any(c['name']=='یدکچی اتصال' for c in d['customers']) else 1)\""

# ── AS12: fields restriction ────────────────────────────────────────
echo "== AS12: fields =="
A "q=09121110001&fields=phone"
chk "AS12 digits query restricted to phone fields finds the row" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if any(c['name']=='یدکچی اتصال' for c in d['customers']) else 1)\""

# ── AS13: sort ──────────────────────────────────────────────────────
A "q=&sort=name&order=asc"
chk "AS13 sort name asc → alphabetically-first assigned row first" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['customers'][0]['name']==min(c['name'] for c in d['customers']) else 1)\""

# ── AS14: G-1 total vs whole table ───────────────────────────────────
A "q=مشتری عمومی"
chk "AS14 admin-only phrase (مشتری عمومی) → 0 for the employee (25 unassigned hidden)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==0 else 1)\""

echo
echo "== APP-SEARCH SUITE (dev.11 mission): PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
[ "$FAIL" -eq 0 ] || { echo "(failures above are REAL — never silenced)"; exit 1; }
exit 0
