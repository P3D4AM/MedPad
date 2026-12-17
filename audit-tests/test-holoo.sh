#!/usr/bin/env bash
# test-holoo.sh — Holoo integration (phase 1): connection settings, REAL
# login + read-only endpoint probe, the sync engine (upsert by ErpCode,
# contentHash change detection, NO-DELETE, ownership separation, linking
# WITHOUT auto-assignment), the erp blocks on the app APIs, the boot
# scheduler — all against the REAL installed bundle with an EXPLICIT
# local MOCK of the Holoo service (audit-tests/holoo-mock.mjs).
#
#   H0  fresh install + boot; the four Holoo tables + Customer.erpCode +
#       Purchase.holooJson created by the boot migration
#   H1  settings API: 401 without session; defaults; Persian 400s for a
#       bad base URL / out-of-range interval; PUT persists; the password
#       NEVER comes back (hasPassword only); audit row written
#   H2  connection test: 400 while unconfigured; with credentials a REAL
#       login against the mock + the 5 read-only endpoint probes (the
#       GetCustPay probe carries a REAL sample code + BOTH documented
#       parameter spellings — spec §4 `code` and the public-client
#       `customerErpCode`); the mock log proves the password traveled
#       BASE64 (never in plain)
#   H3  manual sync: ErpCustomer/ErpProduct/ErpPayment upserts, Purchase
#       (source='holoo') + the single total line + holooJson, Jalali AND
#       Gregorian invoice dates, explicit blacklist → active=false while
#       the MedPad Customer.active stays TRUE, pre-seeded same-name
#       customer LINKED (Arabic-ي normalization), ZERO auto-assignments
#   H4  app APIs: /api/app/customers carries the erp block (mandeh/credit)
#       for ASSIGNED customers; the 360 profile carries erpAccount +
#       erpPayments; an unassigned rep gets 403
#   H5  change detection + NO-DELETE: mutate the mock state (a customer
#       vanishes, another changes, an invoice total changes) → re-sync →
#       the vanished row SURVIVES (absence is never a delete), the changed
#       rows update, the log counts are honest
#   H5b PARTIAL sync (spec §9 vocabulary موفق/ناقص/ناموفق): GetCustPay
#       fails for every customer (mock failPay → 500) → the run is honestly
#       «partial», the error is recorded, and the healthy sections' data
#       (customers/products/invoices + prior balances) SURVIVES intact
#   H6  the boot scheduler: enable (interval=1 min) → an INCREMENTAL run
#       appears with NO manual trigger (slow — up to ~2 minutes)
#   H7  security sweep: the plain password / tokens appear in NO API
#       response, NO mock log line, NO HolooSyncLog error text; the stored
#       password is an enc1: AES-256-GCM envelope (Task 67) — never plain,
#       never raw Base64
#   H9  credential encryption (Task 67): per-install key file created
#       OUTSIDE SQLite (panel/db/holoo.key, 32 bytes, mode 600); stored
#       password AND cached token are enc1 envelopes; a WRONG key or a
#       MISSING key surfaces an explicit Persian passwordError WITHOUT
#       wiping the stored settings (DB value byte-identical); settings
#       survive a panel restart; a legacy Base64 value migrates atomically
#       on first read (and the migrated value still logs in); an UPGRADE
#       re-run of the installer keeps the key byte-identical; no holoo.key
#       ever ships inside the bundle
#   H8  bundle artifacts: the 5 /api/admin/holoo/* routes ship; Holoo tab
#       + profile financial-block markers in the client chunks
#
# Deterministic: fresh install; curl + python3 (sqlite3 via python3).
# Run:  bash test-holoo.sh [PKG_DIR]   (HL_WORK=<dir> overrides)
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="${HL_WORK:-/tmp/thl}"
rm -rf $W; mkdir -p $W
[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3341; RT_PORT=3344; BASE="http://127.0.0.1:$PANEL_PORT"
MOCK_PORT=8399
ADMIN_PASS='HLpass123!'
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
cat > "$MOCK_STATE" << 'EOF'
{
  "customers": [
    {"ErpCode":"bBAPcust0001=","Code":"00001","Name":"داروخانه علی","Mandeh":1250000.5,"Credit":500000,"Mobile":"09151112233","Tel":"05138123456","City":"مشهد","Ostan":"خراسان رضوی","NationalId":"1234567890","IsActive":true,"BedSarfasl":"1030001","BesSarfasl":"4010046","IsPurchaser":"true","IsSeller":"false"},
    {"ErpCode":"bBAPcust0002=","Code":"00002","Name":"کلینیک مهر","Mandeh":0,"Credit":100000,"City":"مشهد","Ostan":"خراسان رضوی","IsActive":true,"BedSarfasl":"1030002","IsPurchaser":"true","IsSeller":"false"},
    {"ErpCode":"bBAPcust0003=","Code":"00003","Name":"آزمایشگاه پویا","Mandeh":98000,"Credit":0,"City":"تهران","Ostan":"تهران","IsBlackList":true,"BedSarfasl":"1030003","IsPurchaser":"true","IsSeller":"false"}
  ],
  "products": [
    {"ErpCode":"bBAPprod0001=","Code":"1001","Name":"دارو الف","Few":"عدد","BuyPrice":1000,"SellPrice":1500,"m_groupname":"مکمل"},
    {"ErpCode":"bBAPprod0002=","Code":"1002","Name":"دارو ب","SellPrice":25000,"m_groupname":"مکمل"}
  ],
  "invoices": [
    {"ErpCode":"bBAPinv0001=","Code":"10001","CustomerErpCode":"bBAPcust0001=","Date":"1404/08/15","SumPrice":5000000,"SumNaghd":2000000,"Nesiyeh":3000000,"Check":0,"Levy":0,"Scot":50000,"SanadCode":"4501","Type":"2","Time":"10:30:00"},
    {"ErpCode":"bBAPinv0002=","Code":"10002","CustomerErpCode":"bBAPcust0002=","Date":"2026-09-16","SumPrice":1500000,"SumNaghd":1500000,"Nesiyeh":0,"Scot":0,"SanadCode":"4502","Type":"2","Time":"12:00:00"},
    {"ErpCode":"bBAPinv0003=","Code":"10003","CustomerErpCode":"bBAPcust0003=","Date":"1404/07/01","SumPrice":98000,"SumNaghd":0,"Nesiyeh":98000,"SanadCode":"4503","Type":"2","Time":"09:15:00"}
  ],
  "payments": {
    "1030001": [
      {"Code":"88001","Name":"دریافت نقدی","Price":1000000,"Date":"1404/08/20","Mandeh":1250000.5},
      {"Code":"88002","Name":"چک دریافتی","Price":500000,"Date":"2026-10-01","Mandeh":1250000.5}
    ],
    "1030002": [
      {"Code":"88003","Name":"دریافت کارتی","Price":250000,"Date":"1404/08/25","Mandeh":0}
    ],
    "4010046": [
      {"Code":"88004","Name":"پرداخت سمت بستانکار","Price":64000,"Date":"2026-11-01","Mandeh":98000}
    ]
  }
}
EOF
node "$PKG/audit-tests/holoo-mock.mjs" $MOCK_PORT "$MOCK_STATE" "$MOCK_LOG" > $W/mock.log 2>&1 &
MOCK_PID=$!
for i in $(seq 1 15); do curl -s -o /dev/null "http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer" && break; sleep 1; done
chk "mock up (401 without token is fine)" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer | grep -q 401"

# ── H0: fresh install + boot ──────────────────────────────────────────
echo "== H0: fresh install + boot =="
(cd "$PKG" && node install.mjs --non-interactive --target local --dir $W/inst \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > $W/install.log 2>&1)
chk "H0 install exit 0 (medpad-config.json)" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f $W/inst/medpad-config.json ]; then
  echo "install failed — aborting"; tail -20 $W/install.log; exit 1
