#!/usr/bin/env bash
# test-holoo-kardex.sh — Phase 15.2 (Task 76): the LIVE Holoo customer
# account statement (کاردکس سرفصل) — statement parser/arithmetic/repair +
# the admin holoo-statement route + account mapping + cache/refresh +
# authorization, all against the REAL installed bundle with the EXPLICIT
# local MOCK of the Holoo service (audit-tests/holoo-mock.mjs, extended
# with the two VERIFIED Report endpoints). The REAL fixture
# tools/Holoo-Kardex-1030026.json (the owner's original live evidence,
# 718 records) is the parser/encoding regression input — assertions touch
# aggregates/structure only, never printing customer data.
#
#   K0  fresh install + boot; ErpCustomer bedSarfasl/besSarfasl columns
#       (boot ALTER/template.db); admin login; sync captures the Sarfasl codes
#   K1  account mapping debit-first (both codes → bedSarfasl) + credit-only
#       (besSarfasl) + the report wrapper parse ({"report":[…]}) → rows
#   K2  EMPTY report array → a VALID empty statement (not an error)
#   K3  malformed responses: unrecognized envelope → 502 invalid-response
#       (never an empty statement); non-JSON body → 502 invalid-response
#   K4  EXACT financial arithmetic on the REAL fixture: Bed 164344005026 /
#       Bes 166980104110 / net −2636099084 — the owner's verified numbers
#   K5  DESCENDING api records → CHRONOLOGICAL statement; running-balance
#       recurrence (balance_i = balance_{i−1} + Bed − Bes) exact on fixture
#   K6  REPEATED Code values: 718 rows kept, 593 unique — never deduplicated
#   K7  Persian mojibake repair: synthetic mojibake → Persian; already-correct
#       Persian unchanged; Latin/numbers unchanged; fixture: all 718 comments
#       C1-control-free; Sarfasl Name repaired too
#   K8  missing accounting codes → available:false no-account-code; unlinked
#       MedPad customer → not-linked; unknown customer → 404
#   K9  date-range filtering (Jalali + Persian digits); range sums distinct
#       from the current balance; inverted/malformed range → 400;
#       count validation (0/abc/9999 → 400); count=2 truncates the OLDEST tail
#       while the newest running balance still equals the authoritative Price
#   K10 API timeout: mock never-responds → 502 errorKind=timeout (within the
#       shrunken statement budget); auth failure (wrong dbname) → 502 auth
#   K11 cache + refresh: miss → hit (same fetchedAt, ONE mock kardex fetch);
#       refresh=1 → new fetch + new fetchedAt; TTL expiry → miss
#   K12 single-flight: two CONCURRENT requests → ONE mock Kardex fetch
#   K13 authorization: 401 without the admin session
#   K14 security sweep: no password/token in ANY statement response; no
#       Authorization material; statement requests persist ZERO financial
#       records (ErpPayment count unchanged) — never stored as duplicates;
#       all traffic is READ-ONLY GET (mock log has no POST beyond Login)
#   K15 Sarfasl row absent → anchored=false + explicit Persian warning;
#       balance null; relative balances served honestly
#   K16 invalid financial data (fractional Rial) → 502 invalid-data (honest
#       refusal, never silent rounding)
#   K17 the route + dialog + client chunks ship in the installed bundle
#
# Deterministic: fresh install; curl + python3 (sqlite3 via python3).
# Run:  bash test-holoo-kardex.sh [PKG_DIR]   (HK_WORK=<dir> overrides)
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="${HK_WORK:-/tmp/thk}"
rm -rf "$W"; mkdir -p "$W"
[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3371; RT_PORT=3374; BASE="http://127.0.0.1:$PANEL_PORT"
MOCK_PORT=8411
ADMIN_PASS='HKpass123!'
HOLOO_PASS='HolooPass123!'
DB="$W/inst/panel/db/custom.db"
MOCK_STATE="$W/holoo-state.json"
MOCK_LOG="$W/holoo-requests.log"

cleanup() {
  (cd $W/inst 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null
}
trap cleanup EXIT

# ── the MOCK Holoo service (explicit, local, labelled) ─────────────────
# customers: 0001 BOTH sarfasl codes (bed must win) · 0002 credit-only ·
# 0003 (blacklisted) NO sarfasl code. Synthetic kardex data is DESCENDING
# (newest first — the verified live order); the REAL fixture is injected
# for K4–K7. Mojibake strings are latin-1-mis-decoded UTF-8, exactly the
# live fixture's corruption class (JSON \u00XX escapes for the C1 controls).
# the mojibake strings are generated PROGRAMMATICALLY (a Persian string's
# UTF-8 bytes latin-1-decoded — exactly the live fixture's corruption class)
py "
moj = lambda t: t.encode('utf-8').decode('latin1')
import json
state = {
  'customers': [
    {'ErpCode':'bKDXcust0001=','Code':'00001','Name':'داروخانه نمونه یک','Mandeh':0,'Credit':0,'BedSarfasl':'1030001','BesSarfasl':'1030009','City':'مشهد','Ostan':'خراسان رضوی','IsActive':True},
    {'ErpCode':'bKDXcust0002=','Code':'00002','Name':'کلینیک نمونه دو','Mandeh':0,'Credit':0,'BesSarfasl':'1030002','City':'مشهد','Ostan':'خراسان رضوی','IsActive':True},
    {'ErpCode':'bKDXcust0003=','Code':'00003','Name':'آزمایشگاه بدون سرفصل','Mandeh':0,'Credit':0,'City':'تهران','Ostan':'تهران','IsBlackList':True}
  ],
  'products': [],
  'invoices': [],
  'payments': {},
  'sarfasl': [
    {'Code':'1030001','Name':moj('حساب جاری مشتریان'),'Price':320000},
    {'Code':'1030002','Name':'حساب بستانکار کلینیک','Price':100000},
    {'Code':'1030009','Name':'سرفصل مازاد','Price':1}
  ],
  'kardex': {
    '1030001': [
      {'Code':'91001','Date':'2026/12/10','Bed':500000,'Bes':0,'Comment':moj('دریافت از فروشگاه 2436')},
      {'Code':'91002','Date':'2026/11/05','Bed':0,'Bes':200000,'Comment':'دریافت نقدی از مشتری'},
      {'Code':'91001','Date':'2026/09/18','Bed':120000,'Bes':0,'Comment':'INV 120 - PAID'},
      {'Code':'91003','Date':'2025/07/01','Bed':0,'Bes':30000,'Comment':'چک دریافتی'},
      {'Code':'91004','Date':'2024/02/29','Bed':80000,'Bes':0,'Comment':'فاکتور فروش'},
      {'Code':'91005','Date':'2023/03/21','Bed':0,'Bes':150000,'Comment':moj('سند افتتاحیه')}
    ],
    '1030002': [
      {'Code':'92001','Date':'2026/10/01','Bed':0,'Bes':60000,'Comment':'واریز اول'},
      {'Code':'92002','Date':'2025/05/05','Bed':40000,'Bes':0,'Comment':'برداشت'}
    ]
  }
}
json.dump(state, open('$MOCK_STATE','w'), ensure_ascii=False)
"
node "$PKG/audit-tests/holoo-mock.mjs" $MOCK_PORT "$MOCK_STATE" "$MOCK_LOG" > $W/mock.log 2>&1 &
MOCK_PID=$!
for i in $(seq 1 15); do curl -s -o /dev/null "http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer" && break; sleep 1; done
chk "mock up" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer | grep -q 401"

# restore the synthetic kardex fixture (helper)
restore_kardex() {
py "
import json
moj = lambda t: t.encode('utf-8').decode('latin1')
m1 = moj('دریافت از فروشگاه 2436')
m2 = moj('سند افتتاحیه')
s = json.load(open('$MOCK_STATE'))
s['kardex']['1030001'] = [
 {'Code':'91001','Date':'2026/12/10','Bed':500000,'Bes':0,'Comment':m1},
 {'Code':'91002','Date':'2026/11/05','Bed':0,'Bes':200000,'Comment':'دریافت نقدی از مشتری'},
 {'Code':'91001','Date':'2026/09/18','Bed':120000,'Bes':0,'Comment':'INV 120 - PAID'},
 {'Code':'91003','Date':'2025/07/01','Bed':0,'Bes':30000,'Comment':'چک دریافتی'},
 {'Code':'91004','Date':'2024/02/29','Bed':80000,'Bes':0,'Comment':'فاکتور فروش'},
 {'Code':'91005','Date':'2023/03/21','Bed':0,'Bes':150000,'Comment':m2}]
json.dump(s, open('$MOCK_STATE','w'), ensure_ascii=False)
"
}

# ── K0: fresh install + boot (shrunken statement timeout + cache TTL) ──
echo "== K0: fresh install + boot =="
(cd "$PKG" && node install.mjs --non-interactive --target local --dir $W/inst \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > $W/install.log 2>&1)
chk "K0 install exit 0 (medpad-config.json)" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f $W/inst/medpad-config.json ]; then
  echo "install failed — aborting"; tail -20 $W/install.log; exit 1
fi
(cd $W/inst && MEDPAD_HOLOO_STATEMENT_TIMEOUT_MS=3000 MEDPAD_HOLOO_KARDEX_CACHE_MS=2500 node server-manager.mjs start --no-open > $W/boot.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "K0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
chk "K0 ErpCustomer bedSarfasl/besSarfasl columns (boot ALTER)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');cols=[r[1] for r in c.execute('PRAGMA table_info(ErpCustomer)')];exit(0 if 'bedSarfasl' in cols and 'besSarfasl' in cols else 1)\""
chk "K0 template.db carries the new columns (fresh-install path)" \
  "py \"import sqlite3;c=sqlite3.connect('$PKG/app/panel/db/template.db');cols=[r[1] for r in c.execute('PRAGMA table_info(ErpCustomer)')];exit(0 if 'bedSarfasl' in cols and 'besSarfasl' in cols else 1)\""

curl -s -c $W/cj -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o $W/login.json
chk "K0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"http://127.0.0.1:$MOCK_PORT/TncHoloo/api\",\"dbname\":\"HolooTest\",\"username\":\"holoadmin\",\"password\":\"$HOLOO_PASS\",\"syncIntervalMin\":5}" -o $W/h_set.json
chk "K0 holoo settings saved (configured)" "py \"import json;d=json.load(open('$W/h_set.json'))['settings'];exit(0 if d['configured'] else 1)\""
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/sync -o $W/h_sync.json
for i in $(seq 1 40); do
  ST=$(py "import sqlite3;c=sqlite3.connect('$DB');r=c.execute('SELECT status FROM HolooSyncLog ORDER BY startedAt DESC LIMIT 1').fetchone();print(r[0] if r else '')")
  [ "$ST" = "success" ] && break; sleep 2
done
chk "K0 manual sync success (3 customers)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0];exit(0 if n==3 else 1)\""
chk "K0 sync captured BedSarfasl/BesSarfasl into the mirror (cust0001)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\\\"SELECT bedSarfasl,besSarfasl FROM ErpCustomer WHERE erpCode='bKDXcust0001='\\\").fetchone();exit(0 if r==(u'1030001',u'1030009') else 1)\""
chk "K0 sync captured credit-only BesSarfasl (cust0002)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\\\"SELECT bedSarfasl,besSarfasl FROM ErpCustomer WHERE erpCode='bKDXcust0002='\\\").fetchone();exit(0 if r==(None,u'1030002') else 1)\""

CID1=$(py "import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\"SELECT id FROM Customer WHERE erpCode='bKDXcust0001='\").fetchone();print(r[0] if r else '')")
CID2=$(py "import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\"SELECT id FROM Customer WHERE erpCode='bKDXcust0002='\").fetchone();print(r[0] if r else '')")
CID3=$(py "import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\"SELECT id FROM Customer WHERE erpCode='bKDXcust0003='\").fetchone();print(r[0] if r else '')")
[ -n "$CID1" ] && [ -n "$CID2" ] && [ -n "$CID3" ] && t "K0 MedPad customer ids resolved (3)" || f "K0 MedPad customer ids resolved (3)"
[ -n "$CID1" ] || { echo "ABORT: CID1 empty (link/query failure)"; exit 1; }

curl -s -b $W/cj -X POST $BASE/api/customers -H 'content-type: application/json' \
  -d '{"name":"مشتری بدون اتصال هلو","type":"other","lat":35.7,"lng":51.4}' -o $W/c_new.json
CID0=$(py "import json;d=json.load(open('$W/c_new.json'));print(d['customer']['id'] if d.get('ok') and d.get('customer') else '')" 2>/dev/null || true)
chk "K0 unlinked customer created" "[ -n '$CID0' ]"

STMT="$BASE/api/customers/$CID1/holoo-statement"

# ── K1: wrapper parse + debit-first mapping ───────────────────────────
echo "== K1: report wrapper parse + account mapping =="
CODE=$(curl -s -o $W/k_noauth.json -w '%{http_code}' "$STMT")
chk "K1 401 without session" "[ '$CODE' = '401' ]"
curl -s -b $W/cj -o $W/k1.json "$STMT"
chk "K1 statement ok/available" "py \"import json;d=json.load(open('$W/k1.json'));exit(0 if d['ok'] and d['available'] else 1)\""
chk "K1 debit-first selection (both codes → bedSarfasl 1030001)" \
  "py \"import json;d=json.load(open('$W/k1.json'));exit(0 if d['account']['code']=='1030001' and d['account']['source']=='bedSarfasl' else 1)\""
chk "K1 6 rows parsed from the report wrapper" \
  "py \"import json;d=json.load(open('$W/k1.json'));exit(0 if len(d['statement']['rows'])==6 else 1)\""
chk "K1 rows are CHRONOLOGICAL (oldest first)" \
  "py \"import json;d=json.load(open('$W/k1.json'));r=d['statement']['rows'];exit(0 if r[0]['dateStr']=='2023/03/21' and r[5]['dateStr']=='2026/12/10' else 1)\""
chk "K1 authoritative balance from GetSarfasl (320000)" \
  "py \"import json;d=json.load(open('$W/k1.json'));exit(0 if d['balance'] and d['balance']['price']==320000 else 1)\""
chk "K1 Sarfasl Name mojibake REPAIRED to Persian" \
  "py \"import json;d=json.load(open('$W/k1.json'));n=d['balance']['name'];exit(0 if any(0x600<=ord(c)<=0x6ff for c in n) else 1)\""
curl -s -b $W/cj -o $W/k1b.json "$BASE/api/customers/$CID2/holoo-statement"
chk "K1 credit-only selection (besSarfasl 1030002)" \
  "py \"import json;d=json.load(open('$W/k1b.json'));exit(0 if d['account']['code']=='1030002' and d['account']['source']=='besSarfasl' and len(d['statement']['rows'])==2 else 1)\""

# ── K2: EMPTY report array = a valid empty statement ──────────────────
echo "== K2: empty report =="
py "
import json
s=json.load(open('$MOCK_STATE'))
s['kardex']['1030001']=[]
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
curl -s -b $W/cj -o $W/k2.json "$STMT?refresh=1"
chk "K2 empty report → ok statement with 0 rows (not an error)" \
  "py \"import json;d=json.load(open('$W/k2.json'));exit(0 if d['ok'] and d['available'] and len(d['statement']['rows'])==0 and d['statement']['rangeTotals']['net']==0 else 1)\""
chk "K2 balance still authoritative; openingBalance = Price" \
  "py \"import json;d=json.load(open('$W/k2.json'));exit(0 if d['balance'] and d['balance']['price']==320000 and d['statement']['openingBalance']==320000 else 1)\""

# ── K3: malformed responses ───────────────────────────────────────────
echo "== K3: malformed responses =="
restore_kardex
py "
import json
s=json.load(open('$MOCK_STATE'))
s['modes']={'GetKardexSarfasl':'raw'}
s['rawGetKardexSarfasl']={'junk':[1,2,3],'totally':'unrecognized'}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
CODE=$(curl -s -b $W/cj -o $W/k3.json -w '%{http_code}' "$STMT?refresh=1")
chk "K3 unrecognized envelope → 502 invalid-response (never empty rows)" \
  "[ '$CODE' = '502' ] && py \"import json;d=json.load(open('$W/k3.json'));exit(0 if d.get('errorKind')=='invalid-response' else 1)\""
py "
import json
s=json.load(open('$MOCK_STATE'))
s['modes']={'GetKardexSarfasl':'nonjson'}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
CODE=$(curl -s -b $W/cj -o $W/k3b.json -w '%{http_code}' "$STMT?refresh=1")
chk "K3 non-JSON body → 502 invalid-response" \
  "[ '$CODE' = '502' ] && py \"import json;d=json.load(open('$W/k3b.json'));exit(0 if d.get('errorKind')=='invalid-response' else 1)\""
py "
import json
s=json.load(open('$MOCK_STATE'))
s['modes']={}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"

# ── K4–K7: the REAL fixture regression (parser/encoding/arithmetic) ──
echo "== K4-K7: REAL fixture (tools/Holoo-Kardex-1030026.json) =="
FIX="$PKG/tools/Holoo-Kardex-1030026.json"
if [ -f "$FIX" ]; then
  py "
import json
s=json.load(open('$MOCK_STATE'))
fx=json.load(open('$FIX'))
s['kardex']['1030001']=fx['report']
s['sarfasl'][0]={'Code':'1030001','Name':s['kardex']['1030001'][-1]['Comment'],'Price':-2636099084}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
  curl -s -b $W/cj -o $W/k4.json "$STMT?refresh=1"
  chk "K4 fixture: 718 rows parsed" "py \"import json;d=json.load(open('$W/k4.json'));exit(0 if len(d['statement']['rows'])==718 else 1)\""
  chk "K4 fixture: Bed total 164344005026 EXACT" \
    "py \"import json;d=json.load(open('$W/k4.json'));exit(0 if d['statement']['fullTotals']['bed']==164344005026 else 1)\""
  chk "K4 fixture: Bes total 166980104110 EXACT" \
    "py \"import json;d=json.load(open('$W/k4.json'));exit(0 if d['statement']['fullTotals']['bes']==166980104110 else 1)\""
  chk "K4 fixture: net −2636099084 EXACT" \
    "py \"import json;d=json.load(open('$W/k4.json'));exit(0 if d['statement']['fullNet']==-2636099084 else 1)\""
  chk "K4 fixture: authoritative Price −2636099084; openingBalance 0" \
    "py \"import json;d=json.load(open('$W/k4.json'));exit(0 if d['balance']['price']==-2636099084 and d['statement']['openingBalance']==0 else 1)\""
  chk "K5 fixture: CHRONOLOGICAL (first 2023/03/21 → last 2026/12/13)" \
    "py \"import json;d=json.load(open('$W/k4.json'));r=d['statement']['rows'];exit(0 if r[0]['dateStr']=='2023/03/21' and r[717]['dateStr']=='2026/12/13' else 1)\""
  chk "K5 fixture: running-balance recurrence exact over 718 rows" \
    "py \"import json
d=json.load(open('$W/k4.json'))
r=d['statement']['rows']; prev=d['statement']['openingBalance']; ok=True
for x in r:
    if prev + x['bed'] - x['bes'] != x['balance']: ok=False; break
    prev=x['balance']
exit(0 if ok else 1)\""
  chk "K5 fixture: newest running balance = authoritative Price" \
    "py \"import json;d=json.load(open('$W/k4.json'));r=d['statement']['rows'];exit(0 if r[717]['balance']==-2636099084 else 1)\""
  chk "K6 fixture: repeated Code preserved (593 unique of 718 — no dedup)" \
    "py \"import json;d=json.load(open('$W/k4.json'));r=d['statement']['rows'];exit(0 if d['statement']['receivedCount']==718 and len(set(x['code'] for x in r))==593 else 1)\""
  chk "K7 fixture: ALL 718 comments mojibake-repaired (zero C1 controls)" \
    "py \"import json;d=json.load(open('$W/k4.json'));r=d['statement']['rows'];exit(0 if not any(any(0x80<=ord(c)<=0x9f for c in x['comment']) for x in r) else 1)\""
  chk "K7 fixture: repaired comments actually contain Persian script" \
    "py \"import json;d=json.load(open('$W/k4.json'));r=d['statement']['rows'];exit(0 if all(any(0x600<=ord(c)<=0x6ff for c in x['comment']) for x in r if x['comment']) else 1)\""
  # K9: date range on the fixture (Jalali 1403/01/01..1404/12/29 = 2024-03-20..2026-03-20)
  curl -s -b $W/cj -o $W/k9f.json "$STMT?from=1403/01/01&to=1404/12/29"
  chk "K9 fixture: range rows all within 2024-03-20..2026-03-20" \
    "py \"import json;d=json.load(open('$W/k9f.json'));r=d['statement']['rows'];ks=[int(x['dateStr'][:4]+x['dateStr'][5:7]+x['dateStr'][8:10]) for x in r];exit(0 if all(20240320<=k<=20260320 for k in ks) else 1)\""
  chk "K9 fixture: range totals = the in-window sums EXACTLY" \
    "py \"import json;d=json.load(open('$W/k9f.json'));r=d['statement']['rows'];rt=d['statement']['rangeTotals'];exit(0 if rt['bed']==sum(x['bed'] for x in r) and rt['bes']==sum(x['bes'] for x in r) and rt['net']==sum(x['bed']-x['bes'] for x in r) else 1)\""
  chk "K9 fixture: range totals ≠ full totals (distinct presentation)" \
    "py \"import json;d=json.load(open('$W/k9f.json'));exit(0 if d['statement']['rangeTotals'] != d['statement']['fullTotals'] else 1)\""
else
  s "K4-K7 fixture regression (tools/Holoo-Kardex-1030026.json missing)"
fi

# back to the synthetic state
restore_kardex
py "
import json
s=json.load(open('$MOCK_STATE'))
s['sarfasl'][0]={'Code':'1030001','Name':s['kardex']['1030001'][5]['Comment'],'Price':320000}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
curl -s -b $W/cj -o $W/k7.json "$STMT?refresh=1"

# ── K7 (synthetic): repair behavior matrix ────────────────────────────
echo "== K7 (synthetic): mojibake / already-correct / Latin =="
chk "K7 synthetic: mojibake comment repaired to Persian (number kept)" \
  "py \"import json;d=json.load(open('$W/k7.json'));r=d['statement']['rows'];c=[x['comment'] for x in r if x['dateStr']=='2026/12/10'][0];exit(0 if any(0x600<=ord(ch)<=0x6ff for ch in c) and '2436' in c else 1)\""
chk "K7 synthetic: already-correct Persian comment untouched" \
  "py \"import json;d=json.load(open('$W/k7.json'));r=d['statement']['rows'];c=[x['comment'] for x in r if x['dateStr']=='2026/11/05'][0];exit(0 if c=='دریافت نقدی از مشتری' else 1)\""
chk "K7 synthetic: Latin/number comment untouched" \
  "py \"import json;d=json.load(open('$W/k7.json'));r=d['statement']['rows'];c=[x['comment'] for x in r if x['dateStr']=='2026/09/18'][0];exit(0 if c=='INV 120 - PAID' else 1)\""

# ── K8: missing accounting codes / unlinked customer ──────────────────
echo "== K8: missing account codes / not linked =="
curl -s -b $W/cj -o $W/k8.json "$BASE/api/customers/$CID3/holoo-statement"
chk "K8 no sarfasl codes → available:false no-account-code" \
  "py \"import json;d=json.load(open('$W/k8.json'));exit(0 if d['ok'] and not d['available'] and d['reason']=='no-account-code' else 1)\""
chk "K8 Persian reason present" "py \"import json;d=json.load(open('$W/k8.json'));exit(0 if d.get('reasonFa') else 1)\""
curl -s -b $W/cj -o $W/k8b.json "$BASE/api/customers/$CID0/holoo-statement"
chk "K8 unlinked customer → available:false not-linked" \
  "py \"import json;d=json.load(open('$W/k8b.json'));exit(0 if d['ok'] and not d['available'] and d['reason']=='not-linked' else 1)\""
CODE=$(curl -s -b $W/cj -o $W/k8c.json -w '%{http_code}' "$BASE/api/customers/does-not-exist/holoo-statement")
chk "K8 unknown customer → 404" "[ '$CODE' = '404' ]"

# ── K9: date-range on synthetic + validation ──────────────────────────
echo "== K9: date ranges + validation =="
curl -s -b $W/cj -o $W/k9.json "$STMT?from=1403/06/01&to=1405/06/30"
chk "K9 range keeps only in-window rows (2 of 6: 2025/07/01 + 2026/09/18)" \
  "py \"import json;d=json.load(open('$W/k9.json'));r=d['statement']['rows'];exit(0 if len(r)==2 and sorted(x['dateStr'] for x in r)==['2025/07/01','2026/09/18'] else 1)\""
chk "K9 range totals = displayed-window sums" \
  "py \"import json;d=json.load(open('$W/k9.json'));r=d['statement']['rows'];rt=d['statement']['rangeTotals'];exit(0 if rt['bed']==120000 and rt['bes']==30000 and rt['net']==90000 else 1)\""
chk "K9 ranged view: running balances still the TRUE balances (last row 20000)" \
  "py \"import json;d=json.load(open('$W/k9.json'));r=d['statement']['rows'];exit(0 if r[-1]['balance']==20000 else 1)\""
chk "K9 current balance (320000) shown SEPARATELY from range totals (90000)" \
  "py \"import json;d=json.load(open('$W/k9.json'));exit(0 if d['balance']['price']==320000 and d['statement']['rangeTotals']['net']==90000 else 1)\""
curl -s -b $W/cj -o $W/k9p.json -G "$STMT" --data-urlencode "from=۱۴۰۳/۰۶/۰۱" --data-urlencode "to=۱۴۰۵/۰۶/۳۰"
chk "K9 Persian-digit Jalali bounds accepted (same 2 rows)" \
  "py \"import json;d=json.load(open('$W/k9p.json'));exit(0 if len(d['statement']['rows'])==2 else 1)\""
CODE=$(curl -s -b $W/cj -o $W/k9bad.json -w '%{http_code}' "$STMT?from=1405/09/21&to=1404/01/01")
chk "K9 inverted range → Persian 400" "[ '$CODE' = '400' ]"
CODE=$(curl -s -b $W/cj -o $W/k9bad2.json -w '%{http_code}' "$STMT?from=140509")
chk "K9 malformed date → 400" "[ '$CODE' = '400' ]"
CODE=$(curl -s -b $W/cj -o $W/k9bad3.json -w '%{http_code}' "$STMT?count=9999")
chk "K9 count above the 1600 ceiling → 400" "[ '$CODE' = '400' ]"
CODE=$(curl -s -b $W/cj -o $W/k9bad4.json -w '%{http_code}' "$STMT?count=abc")
chk "K9 non-numeric count → 400" "[ '$CODE' = '400' ]"
CODE=$(curl -s -b $W/cj -o $W/k9bad5.json -w '%{http_code}' "$STMT?count=0")
chk "K9 count 0 → 400" "[ '$CODE' = '400' ]"
curl -s -b $W/cj -o $W/kc2.json "$STMT?count=2&refresh=1"
chk "K9 count=2 → the 2 NEWEST records (received 2)" \
  "py \"import json;d=json.load(open('$W/kc2.json'));exit(0 if d['statement']['receivedCount']==2 and len(d['statement']['rows'])==2 and d['statement']['rows'][-1]['dateStr']=='2026/12/10' else 1)\""
chk "K9 truncated fetch: newest balance still = authoritative Price (320000)" \
  "py \"import json;d=json.load(open('$W/kc2.json'));exit(0 if d['statement']['rows'][-1]['balance']==320000 else 1)\""
chk "K9 truncated fetch: openingBalance carries the pre-window balance (20000)" \
  "py \"import json;d=json.load(open('$W/kc2.json'));exit(0 if d['statement']['openingBalance']==20000 else 1)\""

# ── K10: timeout + auth failure ───────────────────────────────────────
echo "== K10: timeout + auth failure =="
py "
import json
s=json.load(open('$MOCK_STATE'))
s['modes']={'GetKardexSarfasl':'timeout'}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
START=$(date +%s%N)
CODE=$(curl -s -b $W/cj -o $W/k10.json -w '%{http_code}' --max-time 20 "$STMT?refresh=1")
END=$(date +%s%N)
ELAPSED_MS=$(( (END - START) / 1000000 ))
chk "K10 never-responding Kardex → 502 errorKind=timeout" \
  "[ '$CODE' = '502' ] && py \"import json;d=json.load(open('$W/k10.json'));exit(0 if d.get('errorKind')=='timeout' else 1)\""
chk "K10 timeout honored within the shrunken 3s budget (+tolerance ≤10s)" "[ $ELAPSED_MS -le 10000 ]"
py "
import json
s=json.load(open('$MOCK_STATE'))
s['modes']={}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d '{"dbname":"WrongDB"}' > /dev/null
curl -s -b $W/cj -o $W/k10b.json "$STMT?refresh=1" --max-time 20
chk "K10 login refusal → 502 errorKind=auth" \
  "py \"import json;d=json.load(open('$W/k10b.json'));exit(0 if d.get('errorKind')=='auth' else 1)\""
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d '{"dbname":"HolooTest"}' > /dev/null

# ── K11: cache + refresh + TTL ────────────────────────────────────────
echo "== K11: cache + refresh + TTL =="
curl -s -b $W/cj -o $W/k11a.json "$STMT?count=6"
KDX_A=$(grep -c 'GetKardexSarfasl' "$MOCK_LOG" || true)
chk "K11 first call is a live fetch (hit=false)" \
  "py \"import json;d=json.load(open('$W/k11a.json'));exit(0 if d['cache']['hit'] is False else 1)\""
curl -s -b $W/cj -o $W/k11b.json "$STMT?count=6"
KDX_B=$(grep -c 'GetKardexSarfasl' "$MOCK_LOG" || true)
chk "K11 second call served from cache (hit=true, no new fetch)" \
  "[ $KDX_B -eq $KDX_A ] && py \"import json;d=json.load(open('$W/k11b.json'));exit(0 if d['cache']['hit'] is True else 1)\""
chk "K11 cached call returns the SAME fetchedAt" \
  "py \"import json;a=json.load(open('$W/k11a.json'));b=json.load(open('$W/k11b.json'));exit(0 if a['fetchedAt']==b['fetchedAt'] else 1)\""
sleep 3
curl -s -b $W/cj -o $W/k11c.json "$STMT?count=6"
KDX_C=$(grep -c 'GetKardexSarfasl' "$MOCK_LOG" || true)
chk "K11 TTL expiry (2.5s) → fresh fetch (hit=false)" \
  "[ $KDX_C -gt $KDX_B ] && py \"import json;d=json.load(open('$W/k11c.json'));exit(0 if d['cache']['hit'] is False else 1)\""
FA=$(py "import json;print(json.load(open('$W/k11c.json'))['fetchedAt'])")
sleep 1
curl -s -b $W/cj -o $W/k11d.json "$STMT?count=6&refresh=1"
FB=$(py "import json;print(json.load(open('$W/k11d.json'))['fetchedAt'])")
KDX_D=$(grep -c 'GetKardexSarfasl' "$MOCK_LOG" || true)
chk "K11 refresh=1 bypasses the cache (new fetch + new fetchedAt)" \
  "[ $KDX_D -gt $KDX_C ] && [ '$FA' != '$FB' ]"

# ── K12: single-flight dedup ───────────────────────────────────────────
echo "== K12: single-flight =="
py "
import json
s=json.load(open('$MOCK_STATE'))
s['slow']={'GetKardexSarfasl':800}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
KDX_E=$(grep -c 'GetKardexSarfasl' "$MOCK_LOG" || true)
sleep 3  # let the TTL expire so BOTH concurrent callers miss
curl -s -b $W/cj -o $W/k12a.json "$STMT?count=6" &
P1=$!
curl -s -b $W/cj -o $W/k12b.json "$STMT?count=6" &
P2=$!
wait $P1 $P2   # ONLY the curls — never a bare wait (the mock never exits)
KDX_F=$(grep -c 'GetKardexSarfasl' "$MOCK_LOG" || true)
py "
import json
s=json.load(open('$MOCK_STATE'))
s['slow']={}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
chk "K12 two CONCURRENT misses → exactly ONE mock Kardex fetch" "[ $KDX_F -eq $((KDX_E + 1)) ]"
chk "K12 both concurrent responses ok with identical data" \
  "py \"import json;a=json.load(open('$W/k12a.json'));b=json.load(open('$W/k12b.json'));exit(0 if a['ok'] and b['ok'] and a['fetchedAt']==b['fetchedAt'] else 1)\""

# ── K13: authorization ─────────────────────────────────────────────────
echo "== K13: authorization =="
CODE=$(curl -s -o $W/k13.json -w '%{http_code}' "$STMT")
chk "K13 401 without the admin session" "[ '$CODE' = '401' ]"
CODE=$(curl -s -o $W/k13b.json -w '%{http_code}' -H "x-medpad-token: anything" "$STMT")
chk "K13 an APP token does not open the admin statement route" "[ '$CODE' = '401' ]"

# ── K14: security sweep — no secrets; no persisted duplicates ──────────
echo "== K14: security + no persisted duplicates =="
chk "K14 password never appears in any statement response" \
  "! grep -q '$HOLOO_PASS' $W/k1.json $W/k4.json $W/k11a.json $W/k12a.json 2>/dev/null"
chk "K14 no mock token string in any statement response" \
  "! grep -q 'mock-token' $W/k1.json $W/k4.json $W/k11a.json $W/k12a.json 2>/dev/null"
chk "K14 no Authorization material in any statement response" \
  "! grep -qi 'authorization' $W/k1.json $W/k4.json $W/k11a.json $W/k12a.json 2>/dev/null"
PAY_BEFORE=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0])")
curl -s -b $W/cj -o /dev/null "$STMT?refresh=1"
curl -s -b $W/cj -o /dev/null "$STMT?refresh=1"
PAY_AFTER=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0])")
chk "K14 repeated statement requests persist ZERO financial records ($PAY_BEFORE == $PAY_AFTER)" \
  "[ '$PAY_BEFORE' = '$PAY_AFTER' ]"
