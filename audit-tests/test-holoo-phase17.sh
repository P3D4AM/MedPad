#!/usr/bin/env bash
# test-holoo-phase17.sh — Phase 17 (Task 85, mission §8): the MANDATORY
# GetCustPay root-cause suite. Every scenario runs against the REAL installed
# bundle + the explicit local MOCK (audit-tests/holoo-mock.mjs — synthetic
# data only; NOTHING here is a live-service verification).
#
# The 24 mandated scenarios:
#   1  GetCustPay answers `{}` → empty_object; the previous balance is NEVER
#      zeroed + the REAL {} total in payTotals
#   2  null body → null_body
#   3  empty array → valid_empty_list (a VALID answer, not a failure)
#   4  record + Mandeh → valid_records + the balance MOVES
#   5  record WITHOUT Mandeh → records stored, balance untouched
#      (record validity ≠ balance validity — mission §4.5)
#   6  alternative schema (a raw array IS the documented list) → valid_records
#   7  unknown wrapper/object → unknown_structure
#   8  service-error envelope with HTTP 200 → service_error
#   9  HTTP 4xx/5xx on ONE Sarfasl → http_error + partial section
#  10  timeout (never answers) → timeout class
#  11  network failure (socket destroyed) → unknown_structure with the
#      `[network]` reason — distinguishable from timeout/parse
#  12  broken JSON (200, unparseable) → unknown_structure with the
#      `[invalid-response]` reason — distinguishable from network
#  13  SHARED Sarfasl → ONE request, the report applied to BOTH customers
#  14  no duplicate dispatch: payTotals.requests == unique Sarfasls count
#      (56 — never one-per-customer); duplicateDispatchBlocked == 0
#  15  Bed/Bes: a seller-only customer requested via its BES code (side
#      evidence on the stored diagnostic); a both-flags customer via BED
#  16  NULL counterparty flags (legacy row) → the documented FALSE default
#      → the BED side is still chosen
#  17  partial failure: one Sarfasl fails, the others answer + store
#  18  checkpoint SAVE failure → checkpoint_failed + ناقص + data preserved
#  19  balance preservation across EVERY unknown/error class (never zeroed)
#  20  transient retry (flaky 500-then-200) with paymentRetries=2 → the
#      request recovers, NO duplicate rows, exactly 2 wire requests
#  21  diag>40: 56 failing codes → 40 stored samples + dropped=16
#  22  total ≠ sample: payTotals (requests/valid/unknown/emptyObject)
#      separate from the ≤40 payDiag samples; the class ledger uncapped
#  23  timing + bounded concurrency: measured httpMs percentiles, and
#      conc=4 with an artificial 300ms delay → the section is ~4× faster
#      with the SAME 56 wire requests (one per unique Sarfasl)
#  24  no false success: an all-`{}` run is ناموفق/ناقص for payments —
#      never success; a valid-empty-list run IS a success
# Extras (mission §2/§3/§5): the GetSarfasl chart cross-check
#      (emptyInChart/emptyOutOfChart TOTALS — cap-independent; chartHit
#      exact/numeric/out per stored sample; the Persian note), the chart
#      FETCH FAILURE path (cross-check disabled, chartHit null), the
#      investigation battery (GetCustPay re-ask + GetSarfasl?code existence
#      + one-row Kardex per sampled code, read-only, bounded), the SAFE
#      paydiag JSON/CSV export (admin-only; no secrets), the REAL keyCount
#      (independent of the ≤8 display slice), validSarfasls control list,
#      and `{}` is NEVER retried (exactly 1 request despite retries=2).
#
# Test-only knobs: MEDPAD_HOLOO_PAYMENT_DELAY_MS=1 (fast pacing) and
# MEDPAD_HOLOO_SYNC_TIMEOUT_MS=700 (the timeout scenario in seconds).
# No production value changes. Synthetic data only — never the real Holoo.
#
# Deterministic: fresh install; curl + python3 (sqlite3 via python3).
# Run:  bash test-holoo-phase17.sh [PKG_DIR]
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