fi
(cd $W/inst && node server-manager.mjs start --no-open > $W/boot.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "H0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
chk "H0 ErpCustomer table (boot migration)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT name FROM sqlite_master WHERE name='ErpCustomer'\\\").fetchone() else 1)\""
chk "H0 ErpProduct table" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT name FROM sqlite_master WHERE name='ErpProduct'\\\").fetchone() else 1)\""
chk "H0 ErpPayment table" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT name FROM sqlite_master WHERE name='ErpPayment'\\\").fetchone() else 1)\""
chk "H0 HolooSyncLog table" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT name FROM sqlite_master WHERE name='HolooSyncLog'\\\").fetchone() else 1)\""
chk "H0 HolooSyncLog Phase-14 columns (errorsTotal/heartbeatAt/sections)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');cols=[r[1] for r in c.execute('PRAGMA table_info(HolooSyncLog)')];exit(0 if all(x in cols for x in ['errorsTotal','heartbeatAt','sections']) else 1)\""
chk "H0 Customer.erpCode column + unique index" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');cols=[r[1] for r in c.execute('PRAGMA table_info(Customer)')];idx=[r[1] for r in c.execute('PRAGMA index_list(Customer)')];exit(0 if 'erpCode' in cols and 'Customer_erpCode_key' in idx else 1)\""
chk "H0 Purchase.holooJson column" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');cols=[r[1] for r in c.execute('PRAGMA table_info(Purchase)')];exit(0 if 'holooJson' in cols else 1)\""

curl -s -c $W/cj -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o $W/login.json
chk "H0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

# ── H1: settings API ──────────────────────────────────────────────────
echo "== H1: settings API =="
CODE=$(curl -s -o $W/h_noauth.json -w '%{http_code}' $BASE/api/admin/holoo/settings)
chk "H1 401 without session" "[ '$CODE' = '401' ]"
curl -s -b $W/cj $BASE/api/admin/holoo/settings -o $W/h_set0.json
chk "H1 defaults (enabled=false, interval=3, hasPassword=false, configured=false)" \
  "py \"import json;d=json.load(open('$W/h_set0.json'))['settings'];exit(0 if d['enabled'] is False and d['syncIntervalMin']==3 and d['hasPassword'] is False and d['configured'] is False else 1)\""
CODE=$(curl -s -b $W/cj -o $W/h_badurl.json -w '%{http_code}' -X PUT $BASE/api/admin/holoo/settings \
  -H 'content-type: application/json' -d '{"baseUrl":"192.168.1.10:8080"}')
chk "H1 bad baseUrl rejected (400, Persian)" "[ '$CODE' = '400' ]"
chk "H1 bad baseUrl message is Persian" "grep -q 'http://' $W/h_badurl.json"
CODE=$(curl -s -b $W/cj -o $W/h_badint.json -w '%{http_code}' -X PUT $BASE/api/admin/holoo/settings \
  -H 'content-type: application/json' -d '{"syncIntervalMin":0}')
chk "H1 interval 0 rejected (400)" "[ '$CODE' = '400' ]"
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"http://127.0.0.1:$MOCK_PORT/TncHoloo/api\",\"dbname\":\"HolooTest\",\"username\":\"holoadmin\",\"password\":\"$HOLOO_PASS\",\"syncIntervalMin\":5,\"invoiceWindowDays\":200,\"invoiceLookbackDays\":800,\"invoiceType\":\"2\"}" -o $W/h_set1.json
chk "H1 PUT persists (configured=true, isHttp=true)" \
  "py \"import json;d=json.load(open('$W/h_set1.json'))['settings'];exit(0 if d['configured'] and d['isHttp'] and d['syncIntervalMin']==5 else 1)\""
chk "H1 PUT persists the Phase 15.5 invoice window settings" \
  "py \"import json;d=json.load(open('$W/h_set1.json'))['settings'];exit(0 if d['invoiceWindowDays']==200 and d['invoiceLookbackDays']==800 and d['invoiceType']=='2' else 1)\""
chk "H1 out-of-range invoice window rejected (400, Persian)" \
  "CODE=\$(curl -s -b $W/cj -o $W/h_badinv.json -w '%{http_code}' -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' -d '{\"invoiceWindowDays\":999}'); [ \"\$CODE\" = '400' ] && grep -q 'پنجرهٔ دریافت فاکتور' $W/h_badinv.json"
chk "H1 GET now shows hasPassword=true" \
  "curl -s -b $W/cj $BASE/api/admin/holoo/settings | py \"import json,sys;d=json.load(sys.stdin)['settings'];exit(0 if d['hasPassword'] and 'password' not in d else 1)\""
chk "H1 audit row holoo.settings.update" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM AuditLog WHERE action='holoo.settings.update'\\\").fetchone()[0]>=1 else 1)\""

# ── H2: REAL connection test against the mock ────────────────────────
echo "== H2: connection test =="
# first: break dbname → configured still true but login fails honestly
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d '{"dbname":"WrongDB"}' > /dev/null
CODE=$(curl -s -b $W/cj -o $W/h_test_bad.json -w '%{http_code}' -X POST $BASE/api/admin/holoo/test)
chk "H2 wrong credentials → ok=false with the classified error" \
  "py \"import json;d=json.load(open('$W/h_test_bad.json'));exit(0 if not d['ok'] and 'ورود' in d.get('error','') else 1)\""
# restore the right dbname
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d '{"dbname":"HolooTest"}' > /dev/null
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/h_test_ok.json
# Phase 15.5: the battery is now 9 probes — Customer/Product/Invoice (3) +
# Invoice/Invoice WINDOWED WITHOUT type (T1-b) + WINDOWED WITH type (T1-c) +
# GetCustPay with the REAL BedSarfasl (P2 primary) + GetCustPay with the
# BesSarfasl (P2 alternative side) + GetSarfasl (a valid EMPTY report list)
# + Kardex with the real harvested Sarfasl code. The customer rows carry
# BedSarfasl/BesSarfasl, so BOTH P2 sides actually fire.
chk "H2 login ok + 9 readable endpoints probed (all nine answer — T1-b/T1-c windows, P2 Bed/Bes)" \
  "py \"import json;d=json.load(open('$W/h_test_ok.json'));exit(0 if d['ok'] and len([e for e in d['endpoints'] if e['ok']])==9 and len(d['endpoints'])==9 else 1)\""
chk "H2 Customer probe: wrapped object{Customer:array(3)} + wrapper/count/fields" \
  "py \"import json;d=json.load(open('$W/h_test_ok.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];exit(0 if e['shape']=='object{Customer:array(3)}' and e['wrapper']=='Customer' and e['count']==3 and e['kind']=='wrapped' and 'ErpCode' in (e.get('firstRecordKeys') or []) else 1)\""
chk "H2 Product probe: lowercase wrapper 'product' + count 2 (real-service casing)" \
  "py \"import json;d=json.load(open('$W/h_test_ok.json'));e=[x for x in d['endpoints'] if x['path']=='Product'][0];exit(0 if e['wrapper']=='product' and e['count']==2 and e['kind']=='wrapped' else 1)\""
chk "H2 Invoice probe: wrapper 'Invoice' + count 3 (the dead Gen-1 route only probed for evidence)" \
  "py \"import json;d=json.load(open('$W/h_test_ok.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice'][0];exit(0 if e['wrapper']=='Invoice' and e['count']==3 else 1)\""
chk "H2 Invoice/Invoice T1-b (window, NO type): wrapper 'invoice', params echoed, valid empty window" \
  "py \"import json;d=json.load(open('$W/h_test_ok.json'));es=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'];e=es[0];exit(0 if e['ok'] and e['wrapper']=='invoice' and e['count']==0 and e.get('params',{}).get('date.from') and e.get('params',{}).get('date.to') and 'type' not in (e.get('params') or {}) else 1)\""
chk "H2 Invoice/Invoice T1-c (window + type=2): params echo the type code" \
  "py \"import json;d=json.load(open('$W/h_test_ok.json'));es=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'];e=es[1];exit(0 if e['ok'] and (e.get('params') or {}).get('type')=='2' and e.get('params',{}).get('date.from') else 1)\""
chk "H2 the 7-day probe windows carry no fixtures (valid empty — NOT an error)" \
  "py \"import json;d=json.load(open('$W/h_test_ok.json'));es=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'];exit(0 if es[0]['count']==0 and es[1]['count']==0 else 1)\""
chk "H2 GetCustPay P2-Bed probe: code=1030001 (the REAL Sarfasl), wrapped object{report:array(2)}" \
  "py \"import json;d=json.load(open('$W/h_test_ok.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetCustPay'][0];exit(0 if e['ok'] and e['shape']=='object{report:array(2)}' and e['wrapper']=='report' and e['count']==2 and (e.get('params') or {}).get('code')=='1030001' else 1)\""
chk "H2 GetCustPay P2-Bes probe: code=4010046 (the alternative side answers too)" \
  "py \"import json;d=json.load(open('$W/h_test_ok.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetCustPay'][1];exit(0 if e['ok'] and e['wrapper']=='report' and e['count']==1 and (e.get('params') or {}).get('code')=='4010046' else 1)\""
chk "H2 Kardex probe now fires with the real harvested code + count (Phase 15.5)" \
  "py \"import json;d=json.load(open('$W/h_test_ok.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetKardexSarfasl'][0];exit(0 if e['ok'] and (e.get('params') or {}).get('code')=='1030001' and (e.get('params') or {}).get('count')==1600 else 1)\""
chk "H2 every probe carries elapsedMs + timeoutMs diagnostics (Task 12.2)" \
  "py \"import json;d=json.load(open('$W/h_test_ok.json'));exit(0 if all(e.get('elapsedMs',-1)>=0 and e.get('timeoutMs',0)>0 for e in d['endpoints']) else 1)\""
chk "H2 GetCustPay wire carried ONLY the documented code parameter (customerErpCode is GONE)" \
  "grep -q 'Report/GetCustPay?code=1030001' $MOCK_LOG && ! grep -q 'customerErpCode' $MOCK_LOG"
chk "H2 Invoice/Invoice wire carried the FILTERED window (date params, never paramless)" \
  "grep -q 'Invoice/Invoice?date.from=' $MOCK_LOG && grep -q 'Invoice/Invoice?type=2' $MOCK_LOG && ! grep -q 'Invoice/Invoice? auth' $MOCK_LOG"
HOLOO_PASS_B64=$(python3 -c "import base64;print(base64.b64encode('$HOLOO_PASS'.encode()).decode())")
chk "H2 mock saw the password as BASE64 (never plain)" "grep -q 'pass=$HOLOO_PASS_B64' $MOCK_LOG"
chk "H2 mock log has NO plain password" "! grep -q '$HOLOO_PASS' $MOCK_LOG"

# ── H3: manual sync ──────────────────────────────────────────────────
echo "== H3: manual sync =="
# pre-seed a MedPad customer whose name needs Arabic-ي normalization to match
SEED=$(curl -s -b $W/cj -X POST $BASE/api/customers -H 'content-type: application/json' \
  -d '{"name":"داروخانه علي","type":"pharmacy","lat":36.31,"lng":59.54,"phone":"05138445566","city":"مشهد","province":"خراسان رضوی"}')
SEED_ID=$(echo "$SEED" | py 'import json,sys;print(json.load(sys.stdin)["customer"]["id"])')
chk "H3 pre-seeded same-name customer created" "[ -n '$SEED_ID' ]"
# Phase 5 (geo / Task 70): a Mashhad customer created WITHOUT structured
# geo lands in «ثبت موقت» (geoStatus=incomplete) and the FINAL assignment
# gate refuses it — by design. The fixture follows the new workflow:
# complete the geography (panel PUT with a tree neighborhood) BEFORE the
# H4 assignment.
GEO_HOOD=$(curl -s -b $W/cj "$BASE/api/panel/geo/tree" | py 'import json,sys;d=json.load(sys.stdin);print(d["zones"][0]["neighborhoods"][0]["id"])')
curl -s -b $W/cj -X PUT "$BASE/api/customers/$SEED_ID" -H 'content-type: application/json' \
  -d "{\"geoNeighborhoodId\":\"$GEO_HOOD\"}" > /dev/null
chk "H3 seed customer geo completed (assignment gate lifted)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('select geoStatus from Customer where id=?',('$SEED_ID',)).fetchone()[0]=='complete' else 1)\""

CODE=$(curl -s -b $W/cj -o $W/h_sync1.json -w '%{http_code}' -X POST $BASE/api/admin/holoo/sync)
chk "H3 manual sync started (fire-and-forget)" "[ '$CODE' = '200' ]"
SYNC_DONE=1
for i in $(seq 1 60); do
  curl -s -b $W/cj $BASE/api/admin/holoo/status -o $W/h_status1.json
  if py "import json;d=json.load(open('$W/h_status1.json'))['sync']['lastRun'];exit(0 if d and d['kind']=='manual' and d['status']!='running' else 1)"; then SYNC_DONE=0; break; fi
  sleep 1
done
chk "H3 sync finished (≤60s)" "[ '$SYNC_DONE' = '0' ]"
chk "H3 last run status=success" \
  "py \"import json;d=json.load(open('$W/h_status1.json'))['sync']['lastRun'];exit(0 if d['status']=='success' else 1)\""
chk "H3 counts: 3 customers checked, 3 created" \
  "py \"import json;d=json.load(open('$W/h_status1.json'))['sync']['lastRun'];exit(0 if d['checked']>=8 and d['created']>=8 else 1)\""
chk "H3 ErpCustomer rows = 3" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==3 else 1)\""
chk "H3 ErpProduct rows = 2" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpProduct').fetchone()[0]==2 else 1)\""
chk "H3 ErpPayment rows = 3 (2+1 per customer)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0]==3 else 1)\""
chk "H3 blacklist flag → ErpCustomer.active=false (explicit only)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT active FROM ErpCustomer WHERE erpCode='bBAPcust0003='\\\").fetchone()[0]==0 else 1)\""
chk "H3 balance from GetCustPay → mandeh=1250000.5" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE erpCode='bBAPcust0001='\\\").fetchone()[0]==1250000.5 else 1)\""
chk "H3 Purchase(source=holoo) = 3 with holooJson" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE source='holoo' AND holooJson IS NOT NULL\\\").fetchone()[0]==3 else 1)\""
chk "H3 invoice total line = SumPrice (5000000)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT pi.total FROM PurchaseItem pi JOIN Purchase p ON pi.purchaseId=p.id WHERE p.externalId='bBAPinv0001='\\\").fetchone()[0]==5000000 else 1)\""
chk "H3 Jalali date 1404/08/15 parsed (≈ 2025-11-06)" \
  "py \"import sqlite3,datetime;c=sqlite3.connect('$DB');v=c.execute(\\\"SELECT date FROM Purchase WHERE externalId='bBAPinv0001='\\\").fetchone()[0];d=datetime.datetime.utcfromtimestamp(v/1000);exit(0 if d.date().isoformat()=='2025-11-06' else 1)\""