chk "K14 all statement traffic was READ-ONLY (mock log has no POST path beyond Login)" \
  "! grep -q 'POST /TncHoloo' $MOCK_LOG"

# ── K15: Sarfasl row absent → unanchored + warning ────────────────────
echo "== K15: unanchored statement =="
py "
import json
s=json.load(open('$MOCK_STATE'))
s['sarfasl']=[x for x in s['sarfasl'] if x['Code']!='1030001']
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
curl -s -b $W/cj -o $W/k15.json "$STMT?refresh=1"
chk "K15 missing Sarfasl row → anchored=false, balance null" \
  "py \"import json;d=json.load(open('$W/k15.json'));exit(0 if d['balance'] is None and d['statement']['anchored'] is False else 1)\""
chk "K15 explicit Persian warning present" \
  "py \"import json;d=json.load(open('$W/k15.json'));exit(0 if any('GetSarfasl' in w for w in d['warnings']) else 1)\""
chk "K15 relative balances still served (last = fullNet 320000, opening null)" \
  "py \"import json;d=json.load(open('$W/k15.json'));r=d['statement']['rows'];exit(0 if r[-1]['balance']==320000 and d['statement']['openingBalance'] is None else 1)\""
restore_kardex

# ── K16: invalid financial data → honest refusal ──────────────────────
echo "== K16: invalid financial data =="
py "
import json
s=json.load(open('$MOCK_STATE'))
s['kardex']['1030001'][0]['Bed']=1.5
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
CODE=$(curl -s -b $W/cj -o $W/k16.json -w '%{http_code}' "$STMT?refresh=1")
chk "K16 fractional Rial → 502 invalid-data (no silent rounding)" \
  "[ '$CODE' = '502' ] && py \"import json;d=json.load(open('$W/k16.json'));exit(0 if d.get('errorKind')=='invalid-data' and 'صحیح' in d.get('error','') else 1)\""
restore_kardex

# ── K17: the Customer-360 UI markers ship in the bundle ───────────────
echo "== K17: bundle artifacts =="
chk "K17 the holoo-statement route ships in the bundle" \
  "[ -f '$PKG/app/panel/.next/standalone/.next/server/app/api/customers/[id]/holoo-statement/route.js' ]"
chk "K17 the Kardex dialog ships in the client chunks" \
  "grep -rl 'صورت‌حساب زندهٔ هلو' '$PKG/app/panel/.next/standalone/.next/static/chunks/' >/dev/null 2>&1 || grep -rl 'کاردکس' '$PKG/app/panel/.next/standalone/.next/static/chunks/' >/dev/null 2>&1"
chk "K17 the verified endpoint names ship in the server chunks" \
  "grep -rl 'GetKardexSarfasl' '$PKG/app/panel/.next/standalone/.next/server/' >/dev/null 2>&1"

echo
echo "===================== RESULT: $PASS PASS / $FAIL FAIL / $SKIP SKIP ====================="
[ $FAIL -eq 0 ] || { echo "FAILURES listed above"; }
[ $FAIL -eq 0 ] && exit 0 || exit 1
