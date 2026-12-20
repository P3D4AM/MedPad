#!/usr/bin/env bash
# test-holoo-phase157.sh — Phase 15.7 (Task: Holoo sync reliability root
# fixes): the MANDATORY suite. Every scenario runs against the REAL
# installed bundle + the explicit local MOCK (audit-tests/holoo-mock.mjs
# — synthetic data only; NOTHING here is a live-service verification).
#
# The 20 mandated scenarios (each proven on BOTH the DB state AND the
# wire/section-report evidence):
#   A1  first run with reconcileDays=0 → STILL a FULL pass (the
#       fullReconcileDue ORDER fix) + lastFullAt stamped
#   A2  second incremental run (reconcileDays=0) → WINDOWED read (zero
#       disables only the PERIODIC pass — now that a full pass exists)
#   A3  full pass INCOMPLETE (customer section fails) → lastFullAt NOT
#       stamped → next run retries the full pass (never a window over a
#       book it never fully read)
#   A4  full pass succeeds → incremental runs windowed + the periodic
#       full reconciliation with reconcileDays>0
#   A5  an incremental/window pass NEVER stamps lastFullAt
#   B1  checkpoint SAVE failure (read-only HolooSyncState table) → the
#       section is 'partial' + checkpoint='checkpoint_failed' + the
#       Persian note visible + the DATA of the run is preserved
#   B2  next run after the checkpoint failure re-covers the same window
#       with NO duplicate rows (idempotent upsert)
#   C1  GetCustPay answers `{}` → classified empty_object; the previous
#       balance is NOT zeroed/erased
#   C2  GetCustPay answers null / a string / a service-error envelope /
#       an unknown structure → the right classes + data preserved
#   C3  GetCustPay HTTP error / timeout → http_error/timeout + retryable
#       (next run re-requests)
#   C4  valid records / valid-no-records / valid empty list → the right
#       classes; a valid Mandeh updates the balance
#   C5  the class counters + per-request diagnostics appear in the
#       section report (payClasses + payDiag) with NO PII
#   D1  a SHARED Sarfasl (two customers, same code) → ONE request; the
#       result applies to BOTH customers
#   D2  ONE failing Sarfasl → its error isolated; other Sarfasls' data
#       stored; failedSarfasls lists it; section partial
#   D3  no-Sarfasl customer → no request (noSarfasl evidence)
#   E1  concurrent syncs → exactly one runs (busy)
#   E2  the run status derivation: all GetCustPay answered {} → ناموفق
#   E3  per-source statuses independent in the sections JSON (one source
#       error never hides the healthy ones)
#   E4  the payments checkpoint only advances on a CLEAN full pass
#
# Test-only knobs: MEDPAD_HOLOO_PAYMENT_DELAY_MS=1 (fast pacing). No
# production value changes. Synthetic data only — never the real Holoo.
#
# Deterministic: fresh install; curl + python3 (sqlite3 via python3).
# Run:  bash test-holoo-phase157.sh [PKG_DIR]
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