chk "H3 Gregorian date 2026-09-16 parsed as-is" \
  "py \"import sqlite3,datetime;c=sqlite3.connect('$DB');v=c.execute(\\\"SELECT date FROM Purchase WHERE externalId='bBAPinv0002='\\\").fetchone()[0];d=datetime.datetime.utcfromtimestamp(v/1000);exit(0 if d.date().isoformat()=='2026-09-16' else 1)\""
chk "H3 same-name customer LINKED via Arabic-ي normalization" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT erpCode FROM Customer WHERE id='$SEED_ID'\\\").fetchone()[0]=='bBAPcust0001=' else 1)\""
chk "H3 linked customer's operational fields UNTOUCHED (phone/type/city)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\\\"SELECT phone,type,city,active FROM Customer WHERE id='$SEED_ID'\\\").fetchone();exit(0 if r[0]=='05138445566' and r[1]=='pharmacy' and r[2]=='مشهد' and r[3]==1 else 1)\""
chk "H3 NO auto-assignment (Assignment count = 0)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM Assignment').fetchone()[0]==0 else 1)\""
chk "H3 MedPad Customer.active stays TRUE for the blacklisted one" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT c.active FROM Customer c JOIN ErpCustomer e ON c.erpCode=e.erpCode WHERE e.erpCode='bBAPcust0003='\\\").fetchone()[0]==1 else 1)\""
chk "H3 every MedPad customer is now Holoo-linked (3 total, 0 unlinked)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');total=c.execute('SELECT COUNT(*) FROM Customer').fetchone()[0];nulls=c.execute('SELECT COUNT(*) FROM Customer WHERE erpCode IS NULL').fetchone()[0];exit(0 if total==3 and nulls==0 else 1)\""
chk "H3 every sync GetCustPay fetch carried ONLY the documented Sarfasl code parameter" \
  "TOTAL=\$(grep -c 'Report/GetCustPay?code=10' $MOCK_LOG); [ \"\$TOTAL\" -ge 3 ] && ! grep -q customerErpCode $MOCK_LOG"
chk "H3 the sync requested ONE GetCustPay per UNIQUE Sarfasl (3 customers → 3 sync requests + 2 battery probes = 5)" \
  "TOTAL=\$(grep -c 'Report/GetCustPay?code=' $MOCK_LOG); [ \"\$TOTAL\" -eq 5 ]"
chk "H3 no paramless Invoice/Invoice request was ever sent (the full-scan is banned)" \
  "! grep -q 'Invoice/Invoice? auth' $MOCK_LOG"
chk "H3 the invoice fetch was windowed + typed on the wire" \
  "grep -q 'Invoice/Invoice?type=2&date.from=' $MOCK_LOG"

# ── H4: app APIs carry the erp blocks ────────────────────────────────
echo "== H4: app APIs =="
curl -s -b $W/cj -X POST $BASE/api/employees -H 'content-type: application/json' \
  -d '{"username":"rep1","password":"Rep1pass123!","name":"رضا مدرپ"}' > $W/empA.json
EMPA=$(py "import json;print(json.load(open('$W/empA.json'))['employee']['id'])")
T1=$(curl -s -X POST $BASE/api/app/login -H 'content-type: application/json' \
  -d '{"username":"rep1","password":"Rep1pass123!"}' | py 'import json,sys;print(json.load(sys.stdin)["token"])')
chk "H4 rep logged in" "[ -n '$T1' ]"
curl -s -b $W/cj -X POST $BASE/api/assignments -H 'content-type: application/json' \
  -d "{\"employeeId\":\"$EMPA\",\"customerId\":\"$SEED_ID\"}" > /dev/null
curl -s -H "x-medpad-token: $T1" "$BASE/api/app/customers" -o $W/h_app_cust.json
chk "H4 erp block (mandeh/credit) for the assigned customer" \
  "py \"import json;d=json.load(open('$W/h_app_cust.json'));cs=[c for c in d['customers'] if c['id']=='$SEED_ID'];exit(0 if cs and cs[0]['erp'] and cs[0]['erp']['mandeh']==1250000.5 and cs[0]['erp']['credit']==500000 else 1)\""
chk "H4 only ASSIGNED customers returned (1)" \
  "py \"import json;d=json.load(open('$W/h_app_cust.json'));exit(0 if len(d['customers'])==1 else 1)\""
curl -s -H "x-medpad-token: $T1" "$BASE/api/app/customers/$SEED_ID/profile" -o $W/h_app_prof.json
chk "H4 profile erpAccount + erpPayments" \
  "py \"import json;d=json.load(open('$W/h_app_prof.json'));exit(0 if d['erpAccount'] and d['erpAccount']['mandeh']==1250000.5 and len(d['erpPayments'])==2 else 1)\""
chk "H4 profile purchases include the holoo invoice" \
  "py \"import json;d=json.load(open('$W/h_app_prof.json'));exit(0 if any(p.get('source')=='holoo' for p in d['purchases']) else 1)\""
# a second, unassigned rep must get 403 on the profile
curl -s -b $W/cj -X POST $BASE/api/employees -H 'content-type: application/json' \
  -d '{"username":"rep2","password":"Rep2pass123!","name":"سارا مدرپ"}' > /dev/null
T2=$(curl -s -X POST $BASE/api/app/login -H 'content-type: application/json' \
  -d '{"username":"rep2","password":"Rep2pass123!"}' | py 'import json,sys;print(json.load(sys.stdin)["token"])')
CODE=$(curl -s -o $W/h_app_403.json -w '%{http_code}' -H "x-medpad-token: $T2" "$BASE/api/app/customers/$SEED_ID/profile")
chk "H4 unassigned rep → 403" "[ '$CODE' = '403' ]"
# admin-side 360 profile also carries the blocks
curl -s -b $W/cj "$BASE/api/customers/$SEED_ID/profile" -o $W/h_admin_prof.json
chk "H4 admin 360 profile erpAccount present" \
  "py \"import json;d=json.load(open('$W/h_admin_prof.json'));exit(0 if d.get('erpAccount') and d['erpAccount']['code']=='00001' else 1)\""

# ── H5: change detection + NO-DELETE ─────────────────────────────────
echo "== H5: change detection + no-delete =="
python3 - "$MOCK_STATE" << 'PYEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
# cust0002's balance changes (customer list AND its payment report — the
# report is authoritative for mandeh); its credit changes too; cust0003
# VANISHES from the response (no-delete!); invoice 10002's total changes
for c in st['customers']:
    if c['ErpCode'] == 'bBAPcust0002=':
        c['Mandeh'] = 777000
        c['Credit'] = 222000
for pay in st['payments'].get('1030002', []):
    pay['Mandeh'] = 777000
st['customers'] = [c for c in st['customers'] if c['ErpCode'] != 'bBAPcust0003=']
for i in st['invoices']:
    if i['ErpCode'] == 'bBAPinv0002=':
        i['SumPrice'] = 1800000
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PYEOF
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/sync -o /dev/null
SYNC2=1
for i in $(seq 1 60); do
  curl -s -b $W/cj $BASE/api/admin/holoo/status -o $W/h_status2.json
  if py "import json;d=json.load(open('$W/h_status2.json'))['sync'];lr=d['lastRun'];exit(0 if lr['kind']=='manual' and lr['status']!='running' and len(d['recentLogs'])>=2 else 1)"; then SYNC2=0; break; fi
  sleep 1