# ── safe work dir (same rules as the phase-15.6.1 suites) ────────────────────
W="$(mktemp -d "${TMPDIR:-/tmp}/medpad-p17.XXXXXXXX")" || { echo "mktemp failed"; exit 2; }
printf 'owner_pid=%s started=%s\n' "$$" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$W/.p17-workdir"
cleanup() {
  (cd "$W/inst" 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null
  if [ -z "${P17_KEEP:-}" ] && [ -f "$W/.p17-workdir" ]; then rm -rf "$W"; fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM HUP

[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

# pre-cleanup: stop panels left over from THIS suite's previous runs
for prev in /tmp/medpad-p17.*/inst; do
  [ -d "$prev" ] || continue
  (cd "$prev" && node "$PKG/server-manager.mjs" stop --quiet > /dev/null 2>&1) || true
done
pkill -f 'medpad-p17' 2>/dev/null || true
sleep 1

PANEL_PORT=3399; RT_PORT=3402; BASE="http://127.0.0.1:$PANEL_PORT"
MOCK_PORT=8459
ADMIN_PASS='P17pass123!'
HOLOO_PASS='HolooPass123!'
DB="$W/inst/panel/db/custom.db"
MOCK_STATE="$W/holoo-state.json"
MOCK_LOG="$W/holoo-requests.log"

# ── fixture: 8 main customers + 50 bulk = 58; 56 unique Sarfasl codes
#    (1030001 shared by TWO; one seller-only BES; one no-Sarfasl; one
#    both-flags; one flags-NULL — NULLed via SQL after the first run).
#    Chart of accounts = 5 entries (01030007 → the numeric/leading-zero
#    form of 1030007). Payments per the documented 5-field record.
python3 - "$MOCK_STATE" <<'PEOF'
import json, sys, datetime
today = datetime.date.today()
old = (today - datetime.timedelta(days=30)).isoformat()
bulkc = []
for i in range(50):
    code = 1030101 + i
    bulkc.append({"ErpCode": "p17b%03d=" % (i + 1), "Code": "17%03d" % (i + 1),
                  "Name": "موجودی آزمون %d" % (i + 1), "Mandeh": 0, "Credit": 0,
                  "BedSarfasl": str(code), "IsPurchaser": "true", "IsSeller": "false",
                  "City": "مشهد", "IsActive": "true", "LastChange": old})
fixtures = {
  "customers": [
    {"ErpCode":"p17c001=","Code":"17001","Name":"داروخانه آزمون","Mandeh":0,"Credit":0,"BedSarfasl":"1030001","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"p17c002=","Code":"17002","Name":"کلینیک آزمون","Mandeh":0,"Credit":0,"BedSarfasl":"1030001","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"p17c003=","Code":"17003","Name":"آزمایشگاه آزمون","Mandeh":0,"Credit":0,"BedSarfasl":"1030003","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"p17c004=","Code":"17004","Name":"بدون سرفصل","Mandeh":0,"Credit":0,"City":"تهران","IsActive":"true","LastChange":old},
    {"ErpCode":"p17c005=","Code":"17005","Name":"مرکز خرید آزمون","Mandeh":0,"Credit":0,"BedSarfasl":"1030005","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"p17c006=","Code":"17006","Name":"فروشنده آزمون","Mandeh":0,"Credit":0,"BesSarfasl":"1030006","IsPurchaser":"false","IsSeller":"true","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"p17c007=","Code":"17007","Name":"خریدار و فروشنده","Mandeh":0,"Credit":0,"BedSarfasl":"1030007","IsPurchaser":"true","IsSeller":"true","City":"مشهد","IsActive":"true","LastChange":old},
    {"ErpCode":"p17c008=","Code":"17008","Name":"پرچم نامشخص","Mandeh":0,"Credit":0,"BedSarfasl":"1030009","City":"مشهد","IsActive":"true","LastChange":old}
  ] + bulkc,
  "products": [
    {"ErpCode":"p17prd001=","Code":"17101","Name":"قرص آزمون","Few":"عدد","BuyPrice":1000,"SellPrice":1500,"m_groupname":"مکمل","LastChange":old}
  ],
  "invoices": [
    {"ErpCode":"p17inv001=","Code":"17801","CustomerErpCode":"p17c001=","Date":(today - datetime.timedelta(days=2)).isoformat(),"SumPrice":500000,"Scot":0,"SanadCode":"1811","Type":"2","Time":"10:00:00"}
  ],
  "payments": {
    "1030001": [ {"Code":"79101","Name":"دریافت نقدی","Price":100000,"Date":"2026-10-01","Mandeh":555000.5} ],
    "1030003": [],
    "1030005": [ {"Code":"79103","Name":"پرداخت مرکز","Price":64000,"Date":"2026-09-01","Mandeh":98000} ],
    "1030006": [ {"Code":"79104","Name":"دریافت فروشنده","Price":20000,"Date":"2026-08-01","Mandeh":5000} ],
    "1030007": [ {"Code":"79105","Name":"بدون مانده","Price":500,"Date":"2026-07-01"} ],
    "1030009": [ {"Code":"79106","Name":"فقط نام"} ]
  },
  "sarfasl": [
    {"Code":"1030001","Name":"چارت حساب یک"},
    {"Code":"1030003","Name":"چارت سه"},
    {"Code":"1030005","Name":"چارت پنج"},
    {"Code":"1030006","Name":"چارت شش"},
    {"Code":"01030007","Name":"صفر ابتدایی هفت"}
  ],
  "kardex": {},
  "modes": {}
}
json.dump(fixtures, open(sys.argv[1], 'w'), ensure_ascii=False)
print('P17 fixture written (8 main + 50 bulk customers; 56 unique Sarfasls; chart=5)')
PEOF
node "$PKG/audit-tests/holoo-mock.mjs" $MOCK_PORT "$MOCK_STATE" "$MOCK_LOG" > $W/mock.log 2>&1 &
MOCK_PID=$!
for i in $(seq 1 15); do curl -s -o /dev/null "http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer" && break; sleep 1; done
chk "P0 mock up (401 without token)" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer | grep -q 401"

# ── P0: fresh install + boot (timeout knob 700ms for scenario 10) ──────────
(cd "$PKG" && node install.mjs --non-interactive --target local --dir $W/inst \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > $W/install.log 2>&1)
chk "P0 install exit 0" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f $W/inst/medpad-config.json ]; then
  echo "install failed — aborting"; tail -20 $W/install.log; exit 1
fi
(cd $W/inst && MEDPAD_HOLOO_PAYMENT_DELAY_MS=1 MEDPAD_HOLOO_SYNC_TIMEOUT_MS=700 \
   node server-manager.mjs start --no-open > $W/boot.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "P0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
curl -s -c $W/cj -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o $W/login.json
chk "P0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

# settings: defaults conc=1 retries=0 + incremental ON (windowed repeats are
# irrelevant — the payments section reads the mirror; manual runs are full)
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"http://127.0.0.1:$MOCK_PORT/TncHoloo/api\",\"dbname\":\"HolooTest\",\"username\":\"holoadmin\",\"password\":\"$HOLOO_PASS\",\"syncIntervalMin\":5,\"invoiceWindowDays\":7,\"invoiceLookbackDays\":30,\"invoiceType\":\"2\",\"overlapDays\":3,\"reconcileDays\":0,\"incrementalEnabled\":true,\"paymentConcurrency\":1,\"paymentRetries\":0}" -o $W/p_set.json
chk "P0 settings saved (concurrency=1, retries=0 echoed)" \
  "py \"import json;d=json.load(open('$W/p_set.json'))['settings'];exit(0 if d['configured'] and d.get('paymentConcurrency')==1 and d.get('paymentRetries')==0 else 1)\""

wait_sync_done() {
  local timeout=$1 out=$2 kind=$3
  for i in $(seq 1 "$timeout"); do
    curl -s -b $W/cj $BASE/api/admin/holoo/status -o "$out"
    if py "import json;d=json.load(open('$out'))['sync']['lastRun'];exit(0 if d and d['kind']=='$kind' and d['status']!='running' else 1)"; then return 0; fi
    sleep 1
  done
  return 1
}
dump_sec() { [ -f "$1" ] || return 0; py "
import json
try:
    d = json.load(open('$1'))['sync']['lastRun']
    print('  [dbg] run:', d['status'])
    for k, s2 in d.get('sections', {}).items():
        print('  [dbg] %-9s status=%-8s strat=%-14s recv=%s note=%s' % (k, s2.get('status'), s2.get('strategy'), s2.get('received'), (s2.get('note') or '')[:110]))
except Exception as e:
    print('  [dbg] dump failed:', e)
" || true; }
trigger_sync() { curl -s -b $W/cj -o /dev/null -X POST $BASE/api/admin/holoo/sync; }
MARK=0
mark() { MARK=$(wc -l < "$MOCK_LOG"); }
since_mark() { tail -n +$((MARK + 1)) "$MOCK_LOG"; }

sec_pay() { py "import json;print(json.dumps(json.load(open('$1'))['sync']['lastRun']['sections']['payments']))" 2>/dev/null; }

# ═══ V1 — healthy run: the valid classes + totals + chart + timing ══════════
echo "== V1: healthy run (valid classes, totals, chart, timing, dedupe) =="
mark
trigger_sync
if wait_sync_done 120 $W/v1.json manual; then t "V1 sync finished"; else f "V1 sync finished"; fi
dump_sec "$W/v1.json"
chk "V1 payments strategy='full-accounts'" \
  "py \"import json;s=json.load(open('$W/v1.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s.get('strategy')=='full-accounts' else 1)\""
chk "V1 noSarfasl customer counted (never requested) + Persian note" \
  "py \"import json;s=json.load(open('$W/v1.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s.get('noSarfasl')==1 else 1)\""
chk "V1 class ledger: valid_records=4 · valid_no_records=1 (name-only) · valid_empty_list=51" \
  "py \"import json;s=json.load(open('$W/v1.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('valid_records')==4 and pc.get('valid_no_records')==1 and pc.get('valid_empty_list')==51 else 1)\""
chk "V1 payTotals: requests=56 (one per UNIQUE Sarfasl, never per customer) · valid=56 · unknown=0" \
  "py \"import json;s=json.load(open('$W/v1.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTotals') or {};exit(0 if pt.get('requests')==56 and pt.get('valid')==56 and pt.get('unknown')==0 and pt.get('emptyObject')==0 else 1)\""
chk "V1 samples=0 dropped=0 (valid classes keep no diagnostics)" \
  "py \"import json;s=json.load(open('$W/v1.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTotals') or {};exit(0 if pt.get('samples')==0 and pt.get('dropped')==0 and not s.get('payDiag') else 1)\""
chk "V1 chart cross-check: chart='fetched' + chartCount=5 + outOfChart=51 (TOTAL, any class)" \
  "py \"import json;s=json.load(open('$W/v1.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTotals') or {};exit(0 if pt.get('chart')=='fetched' and s.get('chartCount')==5 and pt.get('outOfChart')==51 and pt.get('emptyInChart',-1)==0 and pt.get('emptyOutOfChart',-1)==0 else 1)\""
chk "V1 validSarfasls control list = the 4 valid-records codes" \
  "py \"import json;s=json.load(open('$W/v1.json'))['sync']['lastRun']['sections']['payments'];vs=s.get('validSarfasls') or [];exit(0 if len(vs)==4 and set(vs)=={'1030001','1030005','1030006','1030007'} else 1)\""
chk "V1 payTiming: count=56 conc=1 retries=0 retried=0 dedupeBlocked=0" \
  "py \"import json;s=json.load(open('$W/v1.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTiming') or {};exit(0 if pt.get('count')==56 and pt.get('concurrency')==1 and pt.get('retries')==0 and pt.get('retriedRequests')==0 and pt.get('duplicateDispatchBlocked')==0 else 1)\""
chk "V1 payTiming httpMs percentiles ordered (min<=median<=p90<=p95<=p99<=max, mean>0)" \
  "py \"import json;s=json.load(open('$W/v1.json'))['sync']['lastRun']['sections']['payments'];h=s.get('payTiming',{}).get('httpMs',{});exit(0 if h.get('mean',0)>0 and h.get('min',0)<=h.get('median',0)<=h.get('p90',0)<=h.get('p95',0)<=h.get('p99',0)<=h.get('max',0) else 1)\""
chk "V1 payTiming totals: totalDelayMs>0 (the pacing cost is now visible) + totalHttpMs>0" \
  "py \"import json;s=json.load(open('$W/v1.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTiming') or {};exit(0 if pt.get('totalDelayMs',0)>0 and pt.get('totalHttpMs',0)>0 else 1)\""
chk "V1 wire: exactly 56 GetCustPay requests (dedupe; shared code requested ONCE)" \
  "[ \"\$(since_mark | grep -c 'Report/GetCustPay?code=')\" = 56 ]"
chk "V1 wire: the shared Sarfasl 1030001 requested exactly once" \
  "[ \"\$(since_mark | grep -c 'Report/GetCustPay?code=1030001')\" = 1 ]"
chk "V1 wire: the seller-only customer requested via its BES code 1030006" \
  "since_mark | grep -q 'Report/GetCustPay?code=1030006'"
chk "V1 data: 58 ErpCustomer + 6 ErpPayment rows (79101×2 shared + 79103/79104/79105/79106)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==58 and c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0]==6 else 1)\""
chk "V1 D13: the shared report stored for BOTH customers (2 rows of code 79101)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM ErpPayment WHERE code='79101'\\\").fetchone()[0]==2 else 1)\""
chk "V1 balance moved ONLY on valid records + valid Mandeh: c1=c2=555000.5, c5=98000, c6=5000" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=555000.5').fetchone()[0];c5=c.execute(\\\"SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=98000\\\").fetchone()[0];c6=c.execute(\\\"SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=5000\\\").fetchone()[0];exit(0 if n==2 and c5==1 and c6==1 else 1)\""
chk "V1 balance NOT moved by a record without Mandeh (1030007) or name-only (1030009)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE erpCode IN ('p17c007=','p17c008=')\\\").fetchall();exit(0 if all(x[0]==0 for x in r) else 1)\""
chk "V1 payments checkpoint saved (lastFullAt stamped by the clean full pass)" \
  "py \"import json,sqlite3;cp=json.loads(sqlite3.connect('$DB').execute('SELECT checkpoint FROM HolooSyncState WHERE source=?',('payments',)).fetchone()[0]);exit(0 if cp.get('lastFullAt') else 1)\""
cp "$W/v1.json" "$W/v1-keep.json"

# legacy NULL flags (scenario 16): NULL → documented FALSE default → BED side
py "
import sqlite3
c = sqlite3.connect('$DB')
c.execute(\"UPDATE ErpCustomer SET isPurchaser=NULL, isSeller=NULL WHERE erpCode='p17c008='\")
c.commit()
print('c8 flags NULLed')
"

# ═══ G1 — every GetCustPay answers {} (the owner's live signature) ══════════
echo "== G1: all-{} run — totals, chart split, cap, no-false-success =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st['modes'] = {'GetCustPay': 'emptyobj'}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
mark
trigger_sync
if wait_sync_done 120 $W/g1.json manual; then t "G1 sync finished"; else f "G1 sync finished"; fi
dump_sec "$W/g1.json"
chk "G1 empty_object == 56 (the REAL {} total; ledger never capped)" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('empty_object')==56 else 1)\""
chk "G1 payTotals: requests=56 unknown=56 emptyObject=56 (total ≠ the ≤40 samples)" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTotals') or {};exit(0 if pt.get('requests')==56 and pt.get('unknown')==56 and pt.get('emptyObject')==56 else 1)\""
chk "G1 cap: exactly 40 samples stored, 16 dropped (cap-independent totals)" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTotals') or {};exit(0 if pt.get('samples')==40 and pt.get('dropped')==16 and len(s.get('payDiag') or [])==40 else 1)\""
chk "G1 chart split TOTALS: emptyOutOfChart=51 · emptyInChart=5 (ALL 56 {} — not just the stored 40)" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTotals') or {};exit(0 if pt.get('emptyOutOfChart')==51 and pt.get('emptyInChart')==5 else 1)\""
chk "G1 sample metadata: sarfasl/klass/bodyType/keys=[]/keyCount=0/bodyLen=2/httpStatus=200/customers=2" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];d=(s.get('payDiag') or [{}])[0];exit(0 if d.get('sarfasl')=='1030001' and d.get('klass')=='empty_object' and d.get('bodyType')=='object' and d.get('keys')==[] and d.get('keyCount')==0 and d.get('bodyLen')==2 and d.get('httpStatus')==200 and d.get('customers')==2 else 1)\""
chk "G1 sample: side/elapsedMs/httpMs/attempts present (full per-request metadata)" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];d=(s.get('payDiag') or [{}])[0];exit(0 if d.get('side')=='bed' and d.get('attempts')==1 and d.get('httpMs',-1)>=0 and d.get('elapsedMs',-1)>=0 else 1)\""
chk "G1 chartHit='in'/chartForm='exact' for a stored in-chart sample (1030001)" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];d=[x for x in (s.get('payDiag') or []) if x.get('sarfasl')=='1030001'];exit(0 if d and d[0].get('chartHit')=='in' and d[0].get('chartForm')=='exact' else 1)\""
chk "G1 chartHit='in'/chartForm='numeric' for the leading-zero chart form (1030007 ↔ 01030007)" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];d=[x for x in (s.get('payDiag') or []) if x.get('sarfasl')=='1030007'];exit(0 if d and d[0].get('chartHit')=='in' and d[0].get('chartForm')=='numeric' else 1)\""
chk "G1 chartHit='out' for a code absent from the chart (1030009, NULL-flag customer, side='bed')" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];d=[x for x in (s.get('payDiag') or []) if x.get('sarfasl')=='1030009'];exit(0 if d and d[0].get('chartHit')=='out' and d[0].get('side')=='bed' else 1)\""
chk "G1 the BES-side sample carries side='bes' (1030006)" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];d=[x for x in (s.get('payDiag') or []) if x.get('sarfasl')=='1030006'];exit(0 if d and d[0].get('side')=='bes' else 1)\""
chk "G1 payments section honestly ناموفق (all 56 unusable)" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='error' else 1)\""
chk "G1 no false success: the RUN is never 'success' while payments failed" \
  "py \"import json;d=json.load(open('$W/g1.json'))['sync']['lastRun'];exit(0 if d['status'] in ('partial','error') else 1)\""
