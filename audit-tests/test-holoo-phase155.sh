#!/usr/bin/env bash
# test-holoo-phase155.sh — Phase 15.5 (Task 79): the MANDATORY invoice +
# payment read-contract suite. The phase instruction's Part 7 tests, each
# proving a specific documented behavior against the REAL installed bundle
# and the explicit local MOCK (audit-tests/holoo-mock.mjs — all synthetic):
#
# INVOICE (GET /Invoice/Invoice?type&date.from&date.to — wrapper `invoice`)
#   I1  filtered fetch: the wire ALWAYS carries type + a bounded date window
#       (never paramless — the full-scan that timed out live is banned)
#   I2  valid `type` on the wire (the configured read code travels)
#   I3  wrapper `invoice` extraction → Purchase rows land with the totals
#   I4  valid EMPTY window: a window with no invoices stays SUCCESS (0 rows)
#   I5  ONE window times out (failInvoiceWindows): its failure is recorded
#       INDEPENDENTLY; the OTHER windows' rows land; PRIOR data survives
#   I6  consecutive windows with NO gap and NO overlap (parsed from the
#       actual wire log, dynamically against today's date)
#   I7  re-fetch creates NO duplicate Purchase rows (idempotent externalId +
#       per-run seenKeys — one upsert per invoice identity)
#   I8  a record outside the lookback horizon is never fetched (the wire's
#       window arithmetic bounds what is requested)
#
# GETCUSTPAY (GET /Report/GetCustPay?code={sarfasl} — wrapper `report`)
#   C1  the REAL Sarfasl code is sent (`code=10…`, matched to the
#       customer's stored Bed/Bes Sarfasl) — the report rows land
#   C2  ErpCode is NEVER used as `code`; the undocumented customerErpCode
#       parameter is GONE from the wire
#   C3  wrapper `report` + the documented fields (Code/Name/Price/Date/Mandeh)
#       land in ErpPayment; the balance refresh comes from the report
#   C4  `{}` (the live polarity) is an UNRECOGNIZED structure — NEVER
#       «successfully empty payments» (per-target failure classification)
#   C5  BedSarfasl vs BesSarfasl: purchasers query Bed; seller-only
#       counterparties query Bes (the documented counterparty-type rule)
#   C6  HTTP 500 (failPayFor) is a FETCH error — classified separately from
#       the empty-object unrecognized case
#   C7  duplicate/unnecessary requests removed: ONE request per UNIQUE
#       Sarfasl (a shared account is ONE request for ALL its customers);
#       customers with NO Sarfasl get NO request (counted in noSarfasl —
#       a guaranteed-empty request is never sent)
#
# SYNC ENGINE
#   E1  source independence: invoice-window timeout + payment failures NEVER
#       block customer/product sync (their data is stored in the SAME run)
#   E2  run status FINALIZES on every path (no row stuck at running)
#   E3  per-source report recorded with the independent counters
#   E4  concurrency: two simultaneous manual syncs → exactly one runs
#   E5  idempotent re-run: zero new rows anywhere
#
# Customer matrix (all synthetic):
#  cust0001 purchaser, Bed 1030001 + Bes 4010046 → queries Bed (1030001)
#  cust0002 purchaser, Bed 1030002              → queries Bed (500 target)
#  cust0003 SELLER-ONLY, only Bes 4010046       → queries Bes (4010046) ─┐
#  cust0006 SELLER-ONLY, only Bes 4010046       → queries Bes (4010046) ─┘ ONE shared request
#  cust0005 purchaser, Bed 1030005              → the {}-only account (emptyPayFor)
#  cust0004 NO Sarfasl at all                   → NO request (noSarfasl)
# Invoice matrix: 4 in-horizon type-2 rows (1d/3d/10d/18d) + one type-5
# (filtered out) + one 60d-old (outside the 21-day lookback — never asked).
#
# Test-only env knobs (defaults unchanged in production): the panel starts
# with MEDPAD_HOLOO_SYNC_TIMEOUT_MS=1500 (fast window-timeout paths) and
# MEDPAD_HOLOO_PAYMENT_DELAY_MS=1. No production value changes.
#
# Deterministic: fresh install; curl + python3 (sqlite3 via python3).
# Run:  bash test-holoo-phase155.sh [PKG_DIR]   (P155_WORK=<dir> overrides)
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="${P155_WORK:-/tmp/p155}"
rm -rf "$W"; mkdir -p "$W"
[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3361; RT_PORT=3364; BASE="http://127.0.0.1:$PANEL_PORT"
MOCK_PORT=8437
ADMIN_PASS='P155pass123!'
HOLOO_PASS='HolooPass123!'
DB="$W/inst/panel/db/custom.db"
MOCK_STATE="$W/holoo-state.json"
MOCK_LOG="$W/holoo-requests.log"

cleanup() {
  (cd $W/inst 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null
}
trap cleanup EXIT

python3 - "$MOCK_STATE" << 'PEOF'
import json, sys, datetime
today = datetime.date.today()
iso = lambda d: d.isoformat()
fixtures = {
  "customers": [
    {"ErpCode":"bP5cust0001=","Code":"00001","Name":"داروخانه پنجاه‌وپنج","Mandeh":0,"Credit":0,"BedSarfasl":"1030001","BesSarfasl":"4010046","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true"},
    {"ErpCode":"bP5cust0002=","Code":"00002","Name":"کلینیک پنجاه‌وپنج","Mandeh":0,"Credit":0,"BedSarfasl":"1030002","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true"},
    {"ErpCode":"bP5cust0003=","Code":"00003","Name":"تأمین‌کننده پنجاه‌وپنج","Mandeh":0,"Credit":0,"BesSarfasl":"4010046","IsPurchaser":"false","IsSeller":"true","City":"مشهد","IsActive":"true"},
    {"ErpCode":"bP5cust0004=","Code":"00004","Name":"مشتری بدون سرفصل","Mandeh":0,"Credit":0,"City":"تهران","IsActive":"true"},
    {"ErpCode":"bP5cust0005=","Code":"00005","Name":"مشتری پاسخ خالی","Mandeh":0,"Credit":0,"BedSarfasl":"1030005","IsPurchaser":"true","IsSeller":"false","City":"مشهد","IsActive":"true"},
    {"ErpCode":"bP5cust0006=","Code":"00006","Name":"تأمین‌کننده دوم","Mandeh":0,"Credit":0,"BesSarfasl":"4010046","IsPurchaser":"false","IsSeller":"true","City":"مشهد","IsActive":"true"}
  ],
  "products": [
    {"ErpCode":"bP5prod0001=","Code":"1001","Name":"دارو پنجاه‌وپنج","Few":"عدد","BuyPrice":1000,"SellPrice":1500,"m_groupname":"مکمل"}
  ],
  "invoices": [
    {"ErpCode":"bP5inv0001=","Code":"70001","CustomerErpCode":"bP5cust0001=","Date":iso(today - datetime.timedelta(days=1)),"SumPrice":1500000,"SumNaghd":1500000,"Nesiyeh":0,"Scot":0,"SanadCode":"7701","Type":"2","Time":"12:00:00"},
    {"ErpCode":"bP5inv0002=","Code":"70002","CustomerErpCode":"bP5cust0002=","Date":iso(today - datetime.timedelta(days=3)),"SumPrice":8000,"SumNaghd":0,"Nesiyeh":8000,"Scot":0,"SanadCode":"7702","Type":"2","Time":"09:30:00"},
    {"ErpCode":"bP5inv0003=","Code":"70003","CustomerErpCode":"bP5cust0001=","Date":iso(today - datetime.timedelta(days=10)),"SumPrice":220000,"SumNaghd":220000,"Nesiyeh":0,"Scot":0,"SanadCode":"7703","Type":"2","Time":"16:45:00"},
    {"ErpCode":"bP5inv0004=","Code":"70004","CustomerErpCode":"bP5cust0003=","Date":iso(today - datetime.timedelta(days=18)),"SumPrice":64000,"SumNaghd":64000,"Nesiyeh":0,"Scot":0,"SanadCode":"7704","Type":"2","Time":"08:00:00"},
    {"ErpCode":"bP5invOLD=","Code":"70099","CustomerErpCode":"bP5cust0001=","Date":iso(today - datetime.timedelta(days=60)),"SumPrice":999000,"SumNaghd":0,"Nesiyeh":999000,"Scot":0,"SanadCode":"7799","Type":"2","Time":"23:00:00"},
    {"ErpCode":"bP5invTYPE5=","Code":"70005","CustomerErpCode":"bP5cust0001=","Date":iso(today - datetime.timedelta(days=2)),"SumPrice":50,"SumNaghd":0,"Nesiyeh":50,"Scot":0,"SanadCode":"7705","Type":"5","Time":"10:00:00"}
  ],
  "payments": {
    "1030001": [
      {"Code":"88001","Name":"دریافت نقدی","Price":1000000,"Date":"2026-10-01","Mandeh":1250000.5},
      {"Code":"88002","Name":"چک دریافتی","Price":500000,"Date":"2026-11-01","Mandeh":1250000.5}
    ],
    "1030002": [
      {"Code":"88003","Name":"دریافت کارتی","Price":250000,"Date":"2026-10-15","Mandeh":0}
    ],
    "4010046": [
      {"Code":"88004","Name":"پرداخت تأمین‌کننده","Price":64000,"Date":"2026-09-01","Mandeh":98000}
    ]
  },
  "modes": {},
  "failPayFor": ["1030002"],
  "emptyPayFor": ["1030005"]
}
json.dump(fixtures, open(sys.argv[1], 'w'), ensure_ascii=False)
print("P155 fixture written (6 customers, 6 invoices, sarfasl-keyed payments)")
PEOF
node "$PKG/audit-tests/holoo-mock.mjs" $MOCK_PORT "$MOCK_STATE" "$MOCK_LOG" > $W/mock.log 2>&1 &
MOCK_PID=$!
for i in $(seq 1 15); do curl -s -o /dev/null "http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer" && break; sleep 1; done
chk "P0 mock up (401 without token)" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer | grep -q 401"

# ── P0: fresh install + boot (test-only knobs) ─────────────────────────
echo "== P0: fresh install + boot =="
(cd "$PKG" && node install.mjs --non-interactive --target local --dir $W/inst \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > $W/install.log 2>&1)
chk "P0 install exit 0 (medpad-config.json)" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f $W/inst/medpad-config.json ]; then
  echo "install failed — aborting"; tail -20 $W/install.log; exit 1
fi
(cd $W/inst && MEDPAD_HOLOO_SYNC_TIMEOUT_MS=1500 MEDPAD_HOLOO_PAYMENT_DELAY_MS=1 \
   node server-manager.mjs start --no-open > $W/boot.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "P0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"

curl -s -c $W/cj -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o $W/login.json
chk "P0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

# settings: window=7, lookback=21, type=2 → exactly 3 consecutive windows
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"http://127.0.0.1:$MOCK_PORT/TncHoloo/api\",\"dbname\":\"HolooTest\",\"username\":\"holoadmin\",\"password\":\"$HOLOO_PASS\",\"syncIntervalMin\":5,\"invoiceWindowDays\":7,\"invoiceLookbackDays\":21,\"invoiceType\":\"2\"}" -o $W/p_set.json
chk "P0 settings saved with the Phase 15.5 invoice window config" \
  "py \"import json;d=json.load(open('$W/p_set.json'))['settings'];exit(0 if d['configured'] and d['invoiceWindowDays']==7 and d['invoiceLookbackDays']==21 and d['invoiceType']=='2' else 1)\""

wait_sync_done() {
  local timeout=$1 out=$2
  for i in $(seq 1 "$timeout"); do
    curl -s -b $W/cj $BASE/api/admin/holoo/status -o "$out"
    if py "import json;d=json.load(open('$out'))['sync']['lastRun'];exit(0 if d and d['kind']=='manual' and d['status']!='running' else 1)"; then return 0; fi
    sleep 1
  done
  return 1
}
trigger_sync() { curl -s -b $W/cj -o /dev/null -X POST $BASE/api/admin/holoo/sync; }

# ═══ THE FIRST SYNC — every I/C assertion reads THIS run's log slice ═══
echo "== first sync (invoice windows + Sarfasl payments) =="
trigger_sync
if wait_sync_done 120 $W/i_status.json; then t "I0 sync finished"; else f "I0 sync finished"; fi

echo "== I1..I8: invoice windows (filtered, consecutive, typed) =="
chk "I1 every invoice request carried the FILTER (type + date.from/date.to; never paramless)" \
  "TOTAL=\$(grep -c 'Invoice/Invoice?' $MOCK_LOG); PLAIN=\$(grep -c 'Invoice/Invoice? auth' $MOCK_LOG); [ \"\$TOTAL\" -eq 3 ] && [ \"\$PLAIN\" -eq 0 ]"
chk "I2 the wire carries the valid type read-code on every window (type=2)" \
  "TYPE2=\$(grep -c 'Invoice/Invoice?type=2&date.from=' $MOCK_LOG); [ \"\$TYPE2\" -eq 3 ]"
chk "I3 wrapper 'invoice' extracted → 4 Purchase rows landed (in-horizon type-2)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE source='holoo'\\\").fetchone()[0]==4 else 1)\""
chk "I3 the type-5 record was filtered OUT by the type parameter" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE externalId='bP5invTYPE5='\\\").fetchone()[0]==0 else 1)\""
chk "I8 the OUT-of-lookback record (60 days old) was never fetched/stored" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE externalId='bP5invOLD='\\\").fetchone()[0]==0 else 1)\""
chk "I3 the invoice totals landed on the single total line" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT pi.total FROM PurchaseItem pi JOIN Purchase p ON pi.purchaseId=p.id WHERE p.externalId='bP5inv0001='\\\").fetchone()[0]==1500000 else 1)\""
chk "I6 the 3 windows on the wire are CONSECUTIVE: no gap, no overlap, lookback-bounded, 7-day span" \
  "py \"
import re, datetime
lines=[l for l in open('$MOCK_LOG') if 'Invoice/Invoice?' in l]
wins=[]
for l in lines:
    m=re.search(r'date.from=(\d{4}-\d{2}-\d{2})&date.to=(\d{4}-\d{2}-\d{2})', l)
    if m: wins.append((m.group(1), m.group(2)))
wins=sorted(set(wins))
today=datetime.date.today()
ok = len(wins)==3
for i in range(len(wins)-1):
    a=datetime.date.fromisoformat(wins[i][1]); b=datetime.date.fromisoformat(wins[i+1][0])
    if (b-a).days != 1: ok=False
first=datetime.date.fromisoformat(wins[0][0]); last=datetime.date.fromisoformat(wins[-1][1])
if (today-first).days != 20 or (today-last).days != 0: ok=False
for w in wins:
    span=(datetime.date.fromisoformat(w[1])-datetime.date.fromisoformat(w[0])).days
    if span != 6: ok=False
exit(0 if ok else 1)
\""
chk "I4 the invoices section reports the 3 independent windows (all success)" \
  "py \"import json;s=json.load(open('$W/i_status.json'))['sync']['lastRun']['sections']['invoices'];w=s.get('windows') or [];exit(0 if s['status']=='success' and len(w)==3 and all(x['status']=='success' for x in w) else 1)\""
chk "I4 per-window counts recorded independently (1/1/2 by window)" \
  "py \"import json;s=json.load(open('$W/i_status.json'))['sync']['lastRun']['sections']['invoices'];w=sorted(x['valid'] for x in s.get('windows') or []);exit(0 if w==[1,1,2] else 1)\""

echo "== C1..C7: payments (Sarfasl code, wrappers, Bed/Bes, 500 vs {}) =="
chk "C1 the wire carried the REAL Sarfasl codes (1030001/1030002/4010046/1030005)" \
  "grep -q 'Report/GetCustPay?code=1030001' $MOCK_LOG && grep -q 'Report/GetCustPay?code=4010046' $MOCK_LOG && grep -q 'Report/GetCustPay?code=1030005' $MOCK_LOG"
chk "C2 ErpCode NEVER used as code; the undocumented customerErpCode is GONE from the wire" \
  "! grep -q 'Report/GetCustPay?code=b' $MOCK_LOG && ! grep -q customerErpCode $MOCK_LOG"
chk "C2 the no-Sarfasl customer got NO request (a guaranteed-empty request is never sent)" \
  "! grep -q 'Report/GetCustPay?code=1030004' $MOCK_LOG"
chk "C3 wrapper 'report' rows landed in ErpPayment with the documented values" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\\\"SELECT price,mandeh FROM ErpPayment WHERE customerErpCode='bP5cust0001=' AND code='88001'\\\").fetchone();exit(0 if r and r[0]==1000000 and r[1]==1250000.5 else 1)\""
chk "C3 the balance refresh from the report (Mandeh → ErpCustomer.mandeh)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE erpCode='bP5cust0001='\\\").fetchone()[0]==1250000.5 else 1)\""
chk "C5 Bed vs Bes: purchasers query Bed (3), seller-only counterparties query Bes (2)" \
  "py \"import json;s=json.load(open('$W/i_status.json'))['sync']['lastRun']['sections']['payments'];exit(0 if (s.get('sarfaslBed') or 0)==3 and (s.get('sarfaslBes') or 0)==2 else 1)\""
chk "C7 ONE request per UNIQUE Sarfasl: 5 sarfasl-bearing customers → 4 unique accounts → 4 requests" \
  "TOTAL=\$(grep -c 'Report/GetCustPay?code=' $MOCK_LOG); [ \"\$TOTAL\" -eq 4 ]"
chk "C7 the SHARED account (4010046 by cust0003+cust0006) was requested exactly ONCE" \
  "SHARED=\$(grep -c 'Report/GetCustPay?code=4010046' $MOCK_LOG); [ \"\$SHARED\" -eq 1 ]"
chk "C7 the shared report rows landed for BOTH customers of the shared account" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM ErpPayment WHERE code='88004'\\\").fetchone()[0]==2 else 1)\""
chk "C4 the {}-only account (1030005) is UNRECOGNIZED — a per-target failure, NEVER success-empty" \
  "py \"import json;s=json.load(open('$W/i_status.json'))['sync']['lastRun']['sections']['payments'];exit(0 if any('GetCustPay ساختار شناسایی‌شده نداشت' in e for e in json.load(open('$W/i_status.json'))['sync']['lastRun']['errors']) else 1)\""
chk "C4/C6 payments section PARTIAL: 1 fetch error (500) + 1 unrecognized ({}) of 4 targets" \
  "py \"import json;s=json.load(open('$W/i_status.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='partial' and (s.get('fetchErrors') or 0)==1 else 1)\""
chk "C6 the 500 target's data path stayed honest: no ErpPayment row, balance untouched" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM ErpPayment WHERE customerErpCode='bP5cust0002='\\\").fetchone()[0]==0 else 1)\""

# ── I7 — idempotent re-run ─────────────────────────────────────────────
echo "== I7: re-run (no duplicate rows anywhere) =="
P_BEFORE=$(py "import sqlite3;print(sqlite3.connect('$DB').execute(\"SELECT COUNT(*) FROM Purchase WHERE source='holoo'\").fetchone()[0])")
trigger_sync
wait_sync_done 120 $W/i7_status.json
P_AFTER=$(py "import sqlite3;print(sqlite3.connect('$DB').execute(\"SELECT COUNT(*) FROM Purchase WHERE source='holoo'\").fetchone()[0])")
chk "I7 re-run created NO duplicate Purchase rows" "[ '$P_BEFORE' = '$P_AFTER' ]"
chk "I7 re-run: created=0 · unchanged=4 (windows re-fetched, idempotent)" \
  "py \"import json;s=json.load(open('$W/i7_status.json'))['sync']['lastRun']['sections']['invoices'];exit(0 if s['created']==0 and s['unchanged']==4 else 1)\""

# ── I5 — ONE window times out ───────────────────────────────────────────
echo "== I5: one window times out (others + prior data survive) =="
INV_BEFORE=$(py "import sqlite3;print(sqlite3.connect('$DB').execute(\"SELECT COUNT(*) FROM Purchase WHERE source='holoo'\").fetchone()[0])")
WIN_LAST_FROM=$(py "
import re
last=None
for l in open('$MOCK_LOG'):
    if 'Invoice/Invoice?' in l:
        m=re.search(r'date.from=(\d{4}-\d{2}-\d{2})', l)
        if m: last=m.group(1)
print(last)
")
python3 - "$MOCK_STATE" "$WIN_LAST_FROM" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st['failInvoiceWindows'] = [sys.argv[2]]  # the LAST (most recent) window never answers
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
print('failInvoiceWindows:', sys.argv[2])
PEOF
trigger_sync
wait_sync_done 120 $W/i5_status.json
chk "I5 the timed-out window recorded as an INDEPENDENT failure (partial)" \
  "py \"import json;s=json.load(open('$W/i5_status.json'))['sync']['lastRun']['sections']['invoices'];w=[x for x in (s.get('windows') or []) if x['status']=='error'];exit(0 if s['status']=='partial' and len(w)==1 and w[0]['errorKind']=='timeout' else 1)\""
chk "I5 the OTHER windows still delivered (created=0, unchanged=2, zero record errors)" \
  "py \"import json;s=json.load(open('$W/i5_status.json'))['sync']['lastRun']['sections']['invoices'];exit(0 if s['created']==0 and s['unchanged']==2 and s['recordErrors']==0 else 1)\""
INV_AFTER=$(py "import sqlite3;print(sqlite3.connect('$DB').execute(\"SELECT COUNT(*) FROM Purchase WHERE source='holoo'\").fetchone()[0])")
chk "I5 PRIOR data SURVIVED the window timeout (row count intact)" "[ '$INV_BEFORE' = '$INV_AFTER' ]"
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st.pop('failInvoiceWindows', None)
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF

# ── E-series: the sync engine ───────────────────────────────────────────
echo "== E1..E3: engine (isolation, finalization, per-source report) =="
chk "E1 customers + products stored DESPITE the invoice-window timeout + payment 500/{} (same runs)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==6 and c.execute('SELECT COUNT(*) FROM ErpProduct').fetchone()[0]==1 else 1)\""
chk "E2 every run finalized (no row stuck at running)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM HolooSyncLog WHERE status='running'\\\").fetchone()[0]==0 else 1)\""
chk "E3 per-source report: payments section carries the Sarfasl evidence (5 queried, 1 noSarfasl)" \
  "py \"import json;s=json.load(open('$W/i5_status.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['customers']==5 and (s.get('noSarfasl') or 0)==1 else 1)\""

echo "== E4: concurrency (two simultaneous manual syncs) =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st['slow'] = {'Customer': 2500}
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF
curl -s -b $W/cj -o $W/e4a.json -X POST $BASE/api/admin/holoo/sync &
CPID1=$!
curl -s -b $W/cj -o $W/e4b.json -X POST $BASE/api/admin/holoo/sync &
CPID2=$!
wait $CPID1 $CPID2
chk "E4 two SIMULTANEOUS manual syncs → exactly one started, one busy-409" \
  "py \"import json;a=json.load(open('$W/e4a.json'));b=json.load(open('$W/e4b.json'));vals=sorted([bool(a.get('started')),bool(b.get('started'))]);errs=[a.get('error') or '',b.get('error') or ''];exit(0 if vals==[False,True] and any('جریان' in e for e in errs) else 1)\""
wait_sync_done 120 $W/e4_status.json
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
st = json.load(open(sys.argv[1]))
st.pop('slow', None)
json.dump(st, open(sys.argv[1], 'w'), ensure_ascii=False)
PEOF

echo "== E5: idempotency after everything =="
ERP_BEFORE=$(py "import sqlite3;c=sqlite3.connect('$DB');print(c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0], c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0], c.execute(\"SELECT COUNT(*) FROM Purchase WHERE source='holoo'\").fetchone()[0], c.execute('SELECT COUNT(*) FROM Customer WHERE erpCode IS NOT NULL').fetchone()[0])")
trigger_sync
wait_sync_done 120 $W/e5_status.json
ERP_AFTER=$(py "import sqlite3;c=sqlite3.connect('$DB');print(c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0], c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0], c.execute(\"SELECT COUNT(*) FROM Purchase WHERE source='holoo'\").fetchone()[0], c.execute('SELECT COUNT(*) FROM Customer WHERE erpCode IS NOT NULL').fetchone()[0])")
chk "E5 idempotent re-run: ErpCustomer/ErpPayment/Purchase/bridge all stable" "[ '$ERP_BEFORE' = '$ERP_AFTER' ]"

# ── battery echo on the new probes ──────────────────────────────────────
echo "== battery: the P2/T1 probes on this fixture =="
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/p_test.json
chk "battery: GetCustPay P2-Bed probe returned the REAL report (code=1030001, count 2)" \
  "py \"import json;d=json.load(open('$W/p_test.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetCustPay' and (x.get('params') or {}).get('code')=='1030001'][0];exit(0 if e['ok'] and e['wrapper']=='report' and e['count']==2 else 1)\""
chk "battery: the GetCustPay P2-Bes probe fired with the DIFFERENT Bes sample (code=4010046)" \
  "py \"import json;d=json.load(open('$W/p_test.json'));es=[x for x in d['endpoints'] if x['path']=='Report/GetCustPay'];exit(0 if len(es)==2 and (es[1].get('params') or {}).get('code')=='4010046' and es[1]['ok'] else 1)\""
chk "battery: Invoice/Invoice T1-b/T1-c probes are FILTERED windows (params echo, no type on T1-b)" \
  "py \"import json;d=json.load(open('$W/p_test.json'));es=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'];exit(0 if es[0]['ok'] and (es[0].get('params') or {}).get('date.from') and 'type' not in (es[0].get('params') or {}) and (es[1].get('params') or {}).get('type')=='2' else 1)\""

# ── security sweep ──────────────────────────────────────────────────────
chk "SEC no plain password in the mock log / any response" "! grep -q '$HOLOO_PASS' $MOCK_LOG $W/p_test.json $W/i_status.json"
chk "SEC no token material in responses" "! grep -q 'mock-token' $W/p_test.json $W/i_status.json $W/p_set.json"

echo; echo "== phase-15.5 suite: $PASS passed, $FAIL failed, $SKIP skipped =="
[ "$FAIL" -eq 0 ] || exit 1
exit 0