done
chk "H5 second sync finished" "[ '$SYNC2' = '0' ]"
chk "H5 vanished customer SURVIVES (absence is never a delete)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM ErpCustomer WHERE erpCode='bBAPcust0003='\\\").fetchone()[0]==1 else 1)\""
chk "H5 changed customer updated (mandeh 0 → 777000 via the payment report)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE erpCode='bBAPcust0002='\\\").fetchone()[0]==777000 else 1)\""
chk "H5 changed customer's credit updated via the customer list (100000 → 222000)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT credit FROM ErpCustomer WHERE erpCode='bBAPcust0002='\\\").fetchone()[0]==222000 else 1)\""
chk "H5 unchanged customer untouched (hash-stable)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE erpCode='bBAPcust0001='\\\").fetchone()[0]==1250000.5 else 1)\""
chk "H5 changed invoice total line updated (1500000 → 1800000)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT pi.total FROM PurchaseItem pi JOIN Purchase p ON pi.purchaseId=p.id WHERE p.externalId='bBAPinv0002='\\\").fetchone()[0]==1800000 else 1)\""
chk "H5 log counts honest (updated ≥ 2)" \
  "py \"import json;d=json.load(open('$W/h_status2.json'))['sync']['lastRun'];exit(0 if d['updated']>=2 else 1)\""
chk "H5 run stays SUCCESS — the vanished customer's invoice found its durable link" \
  "py \"import json;d=json.load(open('$W/h_status2.json'))['sync']['lastRun'];exit(0 if d['status']=='success' and len(d['errors'])==0 else 1)\""

# ── H5b: PARTIAL sync (spec §9 — a failing section never destroys ─────
#    healthy data; the run is honestly labeled ناقص)
echo "== H5b: partial sync (GetCustPay outage) =="
python3 - "$MOCK_STATE" << 'PYEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['failPay'] = True  # GetCustPay → 500 for EVERY customer (MOCK outage)
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PYEOF
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/sync -o /dev/null
SYNC3=1
for i in $(seq 1 60); do
  curl -s -b $W/cj $BASE/api/admin/holoo/status -o $W/h_status4.json
  if py "import json;d=json.load(open('$W/h_status4.json'))['sync'];lr=d['lastRun'];exit(0 if lr['kind']=='manual' and lr['status']!='running' and len(d['recentLogs'])>=3 else 1)"; then SYNC3=0; break; fi
  sleep 1
done
chk "H5b partial sync finished" "[ '$SYNC3' = '0' ]"
chk "H5b run status=partial (ناقص — spec §9 vocabulary)" \
  "py \"import json;d=json.load(open('$W/h_status4.json'))['sync']['lastRun'];exit(0 if d['status']=='partial' else 1)\""
chk "H5b the GetCustPay failure is recorded as a safe classified error" \
  "py \"import json;d=json.load(open('$W/h_status4.json'))['sync']['lastRun'];exit(0 if len(d['errors'])>=1 and any('GetCustPay' in e for e in d['errors']) else 1)\""
chk "H5b healthy sections' data SURVIVES (3 customers, 2 products)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==3 and c.execute('SELECT COUNT(*) FROM ErpProduct').fetchone()[0]==2 else 1)\""
chk "H5b prior balances untouched by the failed payment section" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE erpCode='bBAPcust0001='\\\").fetchone()[0]==1250000.5 else 1)\""
chk "H5b lastSuccess still points at the last CLEAN run" \
  "py \"import json;d=json.load(open('$W/h_status4.json'))['sync'];exit(0 if d['lastSuccess'] and d['lastSuccess']['checked']>0 else 1)\""
# restore the mock for the scheduler phase
python3 - "$MOCK_STATE" << 'PYEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st.pop('failPay', None)
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PYEOF

# ── H6: the boot scheduler (slow — real incremental run, no trigger) ──
echo "== H6: scheduler =="
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d '{"enabled":true,"syncIntervalMin":1}' > /dev/null
SCHED=1
for i in $(seq 1 130); do
  curl -s -b $W/cj $BASE/api/admin/holoo/status -o $W/h_status3.json
  if py "import json;d=json.load(open('$W/h_status3.json'))['sync'];exit(0 if any(l['kind']=='incremental' for l in d['recentLogs']) else 1)"; then SCHED=0; break; fi
  sleep 1
done
chk "H6 scheduler fired an INCREMENTAL run on its own (≤ ~2 min)" "[ '$SCHED' = '0' ]"

# ── H7: security sweep ────────────────────────────────────────────────
echo "== H7: security sweep =="
chk "H7 plain password in NO captured API response" \
  "! grep -rq '$HOLOO_PASS' $W/*.json"
chk "H7 plain password in NO mock log line" \
  "! grep -q '$HOLOO_PASS' $MOCK_LOG"
chk "H7 no token material in API responses" \
  "! grep -rq 'mock-token-' $W/h_set*.json $W/h_test*.json $W/h_status*.json"
chk "H7 HolooSyncLog error texts carry no credentials" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');rows=[r[0] or '' for r in c.execute('SELECT errors FROM HolooSyncLog')];exit(0 if not any('$HOLOO_PASS' in x or 'mock-token' in x for x in rows) else 1)\""
chk "H7 the new sections/checkpoint report columns carry no credentials" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');rows=[(r[0] or '')+(r[1] or '') for r in c.execute('SELECT sections, checkpoint FROM HolooSyncLog')];exit(0 if not any('$HOLOO_PASS' in x or 'mock-token' in x for x in rows) else 1)\""
chk "H7 stored password is an enc1: envelope (AES-256-GCM, Task 67)" \
  "py \"import sqlite3,base64;c=sqlite3.connect('$DB');v=c.execute(\\\"SELECT value FROM Config WHERE key='holoo.password'\\\").fetchone()[0];exit(0 if v.startswith('enc1:') and v.count(':')==3 and v!=base64.b64encode('$HOLOO_PASS'.encode()).decode() else 1)\""
chk "H7 raw wire Base64 of the password is NOT stored anywhere in Config" \
  "py \"import sqlite3,base64;c=sqlite3.connect('$DB');b64=base64.b64encode('$HOLOO_PASS'.encode()).decode();rows=[r[0] or '' for r in c.execute('SELECT value FROM Config')];exit(0 if not any(r==b64 for r in rows) else 1)\""

# ── H9: credential encryption (Task 67) ─────────────────────────────
echo "== H9: AES-256-GCM secret encryption =="
KEYF="$W/inst/panel/db/holoo.key"
chk "H9 per-install key file exists OUTSIDE SQLite (panel/db/holoo.key)" "[ -f '$KEYF' ]"
chk "H9 key is exactly 32 bytes" "[ \"\$(stat -c %s '$KEYF')\" = '32' ]"
chk "H9 key file mode is owner-only (600)" "[ \"\$(stat -c %a '$KEYF')\" = '600' ]"
chk "H9 NO holoo.key inside the shipped bundle" "[ -z \"\$(find $W/inst/panel/.next -name 'holoo.key' -print -quit)\" ]"
chk "H9 cached token is an enc1: envelope too" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');v=c.execute(\\\"SELECT value FROM Config WHERE key='holoo.token'\\\").fetchone()[0];exit(0 if v.startswith('enc1:') else 1)\""

# wrong key → explicit Persian passwordError, settings NOT wiped
KEYHASH_BEFORE=$(sha256sum "$KEYF" | cut -d' ' -f1)
PASSHASH_BEFORE=$(python3 -c "import sqlite3,hashlib;c=sqlite3.connect('$DB');v=c.execute(\"SELECT value FROM Config WHERE key='holoo.password'\").fetchone()[0];print(hashlib.sha256(v.encode()).hexdigest())")
mv "$KEYF" "$KEYF.orig"
head -c 32 /dev/urandom > "$KEYF"; chmod 600 "$KEYF"
curl -s -b $W/cj $BASE/api/admin/holoo/settings -o $W/h_wrongkey.json
chk "H9 wrong key → passwordError surfaced (Persian)" \
  "py \"import json;d=json.load(open('$W/h_wrongkey.json'))['settings'];exit(0 if d['hasPassword'] and d.get('passwordError') and 'کلید' in d['passwordError'] and not d['configured'] else 1)\""
chk "H9 wrong key → stored value byte-identical (NOT wiped)" \
  "py \"import sqlite3,hashlib;c=sqlite3.connect('$DB');v=c.execute(\\\"SELECT value FROM Config WHERE key='holoo.password'\\\").fetchone()[0];exit(0 if hashlib.sha256(v.encode()).hexdigest()=='$PASSHASH_BEFORE' else 1)\""
chk "H9 wrong key → passwordError carries NO credential/key material" \
  "py \"import json,base64;d=json.load(open('$W/h_wrongkey.json'))['settings'];e=d.get('passwordError') or '';exit(0 if '$HOLOO_PASS' not in e and base64.b64encode('$HOLOO_PASS'.encode()).decode() not in e else 1)\""
# missing key → explicit error, still not wiped
rm -f "$KEYF"
curl -s -b $W/cj $BASE/api/admin/holoo/settings -o $W/h_nokey.json
chk "H9 missing key → explicit Persian passwordError" \
  "py \"import json;d=json.load(open('$W/h_nokey.json'))['settings'];exit(0 if d.get('passwordError') and 'کلید' in d['passwordError'] and d['hasPassword'] else 1)\""
chk "H9 missing key → stored value still intact" \
  "py \"import sqlite3,hashlib;c=sqlite3.connect('$DB');v=c.execute(\\\"SELECT value FROM Config WHERE key='holoo.password'\\\").fetchone()[0];exit(0 if hashlib.sha256(v.encode()).hexdigest()=='$PASSHASH_BEFORE' else 1)\""
# restore the REAL key → everything works again, no re-entry needed
mv "$KEYF.orig" "$KEYF"
curl -s -b $W/cj $BASE/api/admin/holoo/settings -o $W/h_keyback.json
chk "H9 key restored → configured again, no error" \
  "py \"import json;d=json.load(open('$W/h_keyback.json'))['settings'];exit(0 if d['configured'] and not d.get('passwordError') and d['hasPassword'] else 1)\""

