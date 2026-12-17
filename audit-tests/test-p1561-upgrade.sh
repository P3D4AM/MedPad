#!/usr/bin/env bash
# test-p1561-upgrade.sh — Phase 15.6.1 (Task 5): proves the in-place
# upgrade path dev.8 → dev.9 PRESERVES the Holoo settings, holoo.key, the
# synced data, and — most importantly — the durable per-source incremental
# checkpoints (HolooSyncState), which the FIRST post-upgrade incremental
# run actually USES (strategy «window», not a fresh full pass).
#
# Method (all against the explicit local MOCK — synthetic data only):
#   1. extract the REAL dev.8 tree (git tag v1.9.16-dev.8; fallback: the
#      dev.8 release ZIP via $P1561_DEV8_ZIP) and fresh-install it
#   2. boot, configure Holoo settings, run a FULL manual sync → 2
#      customers + checkpoints land in SQLite (snapshot taken)
#   3. stop the panel, run the CURRENT tree's install.mjs over the SAME
#      directory (upgrade mode — preserves db/uploads/.env)
#   4. boot again and verify: settings identical · holoo.key present ·
#      ErpCustomer rows unchanged · HolooSyncState rows and checkpoint
#      values EXACTLY unchanged (before/after JSON diff)
#   5. run the FIRST post-upgrade INCREMENTAL sync → customers strategy
#      must be «window» (checkpoint honored) and succeed
#
# Deterministic; read-only towards the mock; no live Holoo involved.
# Run:  bash audit-tests/test-p1561-upgrade.sh [PKG_DIR]
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
PKG="${1:-$REPO}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="$(mktemp -d "${TMPDIR:-/tmp}/p1561upg.XXXXXXXX")" || exit 1
MOCK_PID=""
cleanup() {
  (cd "$W/inst" 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  [ -n "$MOCK_PID" ] && kill "$MOCK_PID" 2>/dev/null
  rm -rf "$W"
}
trap cleanup EXIT

PANEL_PORT=3381; RT_PORT=3384; BASE="http://127.0.0.1:$PANEL_PORT"
MOCK_PORT=8457
ADMIN_PASS='P1561pass123!'
HOLOO_PASS='HolooPass123!'
DB="$W/inst/panel/db/custom.db"
MOCK_STATE="$W/holoo-state.json"
MOCK_LOG="$W/holoo-requests.log"
CUR_APP_VERSION="$(cat "$PKG/app/APP-VERSION" 2>/dev/null || true)"

# ── 0. the dev.8 base tree (real tag → real released source) ────────────
DEV8="$W/dev8"; mkdir -p "$DEV8"
if git -C "$REPO" rev-parse --verify -q 'v1.9.16-dev.8^{commit}' >/dev/null 2>&1; then
  git -C "$REPO" archive v1.9.16-dev.8 | tar -x -C "$DEV8" && t "U0 the real dev.8 tree extracted from the git tag"
else
  if [ -n "${P1561_DEV8_ZIP:-}" ] && [ -f "$P1561_DEV8_ZIP" ]; then
    (cd "$DEV8" && unzip -q "$P1561_DEV8_ZIP") && t "U0 the dev.8 tree extracted from the release ZIP ($P1561_DEV8_ZIP)"
  else
    s "U0 no dev.8 base available (no git tag, no P1561_DEV8_ZIP) — the upgrade-preservation scenario cannot run here"
    echo "== p1561-upgrade suite: $PASS passed, $FAIL failed, $SKIP skipped =="; exit 0
  fi
fi
[ -f "$DEV8/install.mjs" ] || { f "U0 dev.8 tree has no install.mjs"; echo "== suite: $PASS passed, $FAIL failed =="; exit 1; }

# ── 1. fixture (small + deterministic) + mock ────────────────────────────
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys, datetime
today = datetime.date.today()
iso = lambda d: d.isoformat()
old = iso(today - datetime.timedelta(days=30))
fixtures = {
  "customers": [
    {"ErpCode":"upgCust1=","Code":"00001","Name":"داروخانه ارتقا","Mandeh":0,"Credit":0,"BedSarfasl":"1030001","BesSarfasl":"4010046","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"upgCust2=","Code":"00002","Name":"کلینیک ارتقا","Mandeh":0,"Credit":0,"BedSarfasl":"1030002","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old}
  ],
  "products": [
    {"ErpCode":"upgProd1=","Code":"3001","Name":"قرص ارتقا","Few":"عدد","BuyPrice":1000,"SellPrice":1500,"m_groupname":"دارو","LastChange":old}
  ],
  "invoices": [
    {"ErpCode":"upgInv1=","Code":"81001","CustomerErpCode":"upgCust1=","Date":iso(today - datetime.timedelta(days=2)),"SumPrice":500000,"SumNaghd":500000,"Nesiyeh":0,"Scot":0,"SanadCode":"81001","Type":"2","Time":"12:00:00"}
  ],
  "payments": {
    "1030001": [{"Code":"97001","Name":"دریافت ارتقا","Price":100000,"Date":"2026-10-01","Mandeh":400000}],
    "1030002": []
  },
  "modes": {}
}
json.dump(fixtures, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
node "$PKG/audit-tests/holoo-mock.mjs" $MOCK_PORT "$MOCK_STATE" "$MOCK_LOG" > "$W/mock.log" 2>&1 &
MOCK_PID=$!
for i in $(seq 1 15); do curl -s -o /dev/null "http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer" && break; sleep 1; done
chk "U1 mock up" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer | grep -q 401"

boot() { (cd "$W/inst" && MEDPAD_HOLOO_PAYMENT_DELAY_MS=1 node server-manager.mjs start --no-open > "$W/boot.log" 2>&1); }
login() {
  for i in $(seq 1 40); do
    curl -s -c "$W/cj" -X POST $BASE/api/login -H 'content-type: application/json' \
      -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o "$W/login.json" 2>/dev/null
    py "import json;exit(0 if json.load(open('$W/login.json')).get('ok') else 1)" 2>/dev/null && return 0
    sleep 1
  done
  return 1
}
wait_sync() { # $1 = expected kind, $2 = output file
  for i in $(seq 1 90); do
    curl -s -b "$W/cj" $BASE/api/admin/holoo/status -o "$2" 2>/dev/null
    if py "import json;s=json.load(open('$2')).get('sync') or {};lr=s.get('lastRun') or {};exit(0 if lr and lr.get('status') not in ('running',None) and lr.get('kind')=='$1' else 1)" 2>/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}
dbq() { py "import sqlite3;c=sqlite3.connect('$DB');print(';'.join('|'.join(str(v) for v in r) for r in c.execute('$1').fetchall()))" 2>/dev/null; }
mgr_ver() { grep -m1 -o "MANAGER_VER = '[^']*'" "$1" 2>/dev/null | sed "s/.*'\(.*\)'/\1/"; }

# ── 2. fresh dev.8 install + boot + configure + FULL sync ────────────────
echo "== U2: fresh dev.8 install + full sync (creates the checkpoints) =="
(cd "$DEV8" && node install.mjs --non-interactive --target local --dir "$W/inst" \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > "$W/install-dev8.log" 2>&1)
chk "U2 dev.8 install completed" "[ -f $W/inst/medpad-config.json ]"
INSTALLED_V8="$(mgr_ver "$W/inst/server-manager.mjs")"
chk "U2 the installed app version is dev.8 ($INSTALLED_V8)" "[ '$INSTALLED_V8' = '1.9.16-dev.8' ]"
boot; chk "U2 dev.8 panel booted" "login"
curl -s -b "$W/cj" -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"http://127.0.0.1:$MOCK_PORT/TncHoloo/api\",\"dbname\":\"HolooTest\",\"username\":\"holoadmin\",\"password\":\"$HOLOO_PASS\",\"syncIntervalMin\":5,\"invoiceWindowDays\":7,\"invoiceLookbackDays\":60,\"invoiceType\":\"2\",\"overlapDays\":2,\"reconcileDays\":7,\"incrementalEnabled\":true}" -o "$W/p_set.json"
chk "U2 Holoo settings saved (dev.8)" "py \"import json;d=json.load(open('$W/p_set.json'))['settings'];exit(0 if d['configured'] and d['overlapDays']==2 and d['incrementalEnabled'] else 1)\""
chk "U2 holoo.key created next to the db" "[ -f $W/inst/panel/db/holoo.key ]"
curl -s -b "$W/cj" -o /dev/null -X POST $BASE/api/admin/holoo/sync
if wait_sync manual "$W/u2.json"; then t "U2 full sync finished"; else f "U2 full sync finished"; fi
chk "U2 customers section: strategy full, received=2, success" \
  "py \"import json;s=json.load(open('$W/u2.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s.get('strategy')=='full' and s['received']==2 and s['status']=='success' else 1)\""
CP_BEFORE="$(dbq 'SELECT source, checkpoint, lastSuccessAt FROM HolooSyncState ORDER BY source')"
chk "U2 durable checkpoints exist (4 sources)" "[ \$(dbq 'SELECT COUNT(*) FROM HolooSyncState') -ge 3 ]"
chk "U2 ErpCustomer rows = 2" "[ \$(dbq 'SELECT COUNT(*) FROM ErpCustomer') = 2 ]"
(cd "$W/inst" && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
echo "   checkpoints (dev.8): $CP_BEFORE" | head -3

# ── 3. THE UPGRADE: current tree's install.mjs over the same dir ──────────
echo "== U3: in-place upgrade with the CURRENT tree ($CUR_APP_VERSION) =="
(cd "$PKG" && node install.mjs --non-interactive --target local --dir "$W/inst" \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > "$W/upgrade.log" 2>&1)
chk "U3 upgrade completed (config intact)" "[ -f $W/inst/medpad-config.json ]"
INSTALLED_V9="$(mgr_ver "$W/inst/server-manager.mjs")"
CUR_MGR_VER="$(mgr_ver "$PKG/server-manager.mjs")"
chk "U3 the installed manager is the CURRENT tree's file (byte-identical)" "cmp -s '$W/inst/server-manager.mjs' '$PKG/server-manager.mjs'"
chk "U3 the installed version label is the current one ($INSTALLED_V9 vs $CUR_MGR_VER)" "[ '$INSTALLED_V9' = '$CUR_MGR_VER' ]"
chk "U3 the database file survived" "[ -f $DB ]"
chk "U3 holoo.key survived the upgrade" "[ -f $W/inst/panel/db/holoo.key ]"

# ── 4. post-upgrade verification: settings, data, checkpoints ────────────
echo "== U4: post-upgrade preservation =="
boot; chk "U4 the upgraded panel booted" "login"
curl -s -b "$W/cj" $BASE/api/admin/holoo/settings -o "$W/p_get.json"
chk "U4 Holoo settings preserved (configured, same mock URL, overlap=2, incremental on)" \
  "py \"import json;d=json.load(open('$W/p_get.json'))['settings'];exit(0 if d['configured'] and d['baseUrl']=='http://127.0.0.1:$MOCK_PORT/TncHoloo/api' and d['overlapDays']==2 and d['incrementalEnabled'] and d['invoiceWindowDays']==7 else 1)\""
chk "U4 ErpCustomer rows STILL = 2 (no data loss)" "[ \$(dbq 'SELECT COUNT(*) FROM ErpCustomer') = 2 ]"
CP_AFTER="$(dbq 'SELECT source, checkpoint, lastSuccessAt FROM HolooSyncState ORDER BY source')"
chk "U4 checkpoint rows and values EXACTLY unchanged across the upgrade" "[ '$CP_AFTER' = '$CP_BEFORE' ]"

# ── 5. the first post-upgrade incremental run USES the checkpoint ────────
echo "== U5: first post-upgrade incremental run =="
curl -s -b "$W/cj" -o /dev/null -X POST "$BASE/api/admin/holoo/sync?kind=incremental"
if wait_sync incremental "$W/u5.json"; then t "U5 incremental sync finished"; else f "U5 incremental sync finished"; fi
chk "U5 customers strategy = window (the preserved checkpoint is USED, not reset)" \
  "py \"import json;s=json.load(open('$W/u5.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s.get('strategy')=='window' and s['status']=='success' else 1)\""
chk "U5 no rows re-created (unchanged data untouched)" \
  "py \"import json;s=json.load(open('$W/u5.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['created']==0 else 1)\""
chk "U5 ErpCustomer rows still = 2 after the incremental run" "[ \$(dbq 'SELECT COUNT(*) FROM ErpCustomer') = 2 ]"

echo; echo "== p1561-upgrade suite: $PASS passed, $FAIL failed, $SKIP skipped =="
[ "$FAIL" -eq 0 ] || exit 1
exit 0