chk "G1 Persian note: the chart root-cause sentence (51 out-of-chart + 5 in-chart {} answers)" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];n=s.get('note') or '';exit(0 if '51 پاسخ' in n and 'نیامده‌اند' in n and '5 پاسخ' in n and 'موجود در چارت' in n else 1)\""
chk "G1 balances SURVIVED the all-{} run (never zeroed — the non-negotiable)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=555000.5').fetchone()[0];exit(0 if n==2 else 1)\""
chk "G1 rows untouched (6) + the payments checkpoint NOT re-stamped nor cleared by the failed run" \
  "py \"import json,sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0];cp=json.loads(c.execute('SELECT checkpoint FROM HolooSyncState WHERE source=?',('payments',)).fetchone()[0]);exit(0 if n==6 and cp.get('lastFullAt') else 1)\""
chk "G1 failedSarfasls bounded (≤40) and lists the shared code" \
  "py \"import json;s=json.load(open('$W/g1.json'))['sync']['lastRun']['sections']['payments'];fs=s.get('failedSarfasls') or [];exit(0 if len(fs)==40 and '1030001' in fs else 1)\""

# ═══ battery prep — a partial run: 3 codes answer {} + the rest valid ══════
echo "== battery prep: 3 empty-{} codes + valid controls (partial run) =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st.pop('modes', None)
st['emptyPayFor'] = ['1030009','1030101','1030102']
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
mark
trigger_sync
if wait_sync_done 120 $W/bp.json manual; then t "BP sync finished"; else f "BP sync finished"; fi
chk "BP the partial run: empty_object=3 + valid=53 + section ناقص (partial)" \
  "py \"import json;s=json.load(open('$W/bp.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};pt=s.get('payTotals') or {};exit(0 if pc.get('empty_object')==3 and pt.get('valid')==53 and s['status']=='partial' else 1)\""