# restart → settings survive (envelope + key both persist)
(cd $W/inst && node server-manager.mjs stop --quiet > /dev/null 2>&1)
(cd $W/inst && node server-manager.mjs start --no-open > $W/boot2.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
curl -s -b $W/cj $BASE/api/admin/holoo/settings -o $W/h_restart.json
chk "H9 settings survive a panel restart (configured, no error)" \
  "py \"import json;d=json.load(open('$W/h_restart.json'))['settings'];exit(0 if d['configured'] and d['hasPassword'] and not d.get('passwordError') else 1)\""
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/h_test_restart.json
chk "H9 login still works after restart (decrypt ok)" \
  "py \"import json;d=json.load(open('$W/h_test_restart.json'));exit(0 if d['ok'] else 1)\""

# legacy Base64 (≤ v1.9.15-dev.1) → atomic migration on first read
HOLOO_PASS_B64_H9=$(python3 -c "import base64;print(base64.b64encode('$HOLOO_PASS'.encode()).decode())")
python3 -c "import sqlite3;c=sqlite3.connect('$DB');c.execute(\"UPDATE Config SET value='$HOLOO_PASS_B64_H9' WHERE key='holoo.password'\");c.commit()"
curl -s -b $W/cj $BASE/api/admin/holoo/settings -o $W/h_legacy.json
chk "H9 legacy Base64 migrated to enc1 on first read" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');v=c.execute(\\\"SELECT value FROM Config WHERE key='holoo.password'\\\").fetchone()[0];exit(0 if v.startswith('enc1:') else 1)\""
chk "H9 legacy migration keeps the admin view healthy (configured, no error)" \
  "py \"import json;d=json.load(open('$W/h_legacy.json'))['settings'];exit(0 if d['configured'] and d['hasPassword'] and not d.get('passwordError') else 1)\""
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/h_test_legacy.json
chk "H9 migrated value still logs in (wire form preserved)" \
  "py \"import json;d=json.load(open('$W/h_test_legacy.json'));exit(0 if d['ok'] else 1)\""

# upgrade re-run → the key file is kept byte-identical
KEYHASH_UP=$(sha256sum "$KEYF" | cut -d' ' -f1)
(cd "$PKG" && node install.mjs --non-interactive --target local --dir $W/inst \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > $W/upgrade.log 2>&1)
chk "H9 upgrade install exit 0" "[ -f $W/inst/medpad-config.json ]"
chk "H9 upgrade keeps the key file byte-identical" "[ '$KEYHASH_UP' = '$(sha256sum "$KEYF" | cut -d' ' -f1)' ]"
chk "H9 upgrade re-applies owner-only mode (600) on the key" "[ \"\$(stat -c %a '$KEYF')\" = '600' ]"
chk "H9 upgrade keeps the key inside panel/db (not recreated elsewhere)" "[ -f '$KEYF' ] && [ -z \"\$(find $W/inst -name 'holoo.key' -not -path '$KEYF' -print -quit)\" ]"
chk "H9 upgrade keeps the encrypted password in the DB" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');v=c.execute(\\\"SELECT value FROM Config WHERE key='holoo.password'\\\").fetchone()[0];exit(0 if v.startswith('enc1:') else 1)\""
(cd $W/inst && node server-manager.mjs start --no-open > $W/boot3.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
curl -s -b $W/cj $BASE/api/admin/holoo/settings -o $W/h_afterupgrade.json
chk "H9 after upgrade: settings still configured, no error" \
  "py \"import json;d=json.load(open('$W/h_afterupgrade.json'))['settings'];exit(0 if d['configured'] and d['hasPassword'] and not d.get('passwordError') else 1)\""

# ── H10: extraction edge cases (Task 12.1/12.3 — mock envelope modes) ──
echo "== H10: extraction edge cases =="
# stop the scheduler first so no incremental run races the manual ones below
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d '{"enabled":false}' > /dev/null

holoo_logs_count() { curl -s -b $W/cj $BASE/api/admin/holoo/status | py 'import json,sys;print(len(json.load(sys.stdin)["sync"]["recentLogs"]))'; }
holoo_sync_and_wait() { # $1 = outfile prefix, $2 = min recentLogs count
  curl -s -b $W/cj -X POST $BASE/api/admin/holoo/sync -o /dev/null
  local done=1
  for i in $(seq 1 90); do
    curl -s -b $W/cj $BASE/api/admin/holoo/status -o "$1.json"
    if py "import json;d=json.load(open('$1.json'))['sync'];lr=d['lastRun'];exit(0 if lr['kind']=='manual' and lr['status']!='running' and len(d['recentLogs'])>=$2 else 1)"; then done=0; break; fi
    sleep 1
  done
  [ "$done" = '0' ]
}

# H10a — a one-key unrelated object is NOT a business record (probe + sync)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['modes'] = {'Customer': 'raw'}
st['rawCustomer'] = {'something': 'else'}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/h10a_test.json
chk "H10a one-key junk → probe kind=unrecognized, count=0, no wrapper" \
  "py \"import json;d=json.load(open('$W/h10a_test.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];exit(0 if e['ok'] and e['kind']=='unrecognized' and e['count']==0 and not e.get('wrapper') else 1)\""
LB=$(holoo_logs_count)
holoo_sync_and_wait "$W/h10a_status" "$LB"
chk "H10a one-key junk → run PARTIAL with the Persian unrecognized error" \
  "py \"import json;d=json.load(open('$W/h10a_status.json'))['sync']['lastRun'];exit(0 if d['status']=='partial' and any('ساختار شناسایی‌شده نداشت' in e for e in d['errors']) else 1)\""
chk "H10a one-key junk → ErpCustomer count UNCHANGED (3, no deletes)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==3 else 1)\""

# H10b — nested generic wrapper + case variation (Data → CUSTOMERS)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['rawCustomer'] = {'Data': {'CUSTOMERS': [
  {'ErpCode': 'bBAPnest0001=', 'Code': '00011', 'Name': 'داروخانه تو در تو یک', 'Mandeh': 100, 'Credit': 0, 'City': 'مشهد', 'IsActive': True},
  {'ErpCode': 'bBAPnest0002=', 'Code': '00012', 'Name': 'داروخانه تو در تو دو', 'Mandeh': 200, 'Credit': 0, 'City': 'تهران', 'IsActive': True},
]}}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/h10b_test.json
chk "H10b nested Data→CUSTOMERS → probe wrapper='CUSTOMERS', count=2 (case-insensitive)" \
  "py \"import json;d=json.load(open('$W/h10b_test.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];exit(0 if e['kind']=='wrapped' and e['wrapper']=='CUSTOMERS' and e['count']==2 and e['shape']=='object{Data:{CUSTOMERS:array(2)}}' else 1)\""
LB=$(holoo_logs_count)
holoo_sync_and_wait "$W/h10b_status" "$LB"
chk "H10b nested sync → 2 new ErpCustomers (5 total) + run SUCCESS" \
  "py \"import sqlite3,json;c=sqlite3.connect('$DB');d=json.load(open('$W/h10b_status.json'))['sync']['lastRun'];n=c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0];exit(0 if n==5 and d['status']=='success' else 1)\""
chk "H10b nested import creates NO NEW assignment (exactly the 1 from H4 stays)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM Assignment').fetchone()[0]==1 else 1)\""

# H10c — single record OBJECT under the wrapper
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['rawCustomer'] = {'Customer': {'ErpCode': 'bBAPsingle1=', 'Code': '00013', 'Name': 'داروخانه تک رکورد', 'Mandeh': 10, 'Credit': 5, 'City': 'مشهد', 'IsActive': True}}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/h10c_test.json
chk "H10c single record under wrapper → probe count=1, kind=wrapped" \
  "py \"import json;d=json.load(open('$W/h10c_test.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];exit(0 if e['count']==1 and e['kind']=='wrapped' and 'ErpCode' in (e.get('firstRecordKeys') or []) else 1)\""
LB=$(holoo_logs_count)
holoo_sync_and_wait "$W/h10c_status" "$LB"
chk "H10c single-record sync → ErpCustomer 6 total, run SUCCESS" \
  "py \"import sqlite3,json;c=sqlite3.connect('$DB');d=json.load(open('$W/h10c_status.json'))['sync']['lastRun'];n=c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0];exit(0 if n==6 and d['status']=='success' else 1)\""

# H10d — VALID EMPTY is not an error: wrapped empty, then bare empty
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['rawCustomer'] = {'Customer': []}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
LB=$(holoo_logs_count)
holoo_sync_and_wait "$W/h10d_status" "$LB"
chk "H10d wrapped EMPTY {\"Customer\":[]} → run SUCCESS (valid empty ≠ error)" \
  "py \"import json;d=json.load(open('$W/h10d_status.json'))['sync']['lastRun'];exit(0 if d['status']=='success' and len(d['errors'])==0 else 1)\""
chk "H10d wrapped empty → ErpCustomer count kept (6, no deletes)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==6 else 1)\""
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['rawCustomer'] = []
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/h10d2_test.json
chk "H10d bare [] → probe kind=array, count=0" \
  "py \"import json;d=json.load(open('$W/h10d2_test.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];exit(0 if e['kind']=='array' and e['count']==0 else 1)\""
LB=$(holoo_logs_count)
holoo_sync_and_wait "$W/h10d2_status" "$LB"
chk "H10d bare empty array → run SUCCESS too" \
  "py \"import json;d=json.load(open('$W/h10d2_status.json'))['sync']['lastRun'];exit(0 if d['status']=='success' and len(d['errors'])==0 else 1)\""

# H10e — status/error envelope is NOT a record
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['rawCustomer'] = {'State': 'False', 'ErrorCode': 5, 'Error': 'x'}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/h10e_test.json
chk "H10e status envelope {State,ErrorCode,Error} → unrecognized, count=0" \
  "py \"import json;d=json.load(open('$W/h10e_test.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];exit(0 if e['kind']=='unrecognized' and e['count']==0 else 1)\""

# H10f — non-JSON body → invalid-response classification, section isolated
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['modes'] = {'Customer': 'real', 'Product': 'nonjson'}
st.pop('rawCustomer', None)
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
LB=$(holoo_logs_count)
holoo_sync_and_wait "$W/h10f_status" "$LB"
chk "H10f non-JSON Product → PARTIAL with the invalid-response error" \
  "py \"import json;d=json.load(open('$W/h10f_status.json'))['sync']['lastRun'];exit(0 if d['status']=='partial' and any('غیر JSON' in e for e in d['errors']) else 1)\""
chk "H10f non-JSON Product → ErpProduct count kept (2), customers unaffected" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpProduct').fetchone()[0]==2 and c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==6 else 1)\""