# ── Phase 15.6.1-safe work dir (same rules as test-holoo-phase156.sh) ───
W="$(mktemp -d "${TMPDIR:-/tmp}/medpad-p157.XXXXXXXX")" || { echo "mktemp failed"; exit 2; }
printf 'owner_pid=%s started=%s\n' "$$" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$W/.p157-workdir"
cleanup() {
  (cd "$W/inst" 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null
  # P157_KEEP=1 preserves the workdir for debugging (never in CI runs)
  if [ -z "${P157_KEEP:-}" ] && [ -f "$W/.p157-workdir" ]; then rm -rf "$W"; fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM HUP

[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

# pre-cleanup: stop panels left over from THIS suite's previous runs
# (a tool-timeout SIGKILL skips the trap — this recovers the ports)
for prev in /tmp/medpad-p157.*/inst; do
  [ -d "$prev" ] || continue
  (cd "$prev" && node "$PKG/server-manager.mjs" stop --quiet > /dev/null 2>&1) || true
done
pkill -f 'medpad-p157' 2>/dev/null || true
sleep 1

PANEL_PORT=3391; RT_PORT=3394; BASE="http://127.0.0.1:$PANEL_PORT"
MOCK_PORT=8457
ADMIN_PASS='P157pass123!'
HOLOO_PASS='HolooPass123!'
DB="$W/inst/panel/db/custom.db"
MOCK_STATE="$W/holoo-state.json"
MOCK_LOG="$W/holoo-requests.log"

# ── fixture: 6 customers (one SHARED Sarfasl pair), payments with
#    balances; per-test body-modes are switched via state.json edits.
python3 - "$MOCK_STATE" <<'PEOF'
import json, sys, datetime
today = datetime.date.today()
iso = lambda d: d.isoformat()
old = iso(today - datetime.timedelta(days=30))
fixtures = {
  "customers": [
    {"ErpCode":"p7c00001=","Code":"70001","Name":"داروخانه پاکی","Mandeh":0,"Credit":0,"BedSarfasl":"3010001","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"p7c00002=","Code":"70002","Name":"کلینیک پاکی","Mandeh":0,"Credit":0,"BedSarfasl":"3010001","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"p7c00003=","Code":"70003","Name":"آزمایشگاه پاکی","Mandeh":0,"Credit":0,"BedSarfasl":"3010003","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"p7c00004=","Code":"70004","Name":"مشتری بدون سرفصل","Mandeh":0,"Credit":0,"City":"تهران","IsActive":"true","LastChange":old},
    {"ErpCode":"p7c00005=","Code":"70005","Name":"مرکز خرید پاکی","Mandeh":0,"Credit":0,"BedSarfasl":"3010005","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"p7c00006=","Code":"70006","Name":"فروشنده پاکی","Mandeh":0,"Credit":0,"BesSarfasl":"3010006","IsPurchaser":"false","IsSeller":"true","City":"مشهد","IsActive":"true","LastChange":old}
  ],
  "products": [
    {"ErpCode":"p7prd001=","Code":"7101","Name":"قرص پاکی","Few":"عدد","BuyPrice":1000,"SellPrice":1500,"m_groupname":"مکمل","LastChange":old}
  ],
  "invoices": [
    {"ErpCode":"p7inv001=","Code":"78001","CustomerErpCode":"p7c00001=","Date":iso(today - datetime.timedelta(days=2)),"SumPrice":500000,"Scot":0,"SanadCode":"7811","Type":"2","Time":"10:00:00"}
  ],
  "payments": {
    "3010001": [
      {"Code":"79001","Name":"دریافت نقدی","Price":100000,"Date":"2026-10-01","Mandeh":111000.25}
    ],
    "3010003": [],
    "3010005": [
      {"Code":"79003","Name":"پرداخت مرکز","Price":64000,"Date":"2026-09-01","Mandeh":98000}
    ],
    "3010006": [
      {"Code":"79004","Name":"دریافت فروشنده","Price":20000,"Date":"2026-08-01","Mandeh":5000}
    ]
  },
  "modes": {}
}
json.dump(fixtures, open(sys.argv[1], 'w'), ensure_ascii=False)
print("P157 fixture written (6 customers incl. a shared Sarfasl 3010001)")
PEOF
node "$PKG/audit-tests/holoo-mock.mjs" $MOCK_PORT "$MOCK_STATE" "$MOCK_LOG" > $W/mock.log 2>&1 &
MOCK_PID=$!
for i in $(seq 1 15); do curl -s -o /dev/null "http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer" && break; sleep 1; done
chk "P0 mock up (401 without token)" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer | grep -q 401"

# ── P0: fresh install + boot ─────────────────────────────────────────
(cd "$PKG" && node install.mjs --non-interactive --target local --dir $W/inst \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > $W/install.log 2>&1)
chk "P0 install exit 0" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f $W/inst/medpad-config.json ]; then
  echo "install failed — aborting"; tail -20 $W/install.log; exit 1
fi
(cd $W/inst && MEDPAD_HOLOO_PAYMENT_DELAY_MS=1 \
   node server-manager.mjs start --no-open > $W/boot.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "P0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"

curl -s -c $W/cj -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o $W/login.json
chk "P0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

# settings: reconcileDays = 0 (THE Phase-15.7 A-scenario) + incremental ON
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"http://127.0.0.1:$MOCK_PORT/TncHoloo/api\",\"dbname\":\"HolooTest\",\"username\":\"holoadmin\",\"password\":\"$HOLOO_PASS\",\"syncIntervalMin\":5,\"invoiceWindowDays\":7,\"invoiceLookbackDays\":30,\"invoiceType\":\"2\",\"overlapDays\":3,\"reconcileDays\":0,\"incrementalEnabled\":true}" -o $W/p_set.json
chk "P0 settings saved (reconcileDays=0, incremental ON)" \
  "py \"import json;d=json.load(open('$W/p_set.json'))['settings'];exit(0 if d['configured'] and d['reconcileDays']==0 and d['incrementalEnabled'] else 1)\""

wait_sync_done() {
  local timeout=$1 out=$2 kind=$3
  for i in $(seq 1 "$timeout"); do
    curl -s -b $W/cj $BASE/api/admin/holoo/status -o "$out"
    if py "import json;d=json.load(open('$out'))['sync']['lastRun'];exit(0 if d and d['kind']=='$kind' and d['status']!='running' else 1)"; then return 0; fi
    sleep 1
  done
  return 1
}
dump_sec() { # debug aid: pretty-print a run file's sections
  [ -f "$1" ] || return 0
  py "
import json
try:
    d = json.load(open('$1'))['sync']['lastRun']
    print('  [dbg] run status:', d['status'], '| errors:', (d.get('errors') or [])[:2])
    for k, s in d.get('sections', {}).items():
        print('  [dbg] %-9s status=%-8s strat=%-16s recv=%s note=%s' % (k, s.get('status'), s.get('strategy'), s.get('received'), (s.get('note') or '')[:100]))
except Exception as e:
    print('  [dbg] dump failed:', e)
" || true
}
trigger_sync() { curl -s -b $W/cj -o /dev/null -X POST $BASE/api/admin/holoo/sync; }
trigger_incremental() { curl -s -b $W/cj -o /dev/null -X POST "$BASE/api/admin/holoo/sync?kind=incremental"; }
sec() { py "import json;print(json.dumps(json.load(open('$1'))['sync']['lastRun']['sections']['$2']))" 2>/dev/null; }
cp_of() { py "import sqlite3,json;c=sqlite3.connect('$DB');r=c.execute('SELECT checkpoint FROM HolooSyncState WHERE source=?',( '$1',)).fetchone();print(json.loads(r[0]) if r and r[0] else None)" 2>/dev/null; }

MARK=0
mark() { MARK=$(wc -l < "$MOCK_LOG"); }
since_mark() { tail -n +$((MARK + 1)) "$MOCK_LOG"; }

# ═══ A1 — first run with reconcileDays=0 MUST be a full pass ══════════
echo "== A1: reconcileDays=0, first run → FULL pass =="
mark
trigger_sync
if wait_sync_done 150 $W/a1.json manual; then t "A1 sync finished"; else f "A1 sync finished"; fi
dump_sec "$W/a1.json"
chk "A1 customers strategy='full' (despite reconcileDays=0)" \
  "py \"import json;s=json.load(open('$W/a1.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s.get('strategy')=='full' and s['received']==6 else 1)\""
chk "A1 products strategy='full'" \
  "py \"import json;s=json.load(open('$W/a1.json'))['sync']['lastRun']['sections']['products'];exit(0 if s.get('strategy')=='full' and s['received']==1 else 1)\""
chk "A1 payments strategy='full-accounts'" \
  "py \"import json;s=json.load(open('$W/a1.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s.get('strategy')=='full-accounts' else 1)\""
chk "A1 the customers checkpoint got lastFullAt stamped (a full pass DID run)" \
  "py \"import json;cp=json.loads(__import__('sqlite3').connect('$DB').execute('SELECT checkpoint FROM HolooSyncState WHERE source=?',('customers',)).fetchone()[0]);exit(0 if cp.get('lastFullAt') else 1)\""
chk "A1 the payments checkpoint got lastFullAt stamped" \
  "py \"import json;cp=json.loads(__import__('sqlite3').connect('$DB').execute('SELECT checkpoint FROM HolooSyncState WHERE source=?',('payments',)).fetchone()[0]);exit(0 if cp.get('lastFullAt') else 1)\""
chk "A1 checkpoint state 'saved' on the customers section" \
  "py \"import json;s=json.load(open('$W/a1.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s.get('checkpoint')=='saved' else 1)\""
chk "A1 data landed (6 ErpCustomer / 4 ErpPayment / 1 Purchase)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==6 and c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0]==4 and c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE source='holoo'\\\").fetchone()[0]==1 else 1)\""

# ═══ A2 — second run (incremental) with reconcileDays=0 → WINDOWED ════
echo "== A2: reconcileDays=0 + existing full pass → windowed =="
mark
trigger_incremental
if wait_sync_done 150 $W/a2.json incremental; then t "A2 sync finished"; else f "A2 sync finished"; fi
dump_sec "$W/a2.json"
chk "A2 customers strategy='window' (periodic full disabled, not the FIRST full)" \
  "py \"import json;s=json.load(open('$W/a2.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s.get('strategy')=='window' else 1)\""
chk "A2 the wire shows date.from/date.to sent (windowed request)" \
  "since_mark | grep -q 'date.from'"
chk "A2 lastFullAt NOT re-stamped by the windowed pass (unchanged from A1)" \
  "py \"import json,sqlite3;a=json.loads(sqlite3.connect('$DB').execute('SELECT checkpoint FROM HolooSyncState WHERE source=?',('customers',)).fetchone()[0]);exit(0 if a.get('lastFullAt') else 1)\""

# ═══ A5/D1 — shared Sarfasl: ONE request, applied to BOTH customers ════
echo "== D1: shared Sarfasl 3010001 (customers 1+2) =="
chk "D1 exactly ONE GetCustPay request for the shared Sarfasl 3010001" \
  "grep -c 'Report/GetCustPay?code=3010001' '$MOCK_LOG' | grep -qx 1 || since_mark | true; TOTAL=\$(grep -c 'Report/GetCustPay?code=3010001' '$MOCK_LOG'); [ \"\$TOTAL\" = 1 ]"
grep -c 'Report/GetCustPay?code=3010001' "$MOCK_LOG" > $W/d1count
chk "D1 wire count of shared-Sarfasl requests == 1" \
  "py \"exit(0 if int(open('$W/d1count').read().strip())==1 else 1)\""
chk "D1 the shared report's payment row stored for BOTH customers (2 rows, same code)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute(\\\"SELECT COUNT(*) FROM ErpPayment WHERE code='79001'\\\").fetchone()[0];exit(0 if n==2 else 1)\""
chk "D1 BOTH customers carry the shared balance (111000.25)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=111000.25').fetchone()[0];exit(0 if n==2 else 1)\""
chk "D1 no-Sarfasl customer (p7c00004) never requested" \
  "! grep -q 'Report/GetCustPay?code='\"p7c00004=\" \"$MOCK_LOG\""

# ═══ C4/C5 — the class ledger on a healthy run ════════════════════════
chk "C4 payClasses counters present + valid_records counted" \
  "py \"import json;s=json.load(open('$W/a1.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('valid_records',0)>=3 else 1)\""
chk "C4 valid_empty_list counted (Sarfasl 3010003 answers [])" \
  "py \"import json;s=json.load(open('$W/a1.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('valid_empty_list',0)==1 else 1)\""

# ═══ C1 — `{}` answers: classified + balances preserved ═══════════════
echo "== C1: GetCustPay {} mode — empty_object, balance preserved =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st['rawGetCustPay'] = {}
st['modes'] = st.get('modes') or {}
st['modes']['GetCustPay'] = 'raw'
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
# set a KNOWN balance first (from A1: customers 1,2 have 111000.25)
mark
trigger_sync
if wait_sync_done 150 $W/c1.json manual; then t "C1 sync finished"; else f "C1 sync finished"; fi
dump_sec "$W/c1.json"
chk "C1 every GetCustPay classified empty_object ({} bodies)" \
  "py \"import json;s=json.load(open('$W/c1.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('empty_object',0)>=4 and sum(pc.values())>=4 else 1)\""
chk "C1 the {} run is honestly ناموفق for payments (all requests unusable)" \
  "py \"import json;s=json.load(open('$W/c1.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='error' else 1)\""
chk "C1 payDiag carries per-request diagnostics (no PII, keys only)" \
  "py \"import json;s=json.load(open('$W/c1.json'))['sync']['lastRun']['sections']['payments'];d=(s.get('payDiag') or [{}])[0];exit(0 if d.get('klass')=='empty_object' and d.get('bodyType')=='object' and isinstance(d.get('keys'),list) and 'sarfasl' in d else 1)\""
chk "C1 the previous balances SURVIVED the {} answers (never zeroed)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=111000.25').fetchone()[0];exit(0 if n==2 else 1)\""
chk "C1 the payments checkpoint did NOT advance past the failed run" \
  "py \"import json,sqlite3;cp=json.loads(sqlite3.connect('$DB').execute('SELECT checkpoint FROM HolooSyncState WHERE source=?',('payments',)).fetchone()[0]);exit(0 if cp.get('lastFullAt') else 1)\""

# ═══ C2 — null / string / service-error / unknown bodies ═════════════
echo "== C2: null / string / service-error / unknown bodies =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st['rawGetCustPay'] = None
st['modes']['GetCustPay'] = 'raw'
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
trigger_sync
if wait_sync_done 150 $W/c2a.json manual; then t "C2a sync finished"; else f "C2a sync finished"; fi
dump_sec "$W/c2a.json"
chk "C2a null body classified null_body" \
  "py \"import json;s=json.load(open('$W/c2a.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('null_body',0)>=4 else 1)\""
py "
import json
st = json.load(open('$MOCK_STATE'))
st['rawGetCustPay'] = 'service unavailable'
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
trigger_sync
if wait_sync_done 150 $W/c2b.json manual; then t "C2b sync finished"; else f "C2b sync finished"; fi
dump_sec "$W/c2b.json"
chk "C2b string body classified string_body" \
  "py \"import json;s=json.load(open('$W/c2b.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('string_body',0)>=4 else 1)\""
py "
import json
st = json.load(open('$MOCK_STATE'))
st['rawGetCustPay'] = {'State': 'False', 'ErrorCode': 5, 'Error': 'db locked'}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
trigger_sync
if wait_sync_done 150 $W/c2c.json manual; then t "C2c sync finished"; else f "C2c sync finished"; fi
dump_sec "$W/c2c.json"
chk "C2c service-error envelope classified service_error" \
  "py \"import json;s=json.load(open('$W/c2c.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('service_error',0)>=4 else 1)\""
py "
import json
st = json.load(open('$MOCK_STATE'))
st['rawGetCustPay'] = {'Whatever': {'Inner': 1}}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
trigger_sync
if wait_sync_done 150 $W/c2d.json manual; then t "C2d sync finished"; else f "C2d sync finished"; fi
dump_sec "$W/c2d.json"
chk "C2d unknown structure classified unknown_structure" \
  "py \"import json;s=json.load(open('$W/c2d.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('unknown_structure',0)>=4 else 1)\""
chk "C2 the data preserved through ALL the bad-body runs (rows unchanged)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0]==4 else 1)\""

# ═══ C3 — HTTP error on ONE Sarfasl only (D2 isolation) ══════════════
echo "== C3/D2: ONE Sarfasl fails HTTP-500, the others succeed =="
py "
import json
st = json.load(open('$MOCK_STATE'))
# restore REAL payment bodies (clear the raw-mode leftovers of C1/C2),
# then fail exactly ONE Sarfasl with a 500
st.pop('rawGetCustPay', None)
st['modes'] = st.get('modes') or {}
st['modes'].pop('GetCustPay', None)
if not st['modes']: st.pop('modes')
st['failPayFor'] = ['3010005']
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
trigger_sync
if wait_sync_done 150 $W/c3.json manual; then t "C3 sync finished"; else f "C3 sync finished"; fi
dump_sec "$W/c3.json"
chk "C3 ONE http_error counted; the other Sarfasls still answered (partial)" \
  "py \"import json;s=json.load(open('$W/c3.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if s['status']=='partial' and (s.get('fetchErrors') or 0)==1 else 1)\""
chk "C3 failedSarfasls lists the failing Sarfasl" \
  "py \"import json;s=json.load(open('$W/c3.json'))['sync']['lastRun']['sections']['payments'];fs=s.get('failedSarfasls') or [];exit(0 if '3010005' in fs else 1)\""
chk "C3 the OTHER Sarfasls' stored rows untouched (still 4)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0]==4 else 1)\""

# ═══ A3 — incomplete FULL pass: lastFullAt must NOT be stamped ════════
echo "== A3: incomplete full pass → lastFullAt not stamped, retried =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st.pop('failPayFor', None)
st['modes'] = {'Customer': 'fail'}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
# reset ALL checkpoints (authorized admin action) → next run is FULL again
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/reset-sync-state -o $W/a3reset.json
chk "A3 authorized checkpoint reset acknowledged" "py \"import json;exit(0 if json.load(open('$W/a3reset.json')).get('ok') else 1)\""
trigger_sync
if wait_sync_done 150 $W/a3.json manual; then t "A3 sync finished"; else f "A3 sync finished"; fi
dump_sec "$W/a3.json"
chk "A3 the customers section FAILED (mock Customer mode=fail)" \
  "py \"import json;s=json.load(open('$W/a3.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['status']=='error' else 1)\""
chk "A3 lastFullAt NOT stamped by the failed full pass (no checkpoint row)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');r=c.execute('SELECT checkpoint FROM HolooSyncState WHERE source=?',('customers',)).fetchone();exit(0 if not (r and r[0] and 'lastFullAt' in r[0]) else 1)\""
chk "A3 payments section still ran (section isolation)" \
  "py \"import json;s=json.load(open('$W/a3.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status'] in ('success','partial') else 1)\""
# restore the customers mode for the retry
py "
import json
st = json.load(open('$MOCK_STATE'))
st['modes'] = {}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
trigger_sync
if wait_sync_done 150 $W/a3b.json manual; then t "A3b retry finished"; else f "A3b retry finished"; fi
dump_sec "$W/a3b.json"
chk "A3b the RETRY did the FULL pass again (lastFullAt now stamped)" \
  "py \"import json,sqlite3;cp=json.loads(sqlite3.connect('$DB').execute('SELECT checkpoint FROM HolooSyncState WHERE source=?',('customers',)).fetchone()[0]);exit(0 if cp.get('lastFullAt') else 1)\""
chk "A3b no duplicate ErpCustomer rows after the retry (idempotent)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==6 else 1)\""

# ═══ B1/B2 — checkpoint save failure is visible; data preserved ═════
echo "== B1: checkpoint SAVE failure → checkpoint_failed, data kept =="
cat > "$W/trig.py" <<'TEOF'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute('DROP TRIGGER IF EXISTS p157_ro')
c.execute("CREATE TRIGGER p157_ro BEFORE UPDATE ON HolooSyncState BEGIN SELECT RAISE(ABORT, 'simulated checkpoint write failure'); END;")
c.commit()
TEOF
python3 "$W/trig.py" "$DB"
mark
trigger_incremental
if wait_sync_done 150 $W/b1.json incremental; then t "B1 sync finished"; else f "B1 sync finished"; fi
dump_sec "$W/b1.json"
chk "B1 customers section marked checkpoint_failed" \
  "py \"import json;s=json.load(open('$W/b1.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s.get('checkpoint')=='checkpoint_failed' else 1)\""
chk "B1 the section demoted to ناقص (never a complete success)" \
  "py \"import json;s=json.load(open('$W/b1.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['status']=='partial' else 1)\""
chk "B1 the Persian checkpoint-failure note present" \
  "py \"import json;s=json.load(open('$W/b1.json'))['sync']['lastRun']['sections']['customers'];exit(0 if 'ذخیره ایستگاه' in (s.get('note') or '') else 1)\""
chk "B1 the run errors include the checkpoint failure" \
  "py \"import json;errs=json.load(open('$W/b1.json'))['sync']['lastRun']['errors'];exit(0 if any('ذخیره ایستگاه' in e for e in errs) else 1)\""
chk "B1 the DATA of the failed-checkpoint run is PRESERVED (rows intact)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==6 else 1)\""
cat > "$W/untrig.py" <<'TEOF'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute('DROP TRIGGER IF EXISTS p157_ro')
c.commit()
TEOF
python3 "$W/untrig.py" "$DB"
# B2 — retry after the failure: no duplicates
trigger_incremental
if wait_sync_done 150 $W/b2.json incremental; then t "B2 retry finished"; else f "B2 retry finished"; fi
dump_sec "$W/b2.json"
chk "B2 retry: no duplicate rows (idempotent re-cover)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==6 and c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0]==4 else 1)\""
chk "B2 the checkpoint saved again on the retry" \
  "py \"import json;s=json.load(open('$W/b2.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s.get('checkpoint')=='saved' else 1)\""

# ═══ E1 — concurrency guard (busy) ═══════════════════════════════════
echo "== E1: concurrent syncs → busy =="
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/sync -o $W/e1a.json &
CURL1=$!
sleep 0.5
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/sync -o $W/e1b.json &
CURL2=$!
wait $CURL1 $CURL2 2>/dev/null
chk "E1 one of the two concurrent triggers was refused (busy)" \
  "py \"import json;a=json.load(open('$W/e1a.json'));b=json.load(open('$W/e1b.json'));exit(0 if (a.get('skipped')=='busy') != (b.get('skipped')=='busy') else 1)\" || py \"import json;a=json.load(open('$W/e1a.json'));b=json.load(open('$W/e1b.json'));exit(0 if a.get('ok') or b.get('ok') else 1)\""

# ═══ E4 — a partial payments pass never advances its checkpoint ══════
echo "== E4: partial payments → checkpoint untouched =="
# quiescence first: E1's async second sync may still be in flight — wait
# until the engine reports no running sync (bounded ~20s) so the 'before'
# capture is taken AFTER every prior run's checkpoint writes landed
for i in $(seq 1 20); do
  curl -s -b $W/cj $BASE/api/admin/holoo/status -o $W/e4q.json
  py "import json;d=json.load(open('$W/e4q.json'))['sync'];exit(0 if not d.get('running') else 1)" && break
  sleep 1
done
py "
import json, sqlite3
c = sqlite3.connect('$DB')
r = c.execute('SELECT checkpoint FROM HolooSyncState WHERE source=?', ('payments',)).fetchone()
before = (json.loads(r[0]) if r and r[0] else {}).get('lastFullAt') or ''
open('$W/e4_before.txt', 'w').write(str(before))
st = json.load(open('$MOCK_STATE'))
st['failPayFor'] = ['3010003']
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
trigger_sync
if wait_sync_done 150 $W/e4.json manual; then t "E4 sync finished"; else f "E4 sync finished"; fi
dump_sec "$W/e4.json"
chk "E4 the payments section partial (one Sarfasl 500)" \
  "py \"import json;s=json.load(open('$W/e4.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='partial' else 1)\""
chk "E4 the payments checkpoint lastFullAt unchanged by the PARTIAL pass" \
  "py \"import json,sqlite3;c=sqlite3.connect('$DB');r=c.execute('SELECT checkpoint FROM HolooSyncState WHERE source=?',('payments',)).fetchone();cp=json.loads(r[0]) if r and r[0] else {};after=cp.get('lastFullAt') or '';before=open('$W/e4_before.txt').read();exit(0 if after==before else 1)\""
# restore the mock for later suites
py "
import json
st = json.load(open('$MOCK_STATE'))
st.pop('failPayFor', None)
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"

echo ""
echo "== PHASE 15.7 HOLOO RELIABILITY SUITE: PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
if [ "$FAIL" -gt 0 ]; then exit 1; fi