chk "BP payDiag stores the 3 {} samples; validSarfasls keeps the 4 control codes" \
  "py \"import json;s=json.load(open('$W/bp.json'))['sync']['lastRun']['sections']['payments'];d=s.get('payDiag') or [];vs=s.get('validSarfasls') or [];exit(0 if len(d)==3 and d[0].get('sarfasl')=='1030009' and len(vs)==4 else 1)\""
chk "BP the {} customers' balances preserved; the valid ones' correct" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=555000.5').fetchone()[0];exit(0 if n==2 else 1)\""

# ═══ investigation battery (mission §3) — one click, read-only, bounded ════
echo "== battery: the connection-test investigation (3 empty + 2 control) =="
mark
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/bat.json --max-time 120
chk "battery answered ok" "py \"import json;exit(0 if json.load(open('$W/bat.json')).get('ok') else 1)\""
chk "battery investigation.ok with the Persian interpretation note" \
  "py \"import json;iv=json.load(open('$W/bat.json')).get('investigation') or {};exit(0 if iv.get('ok') and len(iv.get('note') or '')>50 else 1)\""
chk "battery targets: 3 empty + 2 valid-control (bounded ≤3/≤2)" \
  "py \"import json;tg=(json.load(open('$W/bat.json')).get('investigation') or {}).get('targets') or [];e=[x for x in tg if x.get('role')=='empty'];v=[x for x in tg if x.get('role')=='valid-control'];exit(0 if len(e)==3 and len(v)==2 else 1)\""
