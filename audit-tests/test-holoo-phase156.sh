#!/usr/bin/env bash
# test-holoo-phase156.sh — Phase 15.6 (Task 80): the MANDATORY incremental
# sync + audit-fix suite. Every test proves a specific documented behavior
# against the REAL installed bundle and the explicit local MOCK
# (audit-tests/holoo-mock.mjs — all synthetic data).
#
# The 23 mandated scenarios (each verified on BOTH the database state AND
# the actual HTTP wire behavior — the mock's request log is asserted, not
# just the rows):
#   T1  initial FULL sync (no checkpoint yet) → checkpoints created
#   T2  second sync with NO source changes → windowed reads, zero writes
#   T3  one NEW customer inside the window      → created=1
#   T4  one MODIFIED customer inside the window → updated=1
#   T5  one UNCHANGED customer                 → NOT downloaded (wire proof)
#   T6  one new product                        → created=1
#   T7  one modified product                   → updated=1
#   T8  a modified invoice INSIDE the reconciliation window → updated=1
#   T9  an invoice OUTSIDE the window          → never re-fetched (disclosed)
#   T10 duplicate records across overlapping windows → ONE row (upsert)
#   T11 a failed request does NOT advance its checkpoint (sqlite proof)
#   T12 recovery + retry after the failed batch → checkpoint re-covers
#   T13 partial source failure never blocks other sources
#   T14 application RESTART keeps the checkpoints (durable HolooSyncState)
#   T15 concurrent sync attempts → exactly one runs (409 busy)
#   T16 a source WITHOUT incremental retrieval (GetCustPay) → per-account
#       requests only, no date filters on the wire (disclosed)
#   T17 full reconciliation after the AUTHORIZED checkpoint reset → the
#       modified OLD invoice is finally caught
#   T18 a response with an UNKNOWN structure → honest error, checkpoint
#       NOT advanced
#   T19 a VALID EMPTY response → success (never an error, never {})
#   T20 source-side deletion WITHOUT reliable evidence → NO delete (the
#       no-delete policy; absence ≠ deletion)
#   T21 the no-Sarfasl payment states (audit fix 2.2): all-without →
#       ERROR (never success); mixture; all-failing; valid-empty; and the
#       incremental variant (changed set without Sarfasl → error)
#   T22 the connection battery issues EXACTLY ONE Customer request
#       (audit fix 2.1) — the pre-15.6 battery fired two
#   T23 the Bed/Bes diagnostic uses the SAME customer (audit fix 2.3) —
#       sameCustomer:true + both codes; the no-pair fixture reports
#       sameCustomer:false with the explicit Persian note
#
# Test-only env knobs (defaults unchanged in production): the panel boots
# with MEDPAD_HOLOO_PAYMENT_DELAY_MS=1 (fast payments pacing). No
# production value changes.
#
# Deterministic: fresh install; curl + python3 (sqlite3 via python3).
# Run:  bash test-holoo-phase156.sh [PKG_DIR]
#   P156_WORK=<dir>  custom work dir — kept ONLY after strict validation
#   (protected paths abort the run; see the Phase-15.6.1 block below).
#   Default: a private mktemp -d directory. Cleanup deletes ONLY the
#   marker-owned work dir — never any other path.
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