# H10g — unextractable per-customer payment reports → ONE summary error
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['modes'] = {'Customer': 'real', 'Product': 'real', 'GetCustPay': 'raw'}
st['rawGetCustPay'] = {'weird': 1}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
LB=$(holoo_logs_count)
holoo_sync_and_wait "$W/h10g_status" "$LB"
chk "H10g junk payment reports → PARTIAL with ONE summary error" \
  "py \"import json;d=json.load(open('$W/h10g_status.json'))['sync']['lastRun'];exit(0 if d['status']=='partial' and sum('گزارش GetCustPay ساختار شناسایی‌شده نداشت' in e for e in d['errors'])==1 else 1)\""
chk "H10g junk payment reports → ErpPayment count + balances kept" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0]==3 and c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE erpCode='bBAPcust0001='\\\").fetchone()[0]==1250000.5 else 1)\""

# H10h — legacy bare arrays still tolerated
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['modes'] = {'Customer': 'bare'}
st.pop('rawGetCustPay', None)
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/h10h_test.json
chk "H10h bare array mode → probe kind=array with the live count" \
  "py \"import json;d=json.load(open('$W/h10h_test.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];exit(0 if e['kind']=='array' and e['count']==2 and e['shape']=='array(2)' else 1)\""
# restore the default (real wrapped) modes
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st.pop('modes', None)
st.pop('rawCustomer', None)
st.pop('rawGetCustPay', None)
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF

# ── H11..H16: Phase 14 (Task 72) — reliability & transparency ──────────
# Helpers: id-based run tracking (robust against the 10-row recentLogs cap
# and against the DateTime storage format — Prisma SQLite = epoch-ms INT).
holoo_logs_ids() { python3 -c "import sqlite3;c=sqlite3.connect('$DB');print(','.join(r[0] for r in c.execute('SELECT id FROM HolooSyncLog')))"; }
# fire a manual sync and wait until a NEW log row (id not in $2) finished
holoo_wait_new_run() { # $1 outfile, $2 known-ids, $3 expected kind (or 'any')
  curl -s -b $W/cj -X POST $BASE/api/admin/holoo/sync -o /dev/null
  local done=1
  for i in $(seq 1 90); do
    curl -s -b $W/cj $BASE/api/admin/holoo/status -o "$1.json"
    if py "import json;d=json.load(open('$1.json'))['sync'];lr=d['lastRun'];known=set(filter(None,'$2'.split(',')));k='$3';exit(0 if lr and lr['id'] not in known and lr['status']!='running' and (k=='any' or lr['kind']==k) else 1)"; then done=0; break; fi
    sleep 1
  done
  [ "$done" = '0' ]
}
holoo_wait_idle() { # $1 outfile — wait until no run is in flight
  local done=1
  for i in $(seq 1 90); do
    curl -s -b $W/cj $BASE/api/admin/holoo/status -o "$1"
    if py "import json;exit(0 if not json.load(open('$1'))['sync']['running'] else 1)"; then done=0; break; fi
    sleep 1
  done
  [ "$done" = '0' ]
}

# ── H11: section isolation (stage 1 — one source fails, the rest run) ──
echo "== H11: section isolation =="
# H11a — Customer list fetch FAILS (HTTP 500); products/invoices/payments
# must still run, and the prior customer data must SURVIVE (no deletes)
KNOWN=$(holoo_logs_ids)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['modes'] = {'Customer': 'fail'}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
holoo_wait_new_run "$W/h11a_status" "$KNOWN" manual
chk "H11a Customer HTTP-500 → run PARTIAL (the other sources still ran)" \
  "py \"import json;d=json.load(open('$W/h11a_status.json'))['sync']['lastRun'];exit(0 if d['status']=='partial' else 1)\""
chk "H11a customers section = error, httpStatus 500, received = unknown (null)" \
  "py \"import json;s=json.load(open('$W/h11a_status.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['status']=='error' and s['httpStatus']==500 and s['received'] is None else 1)\""
chk "H11a products section SUCCESS (isolated from the customer outage)" \
  "py \"import json;s=json.load(open('$W/h11a_status.json'))['sync']['lastRun']['sections']['products'];exit(0 if s['status']=='success' and s['checked']>0 else 1)\""
chk "H11a invoices section SUCCESS" \
  "py \"import json;s=json.load(open('$W/h11a_status.json'))['sync']['lastRun']['sections']['invoices'];exit(0 if s['status']=='success' and s['checked']>0 else 1)\""
chk "H11a payments section SUCCESS (targets resolved from the DB bridge)" \
  "py \"import json;s=json.load(open('$W/h11a_status.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='success' else 1)\""
chk "H11a prior ErpCustomer data SURVIVES the customer-list outage (6, no deletes)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==6 else 1)\""
chk "H11a the outage is a recorded, classified error naming Customer" \
  "py \"import json;d=json.load(open('$W/h11a_status.json'))['sync']['lastRun'];exit(0 if any('Customer' in e for e in d['errors']) else 1)\""

# H11b — Product list fails; customers/invoices/payments continue
KNOWN=$(holoo_logs_ids)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['modes'] = {'Product': 'fail'}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
holoo_wait_new_run "$W/h11b_status" "$KNOWN" manual
chk "H11b Product HTTP-500 → run PARTIAL, products section error" \
  "py \"import json;d=json.load(open('$W/h11b_status.json'))['sync']['lastRun'];exit(0 if d['status']=='partial' and d['sections']['products']['status']=='error' and d['sections']['products']['httpStatus']==500 else 1)\""
chk "H11b customers + invoices + payments sections SUCCESS" \
  "py \"import json;s=json.load(open('$W/h11b_status.json'))['sync']['lastRun']['sections'];exit(0 if all(s[k]['status']=='success' for k in ['customers','invoices','payments']) else 1)\""
chk "H11b prior ErpProduct data SURVIVES (2, no deletes)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpProduct').fetchone()[0]==2 else 1)\""

# H11c — Invoice endpoint fails with 500 (Phase 15.5: the sync reads the
# DOCUMENTED Invoice/Invoice route — that is the one that must fail; the
# dead /Invoice route is no longer called by the sync at all); the other
# sources continue
KNOWN=$(holoo_logs_ids)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['modes'] = {'Invoice': 'fail', 'Invoice/Invoice': 'fail'}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
holoo_wait_new_run "$W/h11c_status" "$KNOWN" manual
chk "H11c Invoice HTTP-500 → run PARTIAL, invoices section error (fallback not triggered)" \
  "py \"import json;d=json.load(open('$W/h11c_status.json'))['sync']['lastRun'];exit(0 if d['status']=='partial' and d['sections']['invoices']['status']=='error' and d['sections']['invoices']['httpStatus']==500 else 1)\""
chk "H11c customers + products + payments sections SUCCESS" \
  "py \"import json;s=json.load(open('$W/h11c_status.json'))['sync']['lastRun']['sections'];exit(0 if all(s[k]['status']=='success' for k in ['customers','products','payments']) else 1)\""
chk "H11c prior holoo Purchase rows SURVIVE the invoice outage" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE source='holoo'\\\").fetchone()[0]>=3 else 1)\""

# H11d — ALL FOUR sources fail → overall status = error (no useful work);
# the payments section with every per-customer report failing is 'error'
KNOWN=$(holoo_logs_ids)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['modes'] = {'Customer': 'fail', 'Product': 'fail', 'Invoice': 'fail', 'Invoice/Invoice': 'fail'}
st['failPay'] = True
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
holoo_wait_new_run "$W/h11d_status" "$KNOWN" manual
chk "H11d ALL sources fail → overall status=error (nothing useful done)" \
  "py \"import json;d=json.load(open('$W/h11d_status.json'))['sync']['lastRun'];exit(0 if d['status']=='error' else 1)\""
chk "H11d all four section statuses = error" \
  "py \"import json;s=json.load(open('$W/h11d_status.json'))['sync']['lastRun']['sections'];exit(0 if all(v['status']=='error' for v in s.values()) else 1)\""
chk "H11d errorsTotal counts every section failure (>= 4)" \
  "py \"import json;d=json.load(open('$W/h11d_status.json'))['sync']['lastRun'];exit(0 if (d['errorsTotal'] or 0)>=4 else 1)\""
chk "H11d prior data SURVIVES the total outage (6 customers, 2 products)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==6 and c.execute('SELECT COUNT(*) FROM ErpProduct').fetchone()[0]==2 else 1)\""

# H11e — per-customer GetCustPay failure: ONE customer's report fails,
# the others' payments still sync (isolation inside the payments section)
KNOWN=$(holoo_logs_ids)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st.pop('modes', None)
st.pop('failPay', None)
st['failPayFor'] = ['1030002']
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
holoo_wait_new_run "$W/h11e_status" "$KNOWN" manual
chk "H11e one customer's report fails → run PARTIAL, payments section partial with fetchErrors=1" \
  "py \"import json;d=json.load(open('$W/h11e_status.json'))['sync']['lastRun'];exit(0 if d['status']=='partial' and d['sections']['payments']['status']=='partial' and d['sections']['payments']['fetchErrors']==1 else 1)\""
chk "H11e the OTHER customers' payments still synced (cust0001 balance intact)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE erpCode='bBAPcust0001='\\\").fetchone()[0]==1250000.5 else 1)\""
chk "H11e the failed customer's error names GetCustPay" \
  "py \"import json;d=json.load(open('$W/h11e_status.json'))['sync']['lastRun'];exit(0 if any('GetCustPay' in e for e in d['errors']) else 1)\""

# ── H12: record isolation, duplicates, counter consistency (stage 2) ──
echo "== H12: records, duplicates, counters =="
# H12a — one poisoned customer response: a key-less record FIRST (skipped),
# a non-object junk element (received but not valid), a NEW valid record,
# then a DUPLICATE of it with different content (last wins; one DB row)
KNOWN=$(holoo_logs_ids)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st.pop('failPayFor', None)
st['modes'] = {'Customer': 'raw'}
st['rawCustomer'] = {'Customer': [
  {'Code': 'x1', 'Name': 'رکورد بدون کلید'},
  'junk-non-object',
  {'ErpCode': 'bBAPdup1=', 'Code': 'd1', 'Name': 'تکراری یک', 'Mandeh': 10, 'Credit': 0, 'City': 'مشهد', 'IsActive': True},
  {'ErpCode': 'bBAPdup1=', 'Code': 'd1', 'Name': 'تکراری یک ویرایش‌شده', 'Mandeh': 20, 'Credit': 0, 'City': 'تهران', 'IsActive': True},
]}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
holoo_wait_new_run "$W/h12a_status" "$KNOWN" manual
chk "H12a honest counters: received=4, valid=3, skipped=1, duplicates=1" \
  "py \"import json;s=json.load(open('$W/h12a_status.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['received']==4 and s['valid']==3 and s['skipped']==1 and s['duplicates']==1 else 1)\""