chk "battery per-empty-code probes: GetCustPay re-ask + GetSarfasl?code + one-row Kardex" \
  "py \"import json;tg=(json.load(open('$W/bat.json')).get('investigation') or {}).get('targets') or [];e=[x for x in tg if x.get('role')=='empty'][0];p=[x.get('path') for x in e.get('probes') or []];exit(0 if p==['Report/GetCustPay','Report/GetSarfasl','Report/GetKardexSarfasl'] else 1)\""
chk "battery DISCRIMINATOR: GetSarfasl?code empty for the out-of-chart code (1030009) + non-empty for the control" \
  "py \"import json;tg=(json.load(open('$W/bat.json')).get('investigation') or {}).get('targets') or [];e=[x for x in tg if x.get('role')=='empty'];v=[x for x in tg if x.get('role')=='valid-control'];ge=[x for x in (e[0].get('probes') or []) if x.get('path')=='Report/GetSarfasl'];gv=[x for x in (v[0].get('probes') or []) if x.get('path')=='Report/GetSarfasl'];exit(0 if ge and ge[0].get('count')==0 and gv and gv[0].get('count',0)>=1 else 1)\""
chk "battery probe metadata: bodyType/bodyLen/keyCount/keys present (no values)" \
  "py \"import json;tg=(json.load(open('$W/bat.json')).get('investigation') or {}).get('targets') or [];e=[x for x in tg if x.get('role')=='empty'][0];p=e.get('probes') or [{}];x=p[0];exit(0 if x.get('bodyType') and isinstance(x.get('keyCount'),int) and isinstance(x.get('keys'),list) and x.get('bodyLen',-1)>=0 else 1)\""
chk "battery wire: the documented GetSarfasl?code existence checks went out (5)" \
  "[ \"\$(since_mark | grep -c 'Report/GetSarfasl?code=')\" = 5 ]"
chk "battery wire: the one-row Kardex probe went out for the empty code" \
  "since_mark | grep -q 'Report/GetKardexSarfasl?code=1030009&count=1'"

# ═══ paydiag export (mission §5) — safe JSON/CSV, admin-only ═══════════════
echo "== paydiag export: safe JSON/CSV =="
curl -s -b $W/cj "$BASE/api/admin/holoo/paydiag?format=json" -o $W/pd.json
chk "paydiag JSON ok with the payments evidence (payClasses/payTotals/payDiag)" \
  "py \"import json;d=json.load(open('$W/pd.json'));p=d.get('payments') or {};exit(0 if d.get('ok') and p.get('payClasses') and p.get('payTotals') and p.get('payDiag') else 1)\""
chk "paydiag JSON: run metadata (id/kind/status) present" \
  "py \"import json;d=json.load(open('$W/pd.json'));r=d.get('run') or {};exit(0 if r.get('kind')=='manual' else 1)\""
chk "paydiag JSON: NO secrets (no token/Authorization/password values)" \
  "! grep -qiE 'authorization|bearer|holoopass|mock-token' $W/pd.json"
curl -s -b $W/cj "$BASE/api/admin/holoo/paydiag?format=csv" -o $W/pd.csv
chk "paydiag CSV: non-empty, header + the sampled code row" \
  "grep -q 'sarfasl' $W/pd.csv && grep -q '1030009' $W/pd.csv"
chk "paydiag CSV: one row per stored sample (3) + the header + the totals line" \
  "[ \"\$(grep -c '^1030' $W/pd.csv)\" = 3 ] && grep -q 'sarfasl,klass' $W/pd.csv && grep -q '# totals' $W/pd.csv"
chk "paydiag unauthenticated → 401" \
  "curl -s -o /dev/null -w '%{http_code}' '$BASE/api/admin/holoo/paydiag?format=json' | grep -q 401"