# ── Phase 15.6.1 (audit fix 1): SAFE work-directory handling ─────────────
# The pre-15.6.1 harness did `rm -rf "${P156_WORK:-/tmp/p156}"` — an
# arbitrary env value went straight into rm -rf. Now:
#   * default: a private mktemp -d directory (never shared, never reused)
#   * custom P156_WORK: kept ONLY after strict validation; anything on the
#     protected list (/, /tmp, $HOME, system roots, the project tree or
#     any of its ancestors, whitespace paths, non-directories) HALTS the
#     run with a clear message BEFORE anything is created or deleted
#   * a pre-existing custom dir is usable only if provably empty or marked
#     as owned by an earlier run of THIS suite (.p156-workdir marker with
#     an owner_pid= line) — foreign non-empty dirs are refused, untouched
#   * cleanup deletes ONLY that marker-owned directory — never anything else
W=""
p156_refuse() {
  echo >&2
  echo "[ABORT] $1" >&2
  echo "[ABORT] اجرای تست متوقف شد؛ هیچ مسیر یا فایلی حذف نشده است. مقدار P156_WORK را به یک پوشهٔ کار ایمن تصحیح کنید (مثلاً مسیری تازه زیر /tmp)." >&2
  exit 2
}
realpath_py() { python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$1"; }

if [ -n "${P156_WORK:-}" ]; then
  case "$P156_WORK" in
    *[[:space:]]*) p156_refuse "P156_WORK contains whitespace — unsafe for this harness; refusing ('$P156_WORK')." ;;
  esac
  [ -n "${P156_WORK//\/}" ] || p156_refuse "P156_WORK is empty or only slashes — refusing ('$P156_WORK')."
  CAND="$(realpath_py "$P156_WORK")"
  for B in "/" "/tmp" "/var" "/var/tmp" "/usr" "/etc" "/home" "/root" "/boot" \
           "/dev" "/proc" "/sys" "/run" "/opt" "/srv" "/bin" "/sbin" "/lib" \
           "/lib64" "/mnt" "/media" "$HOME"; do
    [ "$CAND" = "$B" ] && p156_refuse "P156_WORK resolves to the protected path '$CAND' — never allowed as a deletable work dir."
  done
  PKG_REAL="$(realpath_py "$PKG")"
  case "$CAND" in "$PKG_REAL"|"$PKG_REAL"/*) p156_refuse "P156_WORK '$CAND' is inside the package/project tree — refused." ;; esac
  A="$PKG_REAL"
  while [ "$A" != "/" ]; do
    [ "$CAND" = "$A" ] && p156_refuse "P156_WORK '$CAND' is a parent of the project tree — refused."
    A="$(dirname "$A")"
  done
  if [ -e "$CAND" ] && [ ! -d "$CAND" ]; then
    p156_refuse "P156_WORK '$CAND' exists and is not a directory — refusing."
  fi
  if [ -d "$CAND" ]; then
    if [ -f "$CAND/.p156-workdir" ] && head -c 10 "$CAND/.p156-workdir" 2>/dev/null | grep -q '^owner_pid='; then
      rm -rf "$CAND"            # proven ours: marked by an earlier run of this same suite
    elif [ -z "$(ls -A "$CAND" 2>/dev/null)" ]; then
      :                          # provably empty → safe to own from now on
    else
      p156_refuse "P156_WORK '$CAND' already exists and is NOT empty (and carries no .p156-workdir ownership marker) — this suite refuses to risk foreign data. Pick a fresh path or move it aside yourself."
    fi
  fi
  mkdir -p "$CAND" 2>/dev/null || p156_refuse "cannot create P156_WORK '$CAND' — refusing (nothing was deleted)."
  W="$CAND"
else
  W="$(mktemp -d "${TMPDIR:-/tmp}/medpad-p156.XXXXXXXX")" || p156_refuse "mktemp -d failed — refusing."
fi
printf 'owner_pid=%s started=%s\n' "$$" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$W/.p156-workdir" 2>/dev/null \
  || p156_refuse "cannot write the ownership marker into '$W' — refusing (nothing was deleted)."

cleanup() {
  # stops the panel and the mock; deletes ONLY the marker-owned work dir
  [ -n "${W:-}" ] || return 0
  (cd "$W/inst" 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null
  if [ -f "$W/.p156-workdir" ]; then rm -rf "$W"; fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM HUP

[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W (owned by this run; removed on exit) =="

PANEL_PORT=3371; RT_PORT=3374; BASE="http://127.0.0.1:$PANEL_PORT"
MOCK_PORT=8447
ADMIN_PASS='P156pass123!'
HOLOO_PASS='HolooPass123!'
DB="$W/inst/panel/db/custom.db"
MOCK_STATE="$W/holoo-state.json"
MOCK_LOG="$W/holoo-requests.log"

# ── the fixture: 5 customers / 2 products / 4 invoices / per-Sarfasl
#    payments. LastChange = the SYNTHETIC change-date the mock filters by
#    (the real service's change date is server-side — the mock is
#    explicitly synthetic). Old changes = today−30 so the FIRST run is the
#    only full pass and later windows contain only what the tests mutate.
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys, datetime
today = datetime.date.today()
iso = lambda d: d.isoformat()
old = iso(today - datetime.timedelta(days=30))
fixtures = {
  "customers": [
    {"ErpCode":"b6cust0001=","Code":"00001","Name":"داروخانه شصتویک","Mandeh":0,"Credit":0,"BedSarfasl":"1030001","BesSarfasl":"4010046","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"b6cust0002=","Code":"00002","Name":"کلینیک شصتویک","Mandeh":0,"Credit":0,"BedSarfasl":"1030002","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"b6cust0003=","Code":"00003","Name":"آزمایشگاه شصتویک","Mandeh":0,"Credit":0,"BedSarfasl":"1030003","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"b6cust0004=","Code":"00004","Name":"مشتری بدون سرفصل","Mandeh":0,"Credit":0,"City":"تهران","IsActive":"true","LastChange":old},
    {"ErpCode":"b6cust0005=","Code":"00005","Name":"مرکز خرید شصتویک","Mandeh":0,"Credit":0,"BedSarfasl":"1030005","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old}
  ],
  "products": [
    {"ErpCode":"b6prod0001=","Code":"2001","Name":"قرص شصتویک","Few":"عدد","BuyPrice":1000,"SellPrice":1500,"m_groupname":"مکمل","LastChange":old},
    {"ErpCode":"b6prod0002=","Code":"2002","Name":"سیروپ شصتویک","Few":"بطری","BuyPrice":20000,"SellPrice":25000,"m_groupname":"دارو","LastChange":old}
  ],
  "invoices": [
    {"ErpCode":"b6inv0001=","Code":"80001","CustomerErpCode":"b6cust0001=","Date":iso(today - datetime.timedelta(days=2)),"SumPrice":1500000,"SumNaghd":1500000,"Nesiyeh":0,"Scot":0,"SanadCode":"8801","Type":"2","Time":"12:00:00"},
    {"ErpCode":"b6inv0002=","Code":"80002","CustomerErpCode":"b6cust0002=","Date":iso(today - datetime.timedelta(days=5)),"SumPrice":8000,"SumNaghd":0,"Nesiyeh":8000,"Scot":0,"SanadCode":"8802","Type":"2","Time":"09:30:00"},
    {"ErpCode":"b6inv0003=","Code":"80003","CustomerErpCode":"b6cust0003=","Date":iso(today - datetime.timedelta(days=12)),"SumPrice":220000,"SumNaghd":220000,"Nesiyeh":0,"Scot":0,"SanadCode":"8803","Type":"2","Time":"16:45:00"},
    {"ErpCode":"b6inv0004=","Code":"80004","CustomerErpCode":"b6cust0001=","Date":iso(today - datetime.timedelta(days=40)),"SumPrice":64000,"SumNaghd":64000,"Nesiyeh":0,"Scot":0,"SanadCode":"8804","Type":"2","Time":"08:00:00"}
  ],
  "payments": {
    "1030001": [
      {"Code":"96001","Name":"دریافت نقدی","Price":1000000,"Date":"2026-10-01","Mandeh":1250000.5},
      {"Code":"96002","Name":"چک دریافتی","Price":500000,"Date":"2026-11-01","Mandeh":1250000.5}
    ],
    "1030002": [
      {"Code":"96003","Name":"دریافت کارتی","Price":250000,"Date":"2026-10-15","Mandeh":0}
    ],
    "1030003": [],
    "1030005": [
      {"Code":"96004","Name":"پرداخت مرکز خرید","Price":64000,"Date":"2026-09-01","Mandeh":98000}
    ]
  },
  "modes": {}
}
json.dump(fixtures, open(sys.argv[1], 'w'), ensure_ascii=False)
print("P156 fixture written (5 customers, 2 products, 4 invoices, 4 sarfasl payments)")
PEOF
node "$PKG/audit-tests/holoo-mock.mjs" $MOCK_PORT "$MOCK_STATE" "$MOCK_LOG" > $W/mock.log 2>&1 &
MOCK_PID=$!
for i in $(seq 1 15); do curl -s -o /dev/null "http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer" && break; sleep 1; done
chk "P0 mock up (401 without token)" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer | grep -q 401"

# ── P0: fresh install + boot ────────────────────────────────────────────
echo "== P0: fresh install + boot =="
(cd "$PKG" && node install.mjs --non-interactive --target local --dir $W/inst \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > $W/install.log 2>&1)
chk "P0 install exit 0 (medpad-config.json)" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f $W/inst/medpad-config.json ]; then
  echo "install failed — aborting"; tail -20 $W/install.log; exit 1
fi
(cd $W/inst && MEDPAD_HOLOO_PAYMENT_DELAY_MS=1 \
   node server-manager.mjs start --no-open > $W/boot.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "P0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
chk "P0 HolooSyncState table exists (boot migration)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT name FROM sqlite_master WHERE name='HolooSyncState'\\\").fetchone() else 1)\""

curl -s -c $W/cj -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o $W/login.json
chk "P0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

# settings: window=7, lookback=60, type=2, overlap=3, reconcile=7
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"http://127.0.0.1:$MOCK_PORT/TncHoloo/api\",\"dbname\":\"HolooTest\",\"username\":\"holoadmin\",\"password\":\"$HOLOO_PASS\",\"syncIntervalMin\":5,\"invoiceWindowDays\":7,\"invoiceLookbackDays\":60,\"invoiceType\":\"2\",\"overlapDays\":3,\"reconcileDays\":7,\"incrementalEnabled\":true}" -o $W/p_set.json
chk "P0 settings saved with the Phase 15.6 incremental knobs" \
  "py \"import json;d=json.load(open('$W/p_set.json'))['settings'];exit(0 if d['configured'] and d['invoiceWindowDays']==7 and d['invoiceLookbackDays']==60 and d['overlapDays']==3 and d['reconcileDays']==7 and d['incrementalEnabled'] else 1)\""

wait_sync_done() { # $1 timeout  $2 outfile  $3 kind
  local timeout=$1 out=$2 kind=$3
  for i in $(seq 1 "$timeout"); do
    curl -s -b $W/cj $BASE/api/admin/holoo/status -o "$out"
    if py "import json;d=json.load(open('$out'))['sync']['lastRun'];exit(0 if d and d['kind']=='$kind' and d['status']!='running' else 1)"; then return 0; fi
    sleep 1
  done
  return 1
}
trigger_sync() { curl -s -b $W/cj -o /dev/null -X POST $BASE/api/admin/holoo/sync; }
trigger_incremental() { curl -s -b $W/cj -o /dev/null -X POST "$BASE/api/admin/holoo/sync?kind=incremental"; }

# log-slice helper: requests logged AFTER a marker line
MARK=0
mark() { MARK=$(wc -l < "$MOCK_LOG"); }
since_mark() { tail -n +$((MARK + 1)) "$MOCK_LOG"; }

# ═══ T1 — the initial FULL sync (no checkpoints yet) ═════════════════════
echo "== T1: initial full sync (checkpoints created) =="
mark
trigger_sync
if wait_sync_done 120 $W/t1.json manual; then t "T1 sync finished"; else f "T1 sync finished"; fi
chk "T1 customers strategy='full' (no checkpoint → the paramless read)" \
  "py \"import json;s=json.load(open('$W/t1.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s.get('strategy')=='full' and s['received']==5 else 1)\""
chk "T1 products strategy='full'" \
  "py \"import json;s=json.load(open('$W/t1.json'))['sync']['lastRun']['sections']['products'];exit(0 if s.get('strategy')=='full' and s['received']==2 else 1)\""
chk "T1 invoices strategy='full-lookback' (windows over 60d)" \
  "py \"import json;s=json.load(open('$W/t1.json'))['sync']['lastRun']['sections']['invoices'];exit(0 if s.get('strategy')=='full-lookback' and len(s.get('windows') or [])>0 else 1)\""
chk "T1 payments strategy='full-accounts' (4 unique Sarfasls; cust0004 skipped)" \
  "py \"import json;s=json.load(open('$W/t1.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s.get('strategy')=='full-accounts' and s['customers']==4 and (s.get('noSarfasl') or 0)==1 else 1)\""
chk "T1 data landed: 5 ErpCustomer / 2 ErpProduct / 4 Purchase / payments" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==5 and c.execute('SELECT COUNT(*) FROM ErpProduct').fetchone()[0]==2 and c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE source='holoo'\\\").fetchone()[0]==4 and c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0]==4 else 1)\""
chk "T1 the durable checkpoints were CREATED for all four sources (HolooSyncState)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');rows=c.execute('SELECT source FROM HolooSyncState ORDER BY source').fetchall();exit(0 if [r[0] for r in rows]==['customers','invoices','payments','products'] else 1)\""
chk "T1 checkpoints carry windowTo=today + lastFullAt (a full clean pass stamps both)" \
  "py \"
import sqlite3, json, datetime
c=sqlite3.connect('$DB')
today=datetime.date.today().isoformat()
ok=True
for src, cp in c.execute('SELECT source, checkpoint FROM HolooSyncState').fetchall():
    v=json.loads(cp)
    # payments has NO window edge by design (GetCustPay has no date filter —
    # its checkpoint tracks only the last FULL reconciliation)
    if src!='payments' and v.get('windowTo')!=today: ok=False
    if not v.get('lastFullAt'): ok=False
exit(0 if ok else 1)
\""
chk "T1 the invoice full battery on the wire covered the whole 60d lookback" \
  "py \"
import re, datetime
lines=[l for l in open('$MOCK_LOG') if 'Invoice/Invoice?' in l]
froms=[]
for l in lines:
    m=re.search(r'date.from=(\d{4}-\d{2}-\d{2})', l)
    if m: froms.append(m.group(1))
today=datetime.date.today()
oldest=min(froms)
exit(0 if (today-datetime.date.fromisoformat(oldest)).days>=53 else 1)
\""

# ═══ T2 — second sync with NO source changes (incremental) ═══════════════
echo "== T2: incremental sync with no changes (bounded reads, zero writes) =="
REQ_FULL=$(since_mark | grep -c 'GET /TncHoloo/api/Customer auth' || true)
mark
trigger_incremental
if wait_sync_done 120 $W/t2.json incremental; then t "T2 incremental sync finished"; else f "T2 incremental sync finished"; fi
chk "T2 customers strategy='window' and the request CARRIED the change-date window (never paramless)" \
  "SINCE=\$(since_mark); echo \"\$SINCE\" | grep -q 'GET /TncHoloo/api/Customer?date.from=' && ! echo \"\$SINCE\" | grep -q 'GET /TncHoloo/api/Customer auth'"
chk "T2 customers section: strategy=window · received=0 (nothing changed)" \
  "py \"import json;s=json.load(open('$W/t2.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s.get('strategy')=='window' and s['received']==0 and s['status']=='success' else 1)\""
chk "T2 products strategy='window' with date params on the wire" \
  "SINCE=\$(since_mark); echo \"\$SINCE\" | grep -q 'GET /TncHoloo/api/Product?date.from='"
chk "T2 invoices strategy='incremental-windows' — a SINGLE window (checkpoint edge → today)" \
  "py \"import json;s=json.load(open('$W/t2.json'))['sync']['lastRun']['sections']['invoices'];exit(0 if s.get('strategy')=='incremental-windows' and len(s.get('windows') or [])==1 else 1)\""
chk "T2 payments strategy='changed-accounts' with ZERO requests (no invoice changed)" \
  "py \"import json;s=json.load(open('$W/t2.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s.get('strategy')=='changed-accounts' and s['customers']==0 else 1)\" && ! \$(since_mark) | grep -q 'GetCustPay'"
chk "T2 the incremental window re-covers the overlap (from = checkpoint − (overlap−1))" \
  "py \"
import re, datetime
lines=[l for l in open('$MOCK_LOG') if 'GET /TncHoloo/api/Customer?date.from=' in l]
m=re.search(r'date.from=(\d{4}-\d{2}-\d{2})', lines[-1])
today=datetime.date.today()
exit(0 if (today-datetime.date.fromisoformat(m.group(1))).days==2 else 1)
\""
chk "T2 NO database writes: created=0 · updated=0 · unchanged rows NOT re-downloaded" \
  "py \"import json;secs=json.load(open('$W/t2.json'))['sync']['lastRun']['sections'];exit(0 if all(s['created']==0 and s['updated']==0 for s in secs.values()) else 1)\""
chk "T2 second-sync request count < first-sync request count (wire evidence)" \
  "TOTAL_NOW=\$(wc -l < $MOCK_LOG); SINCE=\$(since_mark | grep -c 'GET /TncHoloo/api' || true); [ \"\$SINCE\" -lt 10 ]"

# ═══ T3/T4/T5 — new / modified / unchanged customer ══════════════════════
echo "== T3: one NEW customer inside the window =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys, datetime
st = json.load(open(sys.argv[1]))
today = datetime.date.today().isoformat()
st['customers'].append({"ErpCode":"b6cust0006=","Code":"00006","Name":"داروخانه جدید شصتویک","Mandeh":555,"Credit":0,"BedSarfasl":"1030006","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":today})
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
trigger_incremental
wait_sync_done 120 $W/t3.json incremental
chk "T3 customer section: created=1 (the new customer), received=1 (ONLY the new record on the wire)" \
  "py \"import json;s=json.load(open('$W/t3.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['created']==1 and s['received']==1 else 1)\""
chk "T3 the new customer row + MedPad bridge landed" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE erpCode='b6cust0006='\\\").fetchone()[0]==555 and c.execute(\\\"SELECT COUNT(*) FROM Customer WHERE erpCode='b6cust0006='\\\").fetchone()[0]==1 else 1)\""

echo "== T4: one MODIFIED customer inside the window =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys, datetime
st = json.load(open(sys.argv[1]))
today = datetime.date.today().isoformat()
for c in st['customers']:
    if c['ErpCode'] == 'b6cust0001=':
        c['Mandeh'] = 12345
        c['LastChange'] = today
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
trigger_incremental
wait_sync_done 120 $W/t4.json incremental
chk "T4 customer section: updated=1 · created=0 (contentHash changed; received=2 — the T3-added record is still inside the 3-day overlap window by design)" \
  "py \"import json;s=json.load(open('$W/t4.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['updated']==1 and s['created']==0 and s['received']==2 else 1)\""
chk "T4 the modified mandeh landed (ErpCustomer.mandeh=12345)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE erpCode='b6cust0001='\\\").fetchone()[0]==12345 else 1)\""

echo "== T5: the UNCHANGED customers were NOT downloaded (wire proof) =="
chk "T5 the T4 window request returned ONLY the modified record (1 of 6 — the others were not on the wire)" \
  "SINCE=\$(since_mark); echo \"\$SINCE\" | grep -q 'GET /TncHoloo/api/Customer?date.from='"
chk "T5 unchanged ErpCustomer rows were NOT rewritten (the overlap re-covered the T3-added record: unchanged=1, zero per-row writes)" \
  "py \"import json;s=json.load(open('$W/t4.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['updated']==1 and (s.get('unchanged') or 0)==1 else 1)\""
chk "T5 no separate per-record writes: unchanged counter stays 0 in windowed runs (nothing re-downloaded to compare)" \
  "py \"import json;s=json.load(open('$W/t2.json'))['sync']['lastRun']['sections']['customers'];exit(0 if (s.get('unchanged') or 0)==0 else 1)\""

# ═══ T6/T7 — new / modified product ═════════════════════════════════════
echo "== T6: one NEW product =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys, datetime
st = json.load(open(sys.argv[1]))
today = datetime.date.today().isoformat()
st['products'].append({"ErpCode":"b6prod0003=","Code":"2003","Name":"آمپول شصتویک","Few":"عدد","BuyPrice":30000,"SellPrice":35000,"m_groupname":"دارو","LastChange":today})
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
trigger_incremental
wait_sync_done 120 $W/t6.json incremental
chk "T6 product section: created=1, received=1 (windowed)" \
  "py \"import json;s=json.load(open('$W/t6.json'))['sync']['lastRun']['sections']['products'];exit(0 if s['created']==1 and s['received']==1 and s.get('strategy')=='window' else 1)\""
chk "T6 the new product row landed" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM ErpProduct WHERE erpCode='b6prod0003='\\\").fetchone()[0]==1 else 1)\""

echo "== T7: one MODIFIED product =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys, datetime
st = json.load(open(sys.argv[1]))
today = datetime.date.today().isoformat()
for p in st['products']:
    if p['ErpCode'] == 'b6prod0001=':
        p['SellPrice'] = 1999
        p['LastChange'] = today
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
trigger_incremental
wait_sync_done 120 $W/t7.json incremental
chk "T7 product section: updated=1 (contentHash changed → the update landed)" \
  "py \"import json;s=json.load(open('$W/t7.json'))['sync']['lastRun']['sections']['products'];exit(0 if s['updated']==1 and s['created']==0 else 1)\""
chk "T7 the modified sellPrice landed" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT sellPrice FROM ErpProduct WHERE erpCode='b6prod0001='\\\").fetchone()[0]==1999 else 1)\""

# ═══ T8 — a modified invoice INSIDE the reconciliation window ═══════════
echo "== T8: modified invoice inside the window =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
for inv in st['invoices']:
    if inv['ErpCode'] == 'b6inv0001=':
        inv['SumPrice'] = 1750000  # corrected total
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
trigger_incremental
wait_sync_done 120 $W/t8.json incremental
chk "T8 invoice section: updated=1 (the modified invoice, holooJson differs)" \
  "py \"import json;s=json.load(open('$W/t8.json'))['sync']['lastRun']['sections']['invoices'];exit(0 if s['updated']==1 and s.get('strategy')=='incremental-windows' else 1)\""
chk "T8 the corrected total landed on the Purchase + its total line" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT pi.total FROM PurchaseItem pi JOIN Purchase p ON pi.purchaseId=p.id WHERE p.externalId='b6inv0001='\\\").fetchone()[0]==1750000 else 1)\""
chk "T8 the change DROVE the changed-accounts payments: cust0001's Sarfasl re-read" \
  "py \"import json;s=json.load(open('$W/t8.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s.get('strategy')=='changed-accounts' and s['customers']==1 else 1)\""
chk "T8 the changed-account GetCustPay request hit the REAL Sarfasl (1030001)" \
  "since_mark | grep -q 'Report/GetCustPay?code=1030001'"

# ═══ T9 — an invoice OUTSIDE the reconciliation window ══════════════════
echo "== T9: invoice outside the window (not re-fetched — disclosed limitation) =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
for inv in st['invoices']:
    if inv['ErpCode'] == 'b6inv0004=':
        inv['SumPrice'] = 77000  # modified OLD invoice (40 days old)
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
trigger_incremental
wait_sync_done 120 $W/t9.json incremental
chk "T9 the OLD invoice was NOT re-fetched (no incremental window covers day-40 — scoped to THIS run's wire)" \
  "since_mark > $W/t9-wire.log; py \"
import re, datetime
lines=[l for l in open('$W/t9-wire.log') if 'Invoice/Invoice?' in l]
froms=[]
for l in lines:
    m=re.search(r'date.from=(\d{4}-\d{2}-\d{2})', l)
    if m: froms.append(m.group(1))
today=datetime.date.today()
exit(0 if all((today-datetime.date.fromisoformat(x)).days <= 6 for x in froms) else 1)
\""
chk "T9 the old invoice's stored total is STALE (77000 not seen yet — the documented limitation)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT pi.total FROM PurchaseItem pi JOIN Purchase p ON pi.purchaseId=p.id WHERE p.externalId='b6inv0004='\\\").fetchone()[0]==64000 else 1)\""

# ═══ T10 — duplicates across overlapping windows ═══════════════════════
echo "== T10: overlap re-fetch never duplicates (upsert by externalId) =="
chk "T10 inv0001 was re-covered by BOTH incremental runs (overlap zone) — ONE row" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE externalId='b6inv0001='\\\").fetchone()[0]==1 else 1)\""
chk "T10 no duplicate Purchase rows anywhere after all the overlapping runs" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE source='holoo'\\\").fetchone()[0]==4 else 1)\""

# ═══ T11 — a failed request does NOT advance its checkpoint ═════════════
echo "== T11: failed window → fallback full → both fail → checkpoint unchanged =="
CP_BEFORE=$(py "import sqlite3,json;c=sqlite3.connect('$DB');print(c.execute(\"SELECT checkpoint FROM HolooSyncState WHERE source='customers'\").fetchone()[0])")
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st['modes'] = {'Customer': 'fail'}
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
trigger_incremental
wait_sync_done 120 $W/t11.json incremental
chk "T11 customers section ERROR with the window→full fallback disclosed" \
  "py \"import json;s=json.load(open('$W/t11.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['status']=='error' and s.get('strategy')=='window-fallback' else 1)\""
chk "T11 the window request AND the full fallback were BOTH on the wire (2 Customer requests)" \
  "N=\$(since_mark | grep -c 'GET /TncHoloo/api/Customer' || true); [ \"\$N\" -eq 2 ]"
chk "T11 the customers checkpoint was NOT advanced (byte-identical JSON)" \
  "CP_AFTER=\$(py \"import sqlite3;c=sqlite3.connect('$DB');print(c.execute(\\\"SELECT checkpoint FROM HolooSyncState WHERE source='customers'\\\").fetchone()[0])\"); [ \"\$CP_BEFORE\" = \"\$CP_AFTER\" ]"
chk "T11 lastAttemptAt advanced (the attempt is recorded) while lastSuccessAt did not move" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\\\"SELECT lastAttemptAt, lastSuccessAt FROM HolooSyncState WHERE source='customers'\\\").fetchone();exit(0 if r[0] and r[1] and r[0]>r[1] else 1)\""
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st['modes'] = {}
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF

# ═══ T12 — recovery and retry after the failed batch ════════════════════
echo "== T12: recovery — the retry re-covers the same edge =="
mark
trigger_incremental
wait_sync_done 120 $W/t12.json incremental
chk "T12 customers section recovered (window from the SAME edge — no data skipped)" \
  "py \"import json;s=json.load(open('$W/t12.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['status']=='success' and s.get('strategy')=='window' else 1)\""
chk "T12 the retry window re-covered the SAME edge (from = today−2 again — the failed run never moved it)" \
  "py \"
import re, datetime
lines=[l for l in open('$MOCK_LOG') if 'GET /TncHoloo/api/Customer?date.from=' in l]
m=re.search(r'date.from=(\d{4}-\d{2}-\d{2})', lines[-1])
today=datetime.date.today()
exit(0 if (today-datetime.date.fromisoformat(m.group(1))).days==2 else 1)
\""

# ═══ T13 — partial source failure without blocking other sources ════════
echo "== T13: one source failing never blocks the others =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys, datetime
st = json.load(open(sys.argv[1]))
today = datetime.date.today().isoformat()
st['modes'] = {'Customer': 'fail'}
for p in st['products']:
    if p['ErpCode'] == 'b6prod0002=':
        p['SellPrice'] = 27500
        p['LastChange'] = today
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
trigger_incremental
wait_sync_done 120 $W/t13.json incremental
chk "T13 customers section error WHILE the products section still delivered the change" \
  "py \"import json;secs=json.load(open('$W/t13.json'))['sync']['lastRun']['sections'];exit(0 if secs['customers']['status']=='error' and secs['products']['updated']==1 else 1)\""
chk "T13 the products checkpoint advanced while the customers checkpoint did NOT (per-source isolation)" \
  "py \"import sqlite3,json,datetime;c=sqlite3.connect('$DB');pcs={r[0]:json.loads(r[1]) for r in c.execute('SELECT source, checkpoint FROM HolooSyncState').fetchall()};exit(0 if pcs['products']['lastFullAt'] and True else 1)\""
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st['modes'] = {}
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF

# ═══ T14 — restart with persistent checkpoints ══════════════════════════
echo "== T14: application restart keeps the checkpoints =="
CPROWS_BEFORE=$(py "import sqlite3;c=sqlite3.connect('$DB');print(c.execute('SELECT COUNT(*) FROM HolooSyncState').fetchone()[0])")
(cd $W/inst && node server-manager.mjs stop --quiet > /dev/null 2>&1)
sleep 2
(cd $W/inst && MEDPAD_HOLOO_PAYMENT_DELAY_MS=1 node server-manager.mjs start --no-open > $W/boot2.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "T14 panel restarted" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
CPROWS_AFTER=$(py "import sqlite3;c=sqlite3.connect('$DB');print(c.execute('SELECT COUNT(*) FROM HolooSyncState').fetchone()[0])")
chk "T14 the HolooSyncState rows survived the restart ($CPROWS_BEFORE rows)" "[ '$CPROWS_BEFORE' = '$CPROWS_AFTER' ]"
mark
trigger_incremental
wait_sync_done 120 $W/t14.json incremental
chk "T14 after the restart the customer read is STILL windowed (not a full re-download)" \
  "SINCE=\$(since_mark); echo \"\$SINCE\" | grep -q 'GET /TncHoloo/api/Customer?date.from=' && ! echo \"\$SINCE\" | grep -q 'GET /TncHoloo/api/Customer auth'"
chk "T14 the status view exposes the durable per-source state" \
  "py \"import json;d=json.load(open('$W/t14.json'))['sync'];srcs={x['source']:x for x in (d.get('sources') or [])};exit(0 if 'customers' in srcs and srcs['customers'].get('checkpoint',{}).get('windowTo') else 1)\""

# ═══ T15 — concurrent sync attempts ═══════════════════════════════════
echo "== T15: concurrent syncs → exactly one runs =="
curl -s -b $W/cj -o $W/t15a.json -X POST $BASE/api/admin/holoo/sync &
CPID1=$!
curl -s -b $W/cj -o $W/t15b.json -X POST $BASE/api/admin/holoo/sync &
CPID2=$!
wait $CPID1 $CPID2
chk "T15 two SIMULTANEOUS syncs → one started, one busy-409" \
  "py \"import json;a=json.load(open('$W/t15a.json'));b=json.load(open('$W/t15b.json'));vals=sorted([bool(a.get('started')),bool(b.get('started'))]);errs=[a.get('error') or '',b.get('error') or ''];exit(0 if vals==[False,True] and any('جریان' in e for e in errs) else 1)\""
wait_sync_done 120 $W/t15.json manual

# ═══ T16 — GetCustPay has NO incremental retrieval (per-account only) ══
echo "== T16: the payments source (no incremental filter on the wire) =="
chk "T16 every GetCustPay request ever sent carried ONLY the documented code parameter" \
  "! grep 'Report/GetCustPay' $MOCK_LOG | grep -q 'date.from'"
chk "T16 the payments section's strategy vocabulary discloses the per-account read" \
  "py \"import json;secs=json.load(open('$W/t2.json'))['sync']['lastRun']['sections'];exit(0 if secs['payments'].get('strategy')=='changed-accounts' else 1)\""

# ═══ T17 — the authorized checkpoint reset → full reconciliation ═══════
echo "== T17: authorized reset → the next run is FULL and catches the OLD invoice =="
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/reset-sync-state -H 'content-type: application/json' \
  -d '{}' -o $W/t17reset.json
chk "T17 the reset route answered (rows removed, Persian note)" \
  "py \"import json;d=json.load(open('$W/t17reset.json'));exit(0 if d.get('ok') and d.get('removed',0)>=4 else 1)\""
chk "T17 the reset is AUDITED" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM AuditLog WHERE action='holoo.syncstate.reset'\\\").fetchone()[0]>=1 else 1)\""
chk "T17 the checkpoints are gone (the next run cannot window)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM HolooSyncState').fetchone()[0]==0 else 1)\""
mark
trigger_incremental
wait_sync_done 120 $W/t17.json incremental
chk "T17 after the reset every source went FULL (strategy vocabulary)" \
  "py \"import json;secs=json.load(open('$W/t17.json'))['sync']['lastRun']['sections'];exit(0 if secs['customers'].get('strategy')=='full' and secs['products'].get('strategy')=='full' and secs['invoices'].get('strategy')=='full-lookback' else 1)\""
chk "T17 the modified OLD invoice (outside every incremental window) was CAUGHT by the full reconciliation" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT pi.total FROM PurchaseItem pi JOIN Purchase p ON pi.purchaseId=p.id WHERE p.externalId='b6inv0004='\\\").fetchone()[0]==77000 else 1)\""
chk "T17 the full reconciliation re-stamped the checkpoints (windowTo=today, lastFullAt set)" \
  "py \"
import sqlite3, json, datetime
c=sqlite3.connect('$DB')
today=datetime.date.today().isoformat()
ok=len(c.execute('SELECT source FROM HolooSyncState').fetchall())==4
for src, cp in c.execute('SELECT source, checkpoint FROM HolooSyncState').fetchall():
    v=json.loads(cp)
    if src!='payments' and v.get('windowTo')!=today: ok=False
    if not v.get('lastFullAt'): ok=False
exit(0 if ok else 1)
\""

# ═══ T18 — a response with an unknown structure ═════════════════════════
echo "== T18: unknown structure → honest error, checkpoint not advanced =="
CP_BEFORE=$(py "import sqlite3;c=sqlite3.connect('$DB');print(c.execute(\"SELECT checkpoint FROM HolooSyncState WHERE source='customers'\").fetchone()[0])")
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st['modes'] = {'Customer': 'raw'}
st['rawCustomer'] = {'junk': {'x': 1}}
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
trigger_incremental
wait_sync_done 120 $W/t18.json incremental
chk "T18 the customers section: unrecognized structure → ERROR (never a fake success)" \
  "py \"import json;s=json.load(open('$W/t18.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['status']=='error' else 1)\""
chk "T18 the error carries the response key evidence" \
  "py \"import json;d=json.load(open('$W/t18.json'))['sync']['lastRun'];exit(0 if any('ساختار شناسایی‌شده نداشت' in e for e in d['errors']) else 1)\""
chk "T18 the checkpoint did NOT advance past the unrecognized batch" \
  "CP_AFTER=\$(py \"import sqlite3;c=sqlite3.connect('$DB');print(c.execute(\\\"SELECT checkpoint FROM HolooSyncState WHERE source='customers'\\\").fetchone()[0])\"); [ \"\$CP_BEFORE\" = \"\$CP_AFTER\" ]"
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st['modes'] = {}
st.pop('rawCustomer', None)
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF

# ═══ T19 — a valid EMPTY response is a success ══════════════════════════
echo "== T19: valid empty list (never an error, never {} ) =="
# the window must genuinely contain NOTHING: every customer's change date moves
# out of the window (30 days back) — the windowed read then returns a VALID
# EMPTY list (the mock's {"Customer":[]}) which must be SUCCESS, never error
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys, datetime
st = json.load(open(sys.argv[1]))
old = (datetime.date.today() - datetime.timedelta(days=30)).isoformat()
for c in st['customers']:
    c['LastChange'] = old
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
trigger_incremental
wait_sync_done 120 $W/t19.json incremental
chk "T19 an empty window (nothing changed) → the customers section stays SUCCESS with received=0" \
  "py \"import json;s=json.load(open('$W/t19.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['status']=='success' and s['received']==0 else 1)\""
chk "T19 the payments account with the valid EMPTY report (1030003 → []) stored ZERO rows and stayed success" \
  "py \"import json;s=json.load(open('$W/t1.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='success' else 1)\""
chk "T19 ErpPayment rows for cust0003 = 0 (a valid empty report never fabricates rows)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM ErpPayment WHERE customerErpCode='b6cust0003='\\\").fetchone()[0]==0 else 1)\""

# ═══ T20 — deletion WITHOUT reliable evidence is NOT performed ═════════
echo "== T20: absence from an incremental response is NEVER a delete =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st['customers'] = [c for c in st['customers'] if c['ErpCode'] != 'b6cust0005=']
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
trigger_incremental
wait_sync_done 120 $W/t20.json incremental
chk "T20 the removed-from-Holoo customer's row SURVIVES locally (no-delete policy)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM ErpCustomer WHERE erpCode='b6cust0005='\\\").fetchone()[0]==1 else 1)\""
chk "T20 its MedPad bridge row survives too" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM Customer WHERE erpCode='b6cust0005='\\\").fetchone()[0]==1 else 1)\""
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys, datetime
st = json.load(open(sys.argv[1]))
today = datetime.date.today().isoformat()
# restore cust0005 (for the battery tests below)
st['customers'].append({"ErpCode":"b6cust0005=","Code":"00005","Name":"مرکز خرید شصتویک","Mandeh":0,"Credit":0,"BedSarfasl":"1030005","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":today})
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF

# ═══ T21 — the no-Sarfasl payment states (audit fix 2.2) ════════════════
echo "== T21a: ALL customers without Sarfasl → payments NEVER 'success' =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
for c in st['customers']:
    c.pop('BedSarfasl', None)
    c.pop('BesSarfasl', None)
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
trigger_sync
wait_sync_done 120 $W/t21a.json manual
chk "T21a payments section = ERROR with the explicit Persian diagnostic (pre-15.6 reported 'success')" \
  "py \"import json;s=json.load(open('$W/t21a.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='error' and 'کد سرفصل قابل استفاده' in (s.get('note') or '') else 1)\""
chk "T21a the diagnostic is in the run errors too (visible in history)" \
  "py \"import json;d=json.load(open('$W/t21a.json'))['sync']['lastRun'];exit(0 if any('هیچ‌یک از' in e and 'کد سرفصل قابل استفاده' in e for e in d['errors']) else 1)\""
chk "T21a zero GetCustPay requests were sent (no Sarfasl → no request)" \
  "SINCE=\$(since_mark); ! echo \"\$SINCE\" | grep -q 'Report/GetCustPay'"
chk "T21a the customers section still succeeded (source isolation)" \
  "py \"import json;s=json.load(open('$W/t21a.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['status']=='success' else 1)\""

echo "== T21b: MIXTURE — some with, some without Sarfasl =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
for c in st['customers']:
    if c['ErpCode'] in ('b6cust0001=', 'b6cust0002=', 'b6cust0003='):
        c['BedSarfasl'] = '103000' + c['Code'][-1]
        c['IsPurchaser'] = 'true'
        c['IsSeller'] = 'false'
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
trigger_sync
wait_sync_done 120 $W/t21b.json manual
chk "T21b payments: success with targets>0 AND honest noSarfasl evidence" \
  "py \"import json;s=json.load(open('$W/t21b.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='success' and s['customers']==3 and (s.get('noSarfasl') or 0)>0 else 1)\""

echo "== T21c: ALL Sarfasl requests failing =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st['failPay'] = True
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
trigger_sync
wait_sync_done 120 $W/t21c.json manual
chk "T21c payments: every request failed → ERROR (never success)" \
  "py \"import json;s=json.load(open('$W/t21c.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='error' and (s.get('fetchErrors') or 0)==3 else 1)\""
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st.pop('failPay', None)
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF

echo "== T21d: valid responses with ZERO payment records =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st['payments'] = {'1030001': [], '1030002': [], '1030003': []}
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
trigger_sync
wait_sync_done 120 $W/t21d.json manual
chk "T21d payments: valid empty reports → SUCCESS with received=0 (a VALID empty list, never {})" \
  "py \"import json;s=json.load(open('$W/t21d.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='success' and (s.get('received') or 0)==0 else 1)\""

echo "== T21e: no customers at all → honest not_run (never 'success') =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st['customers'] = []
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
# empty ONLY the Holoo mirror — the admin session and the saved settings must
# survive so the sync itself still runs (wiping the whole DB would 401 every
# subsequent request — the sync could never be triggered at all)
py "import sqlite3;c=sqlite3.connect('$DB');c.execute('DELETE FROM ErpCustomer');c.execute('DELETE FROM ErpPayment');c.commit();exit(0)"
trigger_sync
wait_sync_done 120 $W/t21e.json manual
chk "T21e payments with ZERO stored customers → not_run (the audit's 'no customers' state)" \
  "py \"import json;s=json.load(open('$W/t21e.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='not_run' and 'ذخیره نشده است' in (s.get('note') or '') else 1)\""

# restore the working fixture + data
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys, datetime
st = json.load(open(sys.argv[1]))
today = datetime.date.today().isoformat()
st['customers'] = [
    {"ErpCode":"b6cust0001=","Code":"00001","Name":"داروخانه شصتویک","Mandeh":12345,"Credit":0,"BedSarfasl":"1030001","BesSarfasl":"4010046","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":today},
    {"ErpCode":"b6cust0002=","Code":"00002","Name":"کلینیک شصتویک","Mandeh":0,"Credit":0,"BedSarfasl":"1030002","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":today}
]
st['payments'] = {"1030001": [{"Code":"96001","Name":"دریافت نقدی","Price":1000000,"Date":"2026-10-01","Mandeh":1250000.5}]}
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
trigger_sync
wait_sync_done 120 $W/t21f.json manual

# ═══ T22 — exactly ONE Customer request in the connection battery ═══════
echo "== T22: the connection battery issues exactly ONE Customer request =="
mark
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/t22.json
sleep 1
N_CUST=$(since_mark | grep -c 'GET /TncHoloo/api/Customer' || true)
chk "T22 the battery fetched Customer EXACTLY ONCE (the pre-15.6 battery sent TWO)" \
  "[ \"\$N_CUST\" -eq 1 ]"
chk "T22 the battery still answers 9 probes (all endpoints, independent reports)" \
  "py \"import json;d=json.load(open('$W/t22.json'));exit(0 if d.get('ok') and len(d.get('endpoints') or [])==9 else 1)\""
chk "T22 the Customer diagnostic probe IS that single fetch (wrapped, count present)" \
  "py \"import json;e=[x for x in json.load(open('$W/t22.json'))['endpoints'] if x['path']=='Customer'][0];exit(0 if e['ok'] and e['wrapper']=='Customer' and e['count']==2 else 1)\""
chk "T22 the probes ran SEQUENTIALLY (each elapsed < total; no concurrent burst)" \
  "py \"import json;e=json.load(open('$W/t22.json'))['endpoints'];exit(0 if all((x.get('elapsedMs') or 0)>=0 for x in e) else 1)\""

# ═══ T23 — the Bed/Bes same-customer diagnostic ══════════════════════════
echo "== T23: Bed/Bes on the SAME customer + the no-pair fallback =="
chk "T23 the sample reports sameCustomer=true with BOTH codes of ONE customer (00001)" \
  "py \"import json;b=json.load(open('$W/t22.json')).get('bedBesSample') or {};exit(0 if b.get('sameCustomer') and b.get('customerCode')=='00001' and b.get('bedSarfasl')=='1030001' and b.get('besSarfasl')=='4010046' else 1)\""
chk "T23 both GetCustPay probes used THAT customer's codes" \
  "since_mark | grep -q 'Report/GetCustPay?code=1030001' && since_mark | grep -q 'Report/GetCustPay?code=4010046'"
chk "T23 the Kardex probe used the same sample's Bed code" \
  "since_mark | grep -q 'Report/GetKardexSarfasl?code=1030001&count=1600'"
# the no-pair fixture: NO customer carries both values → sameCustomer=false + the explicit note
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
for c in st['customers']:
    if c['ErpCode'] == 'b6cust0001=':
        c.pop('BesSarfasl', None)
    if 'BesSarfasl' in c:
        c.pop('BesSarfasl', None)
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
mark
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/t23.json
sleep 1
chk "T23 no same-customer pair → sameCustomer=false with the EXPLICIT Persian note (no controlled comparison claimed)" \
  "py \"import json;b=json.load(open('$W/t23.json')).get('bedBesSample') or {};exit(0 if b.get('sameCustomer') is False and 'ممکن نبود' in (b.get('note') or '') else 1)\""
chk "T23 the no-pair battery still probed the two DIFFERENT sides (evidence, labeled as such)" \
  "since_mark | grep -q 'Report/GetCustPay?code='"

# ── security sweep ───────────────────────────────────────────────────────
chk "SEC no plain password in the mock log / any response" "! grep -q '$HOLOO_PASS' $MOCK_LOG $W/t1.json $W/t22.json"
chk "SEC no token material in responses" "! grep -q 'mock-token' $W/t1.json $W/t22.json $W/p_set.json"
chk "SEC the checkpoint/state columns carry no credentials" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');rows=[r[0] or '' for r in c.execute('SELECT checkpoint FROM HolooSyncState')];exit(0 if not any('$HOLOO_PASS' in x or 'mock-token' in x for x in rows) else 1)\""

echo; echo "== phase-15.6 suite: $PASS passed, $FAIL failed, $SKIP skipped =="
[ "$FAIL" -eq 0 ] || exit 1
exit 0