chk "H12a the VALID record after the junk ones still processed (created=1, updated=1 — last wins)" \
  "py \"import json;s=json.load(open('$W/h12a_status.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['created']==1 and s['updated']==1 and s['recordErrors']==0 else 1)\""
chk "H12a duplicate key → exactly ONE ErpCustomer row with the LAST content" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\\\"SELECT name, mandeh, city FROM ErpCustomer WHERE erpCode='bBAPdup1='\\\").fetchall();exit(0 if len(r)==1 and r[0][0]=='تکراری یک ویرایش‌شده' and r[0][1]==20 and r[0][2]=='تهران' else 1)\""
chk "H12a run SUCCESS (skips and duplicates are not errors)" \
  "py \"import json;d=json.load(open('$W/h12a_status.json'))['sync']['lastRun'];exit(0 if d['status']=='success' and len(d['errors'])==0 else 1)\""
chk "H12a no auto-assignment from the duplicate import (still exactly 1)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM Assignment').fetchone()[0]==1 else 1)\""

# H12b — duplicate payment records in ONE report (same Code, new content):
# last wins, no duplicate DB rows, counted as duplicates
KNOWN=$(holoo_logs_ids)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st.pop('modes', None)
st.pop('rawCustomer', None)
st['payments']['1030001'] = [
  {'Code': '88001', 'Name': 'دریافت نقدی', 'Price': 100000, 'Date': '1404/08/20', 'Mandeh': 111000},
  {'Code': '88001', 'Name': 'دریافت نقدی', 'Price': 200000, 'Date': '1404/08/21', 'Mandeh': 222000},
]
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
holoo_wait_new_run "$W/h12b_status" "$KNOWN" manual
chk "H12b payments duplicates=1; the report's other records still processed" \
  "py \"import json;s=json.load(open('$W/h12b_status.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['duplicates']==1 and s['recordErrors']==0 else 1)\""
chk "H12b duplicate payment code → ONE row with the LAST content + balance from it" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\\\"SELECT COUNT(*), MAX(price) FROM ErpPayment WHERE customerErpCode='bBAPcust0001=' AND code='88001'\\\").fetchone();m=c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE erpCode='bBAPcust0001='\\\").fetchone()[0];exit(0 if r[0]==1 and r[1]==200000 and m==222000 else 1)\""
chk "H12b run SUCCESS" \
  "py \"import json;d=json.load(open('$W/h12b_status.json'))['sync']['lastRun'];exit(0 if d['status']=='success' else 1)\""

# H12c — counter consistency: every TOTAL equals the sum of its sections
chk "H12c totals == sum of sections for every counter" \
  "py \"import json;d=json.load(open('$W/h12b_status.json'))['sync']['lastRun'];secs=list(d['sections'].values());exit(0 if all(d[k]==sum(s[k] for s in secs) for k in ['checked','created','updated','unchanged','deactivated']) else 1)\""

# H12d — record-level isolation inside the invoice section: an invoice for
# an UNKNOWN customer errors (recordErrors), the FOLLOWING invoices process
KNOWN=$(holoo_logs_ids)
# Phase 15.5 — one 7-day window for this scenario: the raw body is served
# once, so the single-pass counters (recordErrors=1, created=2) are exact
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json'   -d '{"invoiceWindowDays":7,"invoiceLookbackDays":7}' > /dev/null
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['modes'] = {'Invoice/Invoice': 'raw'}
st['rawInvoice'] = {'invoice': [
  {'ErpCode': 'bBAPinvU1=', 'Code': '99991', 'CustomerErpCode': 'UNKNOWN-CUST-1', 'Date': '1404/08/15', 'SumPrice': 1},
  {'ErpCode': 'bBAPinvU2=', 'Code': '99992', 'CustomerErpCode': 'bBAPcust0001=', 'Date': '1404/08/16', 'SumPrice': 7000},
  {'ErpCode': 'bBAPinvU3=', 'Code': '99993', 'CustomerErpCode': 'bBAPcust0002=', 'Date': '1404/08/17', 'SumPrice': 8000},
]}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
holoo_wait_new_run "$W/h12d_status" "$KNOWN" manual
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json'   -d '{"invoiceWindowDays":200,"invoiceLookbackDays":800}' > /dev/null
chk "H12d invoices section PARTIAL with recordErrors=1 (the unlinked invoice)" \
  "py \"import json;s=json.load(open('$W/h12d_status.json'))['sync']['lastRun']['sections']['invoices'];exit(0 if s['status']=='partial' and s['recordErrors']==1 and s['skipped']==0 else 1)\""
chk "H12d the invoices AFTER the failing one still processed (created=2)" \
  "py \"import json;s=json.load(open('$W/h12d_status.json'))['sync']['lastRun']['sections']['invoices'];exit(0 if s['created']==2 else 1)\""
chk "H12d the unlinked-invoice error is recorded (names invoice 99991)" \
  "py \"import json;d=json.load(open('$W/h12d_status.json'))['sync']['lastRun'];exit(0 if any('99991' in e for e in d['errors']) else 1)\""
chk "H12d no Purchase row was created for the unlinked invoice" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE externalId='bBAPinvU1='\\\").fetchone()[0]==0 and c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE externalId='bBAPinvU3='\\\").fetchone()[0]==1 else 1)\""

# ── H13: pagination detection (stage 3 — passive evidence only) ────────
echo "== H13: pagination detection =="
# H13a — the response carries pagination metadata (TotalCount/Page/…)
KNOWN=$(holoo_logs_ids)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st.pop('modes', None)
st.pop('rawInvoice', None)
st['modes'] = {'Customer': 'paginated'}
st['pagTotal'] = 50
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/h13a_test.json
chk "H13a probe sees the pagination metadata (TotalCount=50 > received=2)" \
  "py \"import json;d=json.load(open('$W/h13a_test.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];pg=e.get('pagination') or {};exit(0 if pg.get('detected') and pg.get('totalCount')==50 and pg.get('suspectedIncomplete') else 1)\""
holoo_wait_new_run "$W/h13a_status" "$KNOWN" manual
chk "H13a sync section records suspectedIncomplete + the Persian warning" \
  "py \"import json;pg=json.load(open('$W/h13a_status.json'))['sync']['lastRun']['sections']['customers'].get('pagination') or {};exit(0 if pg.get('suspectedIncomplete') and 'ناقص' in pg.get('note','') else 1)\""
chk "H13a pagination is a WARNING, not an error (run stays success)" \
  "py \"import json;d=json.load(open('$W/h13a_status.json'))['sync']['lastRun'];exit(0 if d['status']=='success' else 1)\""

# H13b — a capped/truncated response with a TotalCount proving more exists
KNOWN=$(holoo_logs_ids)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['modes'] = {'Customer': 'capped'}
st['cap'] = 1
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
holoo_wait_new_run "$W/h13b_status" "$KNOWN" manual
chk "H13b capped response: received=1, TotalCount=2 → suspectedIncomplete" \
  "py \"import json;s=json.load(open('$W/h13b_status.json'))['sync']['lastRun']['sections']['customers'];pg=s.get('pagination') or {};exit(0 if s['received']==1 and pg.get('totalCount')==2 and pg.get('suspectedIncomplete') else 1)\""
chk "H13b truncation NEVER deletes the unsent records (7 ErpCustomers kept)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==7 else 1)\""

# H13c — no metadata at all → honestly «نامشخص» (never a fabricated verdict)
KNOWN=$(holoo_logs_ids)
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st.pop('modes', None)
st.pop('pagTotal', None)
st.pop('cap', None)
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
holoo_wait_new_run "$W/h13c_status" "$KNOWN" manual
chk "H13c no pagination metadata → detected=false + وضعیت «نامشخص»" \
  "py \"import json;pg=json.load(open('$W/h13c_status.json'))['sync']['lastRun']['sections']['customers'].get('pagination') or {};exit(0 if pg.get('detected') is False and 'نامشخص' in pg.get('note','') else 1)\""

# ── H14: concurrency hardening (stage 4 — real simultaneous requests) ──
echo "== H14: concurrency =="
# H14a — two manual syncs fired in the SAME instant → exactly one 200 + one 409
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['slow'] = {'Customer': 2500}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
curl -s -b $W/cj -o /dev/null -w '%{http_code}' -X POST $BASE/api/admin/holoo/sync > $W/h14a_c1 &
CP1=$!
curl -s -b $W/cj -o /dev/null -w '%{http_code}' -X POST $BASE/api/admin/holoo/sync > $W/h14a_c2 &
CP2=$!
wait $CP1; wait $CP2
C1=$(cat $W/h14a_c1); C2=$(cat $W/h14a_c2)
chk "H14a two SIMULTANEOUS manual syncs → exactly one 200 + one 409 busy" \
  "py \"exit(0 if {'$C1','$C2'}=={'200','409'} else 1)\""
holoo_wait_idle "$W/h14a_idle.json"
chk "H14a the winning run completed (success)" \
  "py \"import json;d=json.load(open('$W/h14a_idle.json'))['sync']['lastRun'];exit(0 if d['status']=='success' else 1)\""

# H14b — a rapid burst of 5 → exactly one starts, four get busy
# (NOTE: `wait` is given EXPLICIT pids — a bare `wait` would also wait on
# the ever-running mock process and deadlock the suite)
rm -f $W/h14b_codes
H14B_PIDS=""
for i in 1 2 3 4 5; do
  curl -s -b $W/cj -o /dev/null -w '%{http_code}\n' -X POST $BASE/api/admin/holoo/sync >> $W/h14b_codes &
  H14B_PIDS="$H14B_PIDS $!"