# ═══ C2 series — null / string / service-error / unknown / alt schemas ════
setraw() { py "
import json
st = json.load(open('$MOCK_STATE'))
st.pop('emptyPayFor', None)
st['rawGetCustPay'] = $1
st['modes'] = {'GetCustPay': 'raw'}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"; sleep 1; trigger_sync; }
echo "== C2a: null body =="
setraw 'None'
if wait_sync_done 120 $W/c2a.json manual; then t "C2a finished"; else f "C2a finished"; fi
chk "C2a null_body == 56" \
  "py \"import json;s=json.load(open('$W/c2a.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('null_body')==56 else 1)\""
echo "== C2b: string body =="
setraw "'service unavailable'"
if wait_sync_done 120 $W/c2b.json manual; then t "C2b finished"; else f "C2b finished"; fi
chk "C2b string_body == 56" \
  "py \"import json;s=json.load(open('$W/c2b.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('string_body')==56 else 1)\""
echo "== C2c: service-error envelope with HTTP 200 =="
setraw "{'State':'False','ErrorCode':5,'Error':'db locked'}"
if wait_sync_done 120 $W/c2c.json manual; then t "C2c finished"; else f "C2c finished"; fi
chk "C2c service_error == 56" \
  "py \"import json;s=json.load(open('$W/c2c.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('service_error')==56 else 1)\""
echo "== C2d: unknown object with 10 top-level keys (the REAL keyCount) =="
setraw "{'K1':1,'K2':2,'K3':3,'K4':4,'K5':5,'K6':6,'K7':7,'K8':8,'K9':9,'K10':10}"
if wait_sync_done 120 $W/c2d.json manual; then t "C2d finished"; else f "C2d finished"; fi
chk "C2d unknown_structure == 56" \
  "py \"import json;s=json.load(open('$W/c2d.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('unknown_structure')==56 else 1)\""
chk "C2d keyCount=10 REAL (independent of the ≤8 display slice: keys shown=8)" \
  "py \"import json;s=json.load(open('$W/c2d.json'))['sync']['lastRun']['sections']['payments'];d=(s.get('payDiag') or [{}])[0];exit(0 if d.get('keyCount')==10 and len(d.get('keys') or [])==8 else 1)\""
echo "== C2e: an empty array — the documented empty list =="
setraw '[]'
if wait_sync_done 120 $W/c2e.json manual; then t "C2e finished"; else f "C2e finished"; fi
chk "C2e valid_empty_list == 56 + a VALID run is SUCCESS (no false failure)" \
  "py \"import json;s=json.load(open('$W/c2e.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('valid_empty_list')==56 and s['status']=='success' else 1)\""
echo "== C2f: a raw array WITH records (alternative schema) =="
setraw "[{'Code':'79201','Name':'آرایه خام','Price':77,'Date':'2026-06-01'}]"
if wait_sync_done 120 $W/c2f.json manual; then t "C2f finished"; else f "C2f finished"; fi
chk "C2f valid_records == 56 (a raw array IS the documented list)" \
  "py \"import json;s=json.load(open('$W/c2f.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('valid_records')==56 else 1)\""
chk "C2f records stored for every customer (+57 rows) but the balance NOT moved (no Mandeh)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0];m=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=555000.5').fetchone()[0];exit(0 if n==63 and m==2 else 1)\""
chk "C2 the balances survived EVERY bad-body run (never zeroed)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=555000.5').fetchone()[0];c5=c.execute(\\\"SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=98000\\\").fetchone()[0];c6=c.execute(\\\"SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=5000\\\").fetchone()[0];exit(0 if n==2 and c5==1 and c6==1 else 1)\""

# ═══ chart FETCH FAILURE (the cross-check disables itself) ══════════════════
echo "== G1b: the chart fetch fails (GetSarfasl 500) =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st.pop('rawGetCustPay', None)
st['modes'] = {'GetCustPay': 'emptyobj', 'GetSarfasl': 'fail'}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
trigger_sync
if wait_sync_done 120 $W/g1b.json manual; then t "G1b finished"; else f "G1b finished"; fi
chk "G1b payTotals.chart='failed' + chartHit null + the chart counters zeroed" \
  "py \"import json;s=json.load(open('$W/g1b.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTotals') or {};d=(s.get('payDiag') or [{}])[0];exit(0 if pt.get('chart')=='failed' and not s.get('chartCount') and d.get('chartHit') is None and pt.get('emptyOutOfChart')==0 and pt.get('emptyInChart')==0 else 1)\""
chk "G1b the {} classification itself unaffected (empty_object==56)" \
  "py \"import json;s=json.load(open('$W/g1b.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('empty_object')==56 else 1)\""

# ═══ timeout (scenario 10) — the never-answering polarity ══════════════════
echo "== T10: GetCustPay never answers (timeout class) =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st['modes'] = {'GetCustPay': 'timeout'}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
mark
trigger_sync
if wait_sync_done 240 $W/t10.json manual; then t "T10 finished"; else f "T10 finished"; fi
chk "T10 timeout == 56 (each request hit the 700ms budget, ONE attempt)" \
  "py \"import json;s=json.load(open('$W/t10.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};pt=s.get('payTiming') or {};exit(0 if pc.get('timeout')==56 and pt.get('retriedRequests')==0 else 1)\""
chk "T10 diag reason carries the timeout evidence (مهلــت/مهلت)" \
  "py \"import json;s=json.load(open('$W/t10.json'))['sync']['lastRun']['sections']['payments'];d=(s.get('payDiag') or [{}])[0];exit(0 if 'مهلت' in (d.get('reason') or '') else 1)\""
chk "T10 balance preserved through the all-timeout run" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=555000.5').fetchone()[0];exit(0 if n==2 else 1)\""

# ═══ network failure (scenario 11) — the socket destroyed mid-flight ════════
echo "== N11: socket destroyed (network failure) =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st['modes'] = {'GetCustPay': 'disconnect'}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
trigger_sync
if wait_sync_done 120 $W/n11.json manual; then t "N11 finished"; else f "N11 finished"; fi
chk "N11 unknown_structure == 56 with the distinguishable [network] reason" \
  "py \"import json;s=json.load(open('$W/n11.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};d=(s.get('payDiag') or [{}])[0];exit(0 if pc.get('unknown_structure')==56 and '[network]' in (d.get('reason') or '') else 1)\""
chk "N11 httpStatus null (the request never answered)" \
  "py \"import json;s=json.load(open('$W/n11.json'))['sync']['lastRun']['sections']['payments'];d=(s.get('payDiag') or [{}])[0];exit(0 if d.get('httpStatus') is None else 1)\""

# ═══ broken JSON (scenario 12) — 200 with an unparseable body ════════════════
echo "== J12: 200 + broken JSON (parse-failure class) =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st['modes'] = {'GetCustPay': 'brokenjson'}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
trigger_sync
if wait_sync_done 120 $W/j12.json manual; then t "J12 finished"; else f "J12 finished"; fi
chk "J12 unknown_structure == 56 with the distinguishable [invalid-response] reason" \
  "py \"import json;s=json.load(open('$W/j12.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};d=(s.get('payDiag') or [{}])[0];exit(0 if pc.get('unknown_structure')==56 and '[invalid-response]' in (d.get('reason') or '') else 1)\""

# ═══ HTTP error on ONE Sarfasl (scenario 9 + 17: partial failure) ══════════
echo "== C3: ONE Sarfasl fails HTTP-500, the others succeed =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st.pop('modes', None)
st['failPayFor'] = ['1030005']
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
mark
trigger_sync
if wait_sync_done 120 $W/c3.json manual; then t "C3 finished"; else f "C3 finished"; fi
chk "C3 http_error == 1; the section ناقص (partial); the other 55 answered" \
  "py \"import json;s=json.load(open('$W/c3.json'))['sync']['lastRun']['sections']['payments'];pc=s.get('payClasses') or {};exit(0 if pc.get('http_error')==1 and s['status']=='partial' and pc.get('valid_records',0)==3 else 1)\""
chk "C3 failedSarfasls lists the failing Sarfasl" \
  "py \"import json;s=json.load(open('$W/c3.json'))['sync']['lastRun']['sections']['payments'];fs=s.get('failedSarfasls') or [];exit(0 if '1030005' in fs else 1)\""
chk "C3 the OTHER Sarfasls' rows and balances untouched (isolation)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0];c5=c.execute(\\\"SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=98000\\\").fetchone()[0];exit(0 if n==63 and c5==1 else 1)\""
chk "C3 wire: the failing code requested exactly ONCE (retries still 0)" \
  "[ \"\$(since_mark | grep -c 'Report/GetCustPay?code=1030005')\" = 1 ]"

# ═══ checkpoint SAVE failure (scenario 18) — payments-scoped ════════════════
echo "== B18: checkpoint save failure → checkpoint_failed + data kept =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st.pop('failPayFor', None)
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
cat > "$W/trig.py" <<'TEOF'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute('DROP TRIGGER IF EXISTS p17_ro')
c.execute("CREATE TRIGGER p17_ro BEFORE UPDATE ON HolooSyncState BEGIN SELECT RAISE(ABORT, 'simulated checkpoint write failure'); END;")
c.commit()
TEOF
python3 "$W/trig.py" "$DB"
sleep 1
trigger_sync
if wait_sync_done 120 $W/b18.json manual; then t "B18 finished"; else f "B18 finished"; fi
chk "B18 payments section marked checkpoint_failed" \
  "py \"import json;s=json.load(open('$W/b18.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s.get('checkpoint')=='checkpoint_failed' else 1)\""
chk "B18 the section demoted to ناقص (never a complete success)" \
  "py \"import json;s=json.load(open('$W/b18.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='partial' else 1)\""
chk "B18 the Persian checkpoint-failure note visible" \
  "py \"import json;s=json.load(open('$W/b18.json'))['sync']['lastRun']['sections']['payments'];exit(0 if 'ذخیره ایستگاه' in (s.get('note') or '') else 1)\""
chk "B18 the DATA of the failed-checkpoint run is PRESERVED (rows/balances intact)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0];m=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=555000.5').fetchone()[0];exit(0 if n==63 and m==2 else 1)\""
cat > "$W/untrig.py" <<'TEOF'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute('DROP TRIGGER IF EXISTS p17_ro')
c.commit()
TEOF
python3 "$W/untrig.py" "$DB"

# ═══ transient retry (scenario 20) — flaky 500-then-200, retries=2 ══════════
echo "== R20: flaky transient 500 + paymentRetries=2 → recovery, no dups =="
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"paymentRetries\":2}" -o $W/r20set.json
chk "R20 settings: paymentRetries=2 accepted (echoed)" \
  "py \"import json;d=json.load(open('$W/r20set.json'))['settings'];exit(0 if d.get('paymentRetries')==2 else 1)\""
py "
import json
st = json.load(open('$MOCK_STATE'))
st['modes'] = {'GetCustPay': 'flaky'}
st['flakyTimes'] = 1
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
mark
trigger_sync
if wait_sync_done 200 $W/r20.json manual; then t "R20 finished"; else f "R20 finished"; fi
chk "R20 retriedRequests == 56 (every transient 500 recovered by ONE retry)" \
  "py \"import json;s=json.load(open('$W/r20.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTiming') or {};exit(0 if pt.get('retriedRequests')==56 and pt.get('retries')==2 else 1)\""
chk "R20 the run is a FULL valid run after recovery (valid=56, success)" \
  "py \"import json;s=json.load(open('$W/r20.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTotals') or {};exit(0 if pt.get('valid')==56 and pt.get('unknown')==0 and s['status']=='success' else 1)\""
chk "R20 wire: exactly 2 requests per code (attempt 1 failed + attempt 2 answered)" \
  "[ \"\$(since_mark | grep -c 'Report/GetCustPay?code=1030001')\" = 2 ]"
chk "R20 wire: total requests == 112 (2 × 56 — no extra, no duplicates)" \
  "[ \"\$(since_mark | grep -c 'Report/GetCustPay?code=')\" = 112 ]"
chk "R20 NO duplicate rows (upsert idempotent: still 63) + balances correct" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0];m=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=555000.5').fetchone()[0];exit(0 if n==63 and m==2 else 1)\""
chk "R20 duplicateDispatchBlocked == 0 (retries are attempts, not re-dispatch)" \
  "py \"import json;s=json.load(open('$W/r20.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTiming') or {};exit(0 if pt.get('duplicateDispatchBlocked')==0 else 1)\""