done
for p in $H14B_PIDS; do wait "$p"; done
chk "H14b burst of 5 rapid syncs → exactly ONE 200 and FOUR 409" \
  "py \"codes=open('$W/h14b_codes').read().split();exit(0 if codes.count('200')==1 and codes.count('409')==4 else 1)\""
holoo_wait_idle "$W/h14b_idle.json"

# H14c — scheduler vs manual: the panel is restarted with a 2-second
# diagnostic tick (MEDPAD_HOLOO_TICK_MS — test-only knob), every log row is
# aged past the interval gate, and a SLOW manual run is fired. Ticks keep
# hammering the engine while the run is in flight — mutual exclusion means
# EXACTLY ONE new log row may appear in the window, whoever started it.
(cd $W/inst && node server-manager.mjs stop --quiet > /dev/null 2>&1)
(cd $W/inst && MEDPAD_HOLOO_TICK_MS=2000 node server-manager.mjs start --no-open > $W/boot_h14c.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "H14c panel restarted with the 2s diagnostic tick" \
  "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
python3 - "$DB" << 'PEOF'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
# Prisma SQLite DateTime = epoch-ms INTEGER (verified empirically) — age 2h
c.execute("UPDATE HolooSyncLog SET startedAt = startedAt - 7200000")
c.commit()
PEOF
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d '{"enabled":true,"syncIntervalMin":1}' > /dev/null
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['slow'] = {'Customer': 3000, 'Product': 2000, 'Invoice/Invoice': 2000, 'GetCustPay': 400}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
KNOWN=$(holoo_logs_ids)
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/sync -o /dev/null
H14C_DONE=1
for i in $(seq 1 90); do
  curl -s -b $W/cj $BASE/api/admin/holoo/status -o $W/h14c_status.json
  if py "import json;d=json.load(open('$W/h14c_status.json'))['sync'];lr=d['lastRun'];known=set(filter(None,'$KNOWN'.split(',')));exit(0 if lr and lr['id'] not in known and lr['status']!='running' else 1)"; then H14C_DONE=0; break; fi
  sleep 1
done
chk "H14c a run started and finished in the race window" "[ '$H14C_DONE' = '0' ]"
chk "H14c EXACTLY ONE sync row exists after the window (ticks locked out)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');known=set(filter(None,'$KNOWN'.split(',')));n=[r[0] for r in c.execute('SELECT id FROM HolooSyncLog') if r[0] not in known];exit(0 if len(n)==1 else 1)\""
chk "H14c that run completed successfully" \
  "py \"import json;d=json.load(open('$W/h14c_status.json'))['sync']['lastRun'];exit(0 if d['status']=='success' else 1)\""
# cleanup: disable the scheduler + drop the slow fixture
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d '{"enabled":false}' > /dev/null
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st.pop('slow', None)
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF

# H14d — the lock is FREE after every failure mode; a fresh run starts
KNOWN=$(holoo_logs_ids)
holoo_wait_new_run "$W/h14d_status" "$KNOWN" manual
chk "H14d a fresh manual sync runs to completion right after the race window" \
  "py \"import json;d=json.load(open('$W/h14d_status.json'))['sync']['lastRun'];exit(0 if d['status']=='success' else 1)\""

# ── H15: legacy log compatibility (stage 5 — old reports keep rendering) ─
echo "== H15: legacy logs =="
python3 - "$DB" << 'PEOF'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
mx = c.execute("SELECT MAX(startedAt) FROM HolooSyncLog").fetchone()[0] or 0
base = int(mx) if isinstance(mx, (int, float)) else 0
# three legacy rows: (A) phase-12-style checkpoint WITHOUT sections, (B)
# NULL checkpoint/sections, (C) GARBAGE in both. startedAt = epoch-ms INT
# (the verified Prisma SQLite DateTime storage) so the ORM reads them back.
c.execute(
  "INSERT INTO HolooSyncLog (id, kind, status, startedAt, finishedAt, checked, created, updated, unchanged, deactivated, errors, checkpoint) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  ('legacy-row-a', 'manual', 'partial', base + 1000, base + 4000, 3, 0, 0, 3, 0,
   '["[http] خطای قدیمی"]',
   '{"completedAt":"2026-01-01T00:00:00.000Z","durationMs":3000,"detail":{"customers":{"checked":3,"created":0,"updated":0,"unchanged":3,"deactivated":0,"skipped":0}}}'))
c.execute(
  "INSERT INTO HolooSyncLog (id, kind, status, startedAt, finishedAt, checked, created, updated, unchanged, deactivated, errors, checkpoint) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  ('legacy-row-b', 'incremental', 'error', base + 2000, base + 2500, 0, 0, 0, 0, 0, None, None))
c.execute(
  "INSERT INTO HolooSyncLog (id, kind, status, startedAt, finishedAt, checked, created, updated, unchanged, deactivated, errors, sections, checkpoint) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ('legacy-row-c', 'manual', 'partial', base + 3000, base + 3500, 1, 0, 0, 1, 0,
   '["[unknown] قدیمی"]', '###not json###', '{broken json'))
c.commit()
PEOF
CODE=$(curl -s -b $W/cj -o $W/h15_status.json -w '%{http_code}' $BASE/api/admin/holoo/status)
chk "H15 status API stays healthy with legacy/garbage rows (200)" "[ '$CODE' = '200' ]"
chk "H15 the garbage-checkpoint row renders as lastRun WITHOUT sections (no crash, no fake zeros)" \
  "py \"import json;d=json.load(open('$W/h15_status.json'))['sync']['lastRun'];exit(0 if d['id']=='legacy-row-c' and d['sections'] is None and d['durationMs'] is None else 1)\""
chk "H15 all three legacy rows appear in recentLogs" \
  "py \"import json;d=json.load(open('$W/h15_status.json'))['sync'];ids=[l['id'] for l in d['recentLogs']];exit(0 if all(x in ids for x in ['legacy-row-a','legacy-row-b','legacy-row-c']) else 1)\""
chk "H15 the legacy phase-12 row still shows its aggregate counters" \
  "py \"import json;d=json.load(open('$W/h15_status.json'))['sync'];a=[l for l in d['recentLogs'] if l['id']=='legacy-row-a'][0];exit(0 if a['checked']==3 and a['unchanged']==3 else 1)\""
chk "H15 lastSuccess untouched by the legacy inserts (still a real run)" \
  "py \"import json;d=json.load(open('$W/h15_status.json'))['sync'];exit(0 if d['lastSuccess'] and d['lastSuccess']['checked']>0 else 1)\""
# age the legacy rows BACK by 1h — they must stay in recentLogs (already
# verified above) but NEVER shadow the lastRun of the LATER sections: H15's
# own checks take ~2s, so a +3s future stamp would outrun the H16 sync's
# startedAt and steal the lastRun slot.
python3 - "$DB" << 'PEOF'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("UPDATE HolooSyncLog SET startedAt = startedAt - 3600000 WHERE id LIKE 'legacy-row-%'")
c.commit()
PEOF

# ── H16: honest error accounting (cap 20 + totals, stage 1/2) ──────────
echo "== H16: error accounting =="
KNOWN=$(holoo_logs_ids)
# Phase 15.5 — one 7-day window again: the raw body is served ONCE so the
# 25-error cap accounting stays exact
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json'   -d '{"invoiceWindowDays":7,"invoiceLookbackDays":7}' > /dev/null
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
inv = [{'ErpCode': f'bBAPcap{i:02d}=', 'Code': f'777{i:02d}', 'CustomerErpCode': f'UNKNOWN-{i}', 'Date': '1404/08/15', 'SumPrice': i} for i in range(1, 26)]
inv.append({'ErpCode': 'bBAPcapOK=', 'Code': '77799', 'CustomerErpCode': 'bBAPcust0001=', 'Date': '1404/08/18', 'SumPrice': 9000})
st['modes'] = {'Invoice/Invoice': 'raw'}
st['rawInvoice'] = {'invoice': inv}
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF
holoo_wait_new_run "$W/h16_status" "$KNOWN" manual
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json'   -d '{"invoiceWindowDays":200,"invoiceLookbackDays":800}' > /dev/null
chk "H16 25 record errors → errorsTotal=25 (all counted, none swallowed)" \
  "py \"import json;d=json.load(open('$W/h16_status.json'))['sync']['lastRun'];exit(0 if d['errorsTotal']==25 else 1)\""
chk "H16 the stored list is capped at 20 and 5 dropped are visible" \
  "py \"import json;d=json.load(open('$W/h16_status.json'))['sync']['lastRun'];exit(0 if len(d['errors'])==20 and d['errorsDropped']==5 else 1)\""
chk "H16 invoices section: recordErrors=25 and the 26th (valid) invoice still created" \
  "py \"import json;s=json.load(open('$W/h16_status.json'))['sync']['lastRun']['sections']['invoices'];exit(0 if s['recordErrors']==25 and s['created']==1 else 1)\""
chk "H16 the valid invoice really landed (Purchase row exists)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT COUNT(*) FROM Purchase WHERE externalId='bBAPcapOK='\\\").fetchone()[0]==1 else 1)\""
chk "H16 run PARTIAL (errors present but useful work done)" \
  "py \"import json;d=json.load(open('$W/h16_status.json'))['sync']['lastRun'];exit(0 if d['status']=='partial' else 1)\""
# restore the default mock state for any later section
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st.pop('modes', None)
st.pop('rawInvoice', None)
json.dump(st, open(p, 'w'), ensure_ascii=False, indent=1)
PEOF

# ── H8: bundle artifacts ─────────────────────────────────────────────
echo "== H8: bundle artifacts =="
B="$PKG/app/panel/.next"
H8_OK=0
for r in settings test sync status products; do [ -f "$B/standalone/.next/server/app/api/admin/holoo/$r/route.js" ] || H8_OK=1; done
chk "H8 the 5 holoo API routes ship in the installed bundle" "[ '$H8_OK' = '0' ]"
chk "H8 holoo tab markers in client chunks" \
  "grep -rq 'هلو (حسابداری)' $B/static --include='*.js'"
chk "H8 profile financial block marker in chunks" \
  "grep -rq 'اطلاعات مالی هلو' $B/static --include='*.js'"

echo
echo "== RESULT: PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
[ "$FAIL" = '0' ]