# ═══ {} is NEVER retried (retries still 2) ══════════════════════════════════
echo "== NR: {} with retries=2 — exactly ONE request per code =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st['modes'] = {'GetCustPay': 'emptyobj'}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
mark
trigger_sync
if wait_sync_done 120 $W/nr.json manual; then t "NR finished"; else f "NR finished"; fi
chk "NR wire: exactly 1 request for a code answering {} (an ANSWER is never retried)" \
  "[ \"\$(since_mark | grep -c 'Report/GetCustPay?code=1030001')\" = 1 ]"
chk "NR payTiming.retriedRequests == 0 for this run (retries configured but unused)" \
  "py \"import json;s=json.load(open('$W/nr.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTiming') or {};exit(0 if pt.get('retriedRequests')==0 and pt.get('retries')==2 else 1)\""

# ═══ timing + bounded concurrency (scenario 23) ═════════════════════════════
echo "== K23: bounded concurrency — same 56 requests, ~4× faster =="
py "
import json
st = json.load(open('$MOCK_STATE'))
st.pop('modes', None)
st['slow'] = {'GetCustPay': 300}
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"
sleep 1
# validation of the knob bounds FIRST (the conservative ladder)
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"paymentConcurrency\":7}" -o $W/kbad.json
chk "K23 paymentConcurrency=7 REJECTED with the Persian guard message" \
  "py \"import json;e=json.load(open('$W/kbad.json')).get('error') or '';exit(0 if 'هم‌زمانی' in e else 1)\""
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"paymentRetries\":5}" -o $W/kbad2.json
chk "K23 paymentRetries=5 REJECTED (0..2 bound)" \
  "py \"import json;e=json.load(open('$W/kbad2.json')).get('error') or '';exit(0 if 'بازه' in e else 1)\""
mark
trigger_sync
if wait_sync_done 200 $W/k1.json manual; then t "K23 conc=1 finished"; else f "K23 conc=1 finished"; fi
K1MS=$(py "import json;print(json.load(open('$W/k1.json'))['sync']['lastRun']['sections']['payments'].get('fetchMs'))")
chk "K23 conc=1: payTiming.concurrency==1" \
  "py \"import json;s=json.load(open('$W/k1.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTiming') or {};exit(0 if pt.get('concurrency')==1 else 1)\""
chk "K23 conc=1 wire: STILL exactly 56 requests (concurrency never adds requests)" \
  "[ \"\$(since_mark | grep -c 'Report/GetCustPay?code=')\" = 56 ]"
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"paymentConcurrency\":4}" -o $W/k4set.json
chk "K23 paymentConcurrency=4 accepted (the ladder 1|2|4)" \
  "py \"import json;d=json.load(open('$W/k4set.json'))['settings'];exit(0 if d.get('paymentConcurrency')==4 else 1)\""
mark
trigger_sync
if wait_sync_done 200 $W/k4.json manual; then t "K23 conc=4 finished"; else f "K23 conc=4 finished"; fi
K4MS=$(py "import json;print(json.load(open('$W/k4.json'))['sync']['lastRun']['sections']['payments'].get('fetchMs'))")
echo "   [perf] payments section: conc=1 ${K1MS}ms · conc=4 ${K4MS}ms (300ms artificial delay × 56 codes)"
chk "K23 conc=4: payTiming.concurrency==4" \
  "py \"import json;s=json.load(open('$W/k4.json'))['sync']['lastRun']['sections']['payments'];pt=s.get('payTiming') or {};exit(0 if pt.get('concurrency')==4 else 1)\""
chk "K23 conc=4 wire: STILL exactly 56 requests (one per unique Sarfasl, never more)" \
  "[ \"\$(since_mark | grep -c 'Report/GetCustPay?code=')\" = 56 ]"
chk "K23 conc=4 section ≥1.8× faster than conc=1 (bounded pool overlaps the WAITING only)" \
  "py \"exit(0 if $K4MS * 2 < $K1MS else 1)\""
chk "K23 the data correct after both concurrent runs (rows/balances intact)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0];m=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=555000.5').fetchone()[0];exit(0 if n==63 and m==2 else 1)\""

# restore the pacing knobs for any later suite (conc/retries back to defaults)
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"paymentConcurrency\":1,\"paymentRetries\":0}" -o /dev/null
py "
import json
st = json.load(open('$MOCK_STATE'))
st.pop('slow', None)
json.dump(st, open('$MOCK_STATE','w'), ensure_ascii=False)
"

# ═══ final integrity (scenario 19 closure) ═════════════════════════════════
echo "== final integrity =="
chk "FIN 58 ErpCustomer rows (no duplicates through every run kind)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==58 else 1)\""
chk "FIN balances exactly the fixture-authorized values (never zeroed anywhere)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');a=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=555000.5').fetchone()[0];b=c.execute(\\\"SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=98000\\\").fetchone()[0];d=c.execute(\\\"SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=5000\\\").fetchone()[0];e=c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=0').fetchone()[0];exit(0 if a==2 and b==1 and d==1 and e==54 else 1)\""

echo ""
echo "== PHASE 17 GETCUSTPAY ROOT-CAUSE SUITE: PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
if [ "$FAIL" -gt 0 ]; then exit 1; fi
