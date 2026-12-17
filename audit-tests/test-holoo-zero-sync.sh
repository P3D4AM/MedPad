#!/usr/bin/env bash
# test-holoo-zero-sync.sh — Phase 15.4 (Task 78): the ZERO-SYNC
# reproduction suite. The owner's live evidence (Dec 2026):
#   connection-test battery: Customer 200/2300 records (6.6 s) · Product
#   TIMEOUT · Invoice 404 · Invoice/Invoice TIMEOUT · GetCustPay 200 + {}
#   · GetSarfasl 200/1423 · GetKardexSarfasl 200/14 — while the SYNC
#   stored NOTHING: مشتریان 0 · کالاها 0 · پرداخت‌ها 0 · فاکتورها 0 ·
#   بررسی‌شده 0 · آخرین اجرا «ناقص».
# This suite reproduces BOTH halves against the REAL installed bundle and
# the explicit local MOCK (audit-tests/holoo-mock.mjs — all data synthetic):
#
#   Z0  fresh install + boot + mock up (keyless-Customer state loaded)
#   Z1  settings + admin login (credentials live only in the test dir)
#   Z2  ALL-KEYLESS zero run: Customer responds {"Customer":[…]} but every
#       record lacks ErpCode → the customers section is honestly «ناموفق»
#       (error) with the REAL response field names in the note + errors;
#       NOTHING is stored; the RUN is «ناموفق» (error) — not a synthetic
#       «ناقص» — because no section did any useful work (Phase 15.4
#       deriveRunStatus fix; pre-15.4 the 0-target payments success made
#       this exact state report «ناقص» while nothing was processed)
#   Z3  LIVE-MIRROR state: 2,300 PDF-exact Customer records (string-typed
#       values per the official PDF example: "Mandeh":"125000.5",
#       "IsPurchaser":"true" … + BedSarfasl/BesSarfasl) — 2,296 exact-case
#       + 2 ALL-LOWERCASE-field records (the Phase 15.4 case-insensitive
#       mapping proof) + 2 keyless records (skip evidence on a mixed list)
#       — PLUS the owner's live endpoint behaviors: Product never answers,
#       Invoice 404, Invoice/Invoice never answers, GetCustPay 200 + {}
#       (never "successfully empty"), GetSarfasl {"report":[…]},
#       GetKardexSarfasl?code&count → 14 rows
#   Z4  THE CORE REPRODUCTION: manual sync under those live conditions →
#       2,298 customers stored + bridged; products/invoices/payments each
#       independently fail WITHOUT blocking customers; run = «ناقص» with
#       honest per-source stats (received/valid/checked/created/skipped)
#   Z5  re-run → idempotent: 0 new rows anywhere, no duplicate MedPad
#       customers, unchanged counters
#   Z6  mutate ONE mock customer → re-sync → updated=1 (store+update proof)
#   Z7  battery on the live-mirror state: probe params ECHO (GetCustPay
#       sample code + Kardex real code=1030212&count=1600 — the Stage-5
#       mandate), Sarfasl wrapper `report`, the 14-row Kardex live parity,
#       Product/Invoice/Invoice/Invoice honest timeouts & 404
#   Z8  security sweep: the password/token appears nowhere
#
# Test-only env knobs (defaults unchanged in production): the panel is
# started with MEDPAD_HOLOO_SYNC_TIMEOUT_MS / _PAYMENT_DELAY_MS /
# _PROBE_TIMEOUT_MS / _INVOICE_PROBE_TIMEOUT_MS so the timeout fixtures
# fail in seconds instead of 10/30 s and the 2,298-target payments loop
# runs fast. No production value changed by this suite.
#
# Deterministic: fresh install; curl + python3 (sqlite3 via python3).
# Run:  bash test-holoo-zero-sync.sh [PKG_DIR]   (ZL_WORK=<dir> overrides)
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="${ZL_WORK:-/tmp/tzs}"
rm -rf $W; mkdir -p $W
[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3347; RT_PORT=3350; BASE="http://127.0.0.1:$PANEL_PORT"
MOCK_PORT=8419
ADMIN_PASS='ZLpass123!'
HOLOO_PASS='HolooPass123!'   # the common mock validates exactly this wire credential (base64)
DB="$W/inst/panel/db/custom.db"
MOCK_STATE="$W/holoo-state.json"
MOCK_LOG="$W/holoo-requests.log"

cleanup() {
  (cd $W/inst 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null
}
trap cleanup EXIT

# ── the MOCK Holoo service — initial state: keyless customers ─────────
# (records a real wrapper but NO ErpCode → the all-skipped zero path)
cat > "$MOCK_STATE" << 'EOF'
{
  "customers": [],
  "products": [],
  "invoices": [],
  "payments": {},
  "rawCustomer": { "Customer": [
    {"Code":"00001","Name":"فروشگاه بدون کلید","Tel":"05138000001","City":"مشهد"},
    {"Code":"00002","Name":"کلینیک بدون کلید","Tel":"05138000002","City":"مشهد"},
    {"Code":"00003","Name":"آزمایشگاه بدون کلید","Tel":"05138000003","City":"مشهد"}
  ] },
  "modes": {
    "Customer": "raw",
    "Product": "timeout",
    "Invoice": "http404",
    "Invoice/Invoice": "timeout",
    "GetCustPay": "emptyobj"
  }
}
EOF
node "$PKG/audit-tests/holoo-mock.mjs" $MOCK_PORT "$MOCK_STATE" "$MOCK_LOG" > $W/mock.log 2>&1 &
MOCK_PID=$!
for i in $(seq 1 15); do curl -s -o /dev/null "http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer" && break; sleep 1; done
chk "Z0 mock up (401 without token)" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer | grep -q 401"

# ── Z0: fresh install + boot (test-only timeout/pacing knobs) ────────
echo "== Z0: fresh install + boot =="
(cd "$PKG" && node install.mjs --non-interactive --target local --dir $W/inst \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > $W/install.log 2>&1)
chk "Z0 install exit 0 (medpad-config.json)" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f $W/inst/medpad-config.json ]; then
  echo "install failed — aborting"; tail -20 $W/install.log; exit 1
fi
(cd $W/inst && MEDPAD_HOLOO_SYNC_TIMEOUT_MS=1500 MEDPAD_HOLOO_PAYMENT_DELAY_MS=1 \
   MEDPAD_HOLOO_PROBE_TIMEOUT_MS=1500 MEDPAD_HOLOO_INVOICE_PROBE_TIMEOUT_MS=1500 \
   node server-manager.mjs start --no-open > $W/boot.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "Z0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"

curl -s -c $W/cj -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o $W/login.json
chk "Z0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

# ── Z1: settings ──────────────────────────────────────────────────────
echo "== Z1: connection settings =="
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"http://127.0.0.1:$MOCK_PORT/TncHoloo/api\",\"dbname\":\"HolooTest\",\"username\":\"holoadmin\",\"password\":\"$HOLOO_PASS\",\"syncIntervalMin\":5}" -o $W/z_set.json
chk "Z1 PUT persists (configured=true)" \
  "py \"import json;d=json.load(open('$W/z_set.json'))['settings'];exit(0 if d['configured'] else 1)\""

wait_sync_done() {
  # waits until the last manual run leaves 'running' (≤ $1 s)
  local timeout=$1
  for i in $(seq 1 "$timeout"); do
    curl -s -b $W/cj $BASE/api/admin/holoo/status -o "$W/z_status.json"
    if py "import json;d=json.load(open('$W/z_status.json'))['sync']['lastRun'];exit(0 if d and d['kind']=='manual' and d['status']!='running' else 1)"; then return 0; fi
    sleep 1
  done
  return 1
}

trigger_sync() {
  curl -s -b $W/cj -o /dev/null -X POST $BASE/api/admin/holoo/sync
}

# ── Z2: the ALL-KEYLESS zero run ───────────────────────────────────────
echo "== Z2: all-keyless zero run (honest error, zero stored) =="
trigger_sync
Z2DONE=1
for i in $(seq 1 60); do
  curl -s -b $W/cj $BASE/api/admin/holoo/status -o $W/z_status.json
  if py "import json;d=json.load(open('$W/z_status.json'))['sync']['lastRun'];exit(0 if d and d['kind']=='manual' and d['status']!='running' else 1)"; then Z2DONE=0; break; fi
  sleep 1
done
chk "Z2 sync finished (≤60s)" "[ '$Z2DONE' = '0' ]"
chk "Z2 run status=error (NOT the synthetic «ناقص» — no section did useful work)" \
  "py \"import json;d=json.load(open('$W/z_status.json'))['sync']['lastRun'];exit(0 if d['status']=='error' else 1)\""
chk "Z2 checked=0 · created=0 (nothing was processed)" \
  "py \"import json;d=json.load(open('$W/z_status.json'))['sync']['lastRun'];exit(0 if d['checked']==0 and d['created']==0 else 1)\""
chk "Z2 customers section = error with the all-skipped verdict" \
  "py \"import json;s=json.load(open('$W/z_status.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['status']=='error' and s['received']==3 and s['valid']==3 and s['skipped']==3 and s['checked']==0 else 1)\""
chk "Z2 note carries the missing key + the REAL response field names (evidence)" \
  "py \"import json;s=json.load(open('$W/z_status.json'))['sync']['lastRun']['sections']['customers'];n=s.get('note') or '';exit(0 if 'ErpCode' in n and 'نام فیلدهای رکورد پاسخ' in n and 'Code' in n and 'Name' in n else 1)\""
chk "Z2 the evidence is in the run errors too" \
  "py \"import json;d=json.load(open('$W/z_status.json'))['sync']['lastRun'];exit(0 if any('کلید یکتای ErpCode نداشت' in e for e in d['errors']) else 1)\""
chk "Z2 ErpCustomer rows = 0 (nothing stored despite 200 + wrapper + records)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==0 else 1)\""
chk "Z2 payments section: 0 targets — Phase 15.6 honest 'not_run' (a manual run with ZERO stored customers is NEVER 'success'; the pre-15.6 'success-without-work' was the audit's false-success finding)" \
  "py \"import json;s=json.load(open('$W/z_status.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='not_run' and s['customers']==0 else 1)\""
chk "Z2 products section = error (timeout — the owner's live Product behavior)" \
  "py \"import json;s=json.load(open('$W/z_status.json'))['sync']['lastRun']['sections']['products'];exit(0 if s['status']=='error' else 1)\""
chk "Z2 invoices section = error (404 → fallback → timeout — the live polarity)" \
  "py \"import json;s=json.load(open('$W/z_status.json'))['sync']['lastRun']['sections']['invoices'];exit(0 if s['status']=='error' else 1)\""

# ── Z3: live-mirror state — 2300 PDF-exact + 2 lowercase + 2 keyless ───
echo "== Z3: live-mirror state (2300 records, PDF-exact string values) =="
python3 - "$MOCK_STATE" << 'PYEOF'
import json, sys, base64
state = json.load(open(sys.argv[1]))
customers = []
def b64(i):
    return base64.b64encode(f"zlcust{i:06d}".encode()).decode()  # bBAP…=-style unique key
for i in range(2296):  # PDF-exact PascalCase records, STRING-typed values per the official PDF
    customers.append({
        "Code": f"{i+1:05d}",
        "Name": f"مشتری آزمایشی {i+1}",
        "NationalId": "1234567890",
        "EconomicId": "1234569999",
        "BedSarfasl": "1030212" if i == 0 else f"1031{i%90:04d}",
        "BesSarfasl": "4010046",
        "IsPurchaser": "true",          # string per the PDF example
        "IsSeller": "false",
        "IsBlackList": "false",
        "Mandeh": "125000.5" if i == 0 else f"{(i*1000)%100000}.5",  # STRING number
        "Credit": "30000.0",
        "CustType": "0",
        "IsVaseteh": "true",
        "VasetehPorsant": "5.0",
        "Tel": f"05138{i%9000000:07d}",
        "Mobile": f"0915{i%90000000:08d}",
        "Fax": "02100000",
        "City": "مشهد",
        "Ostan": "خراسان رضوی",
        "Mantagheh": "1",
        "ZipCode": "9170000000",
        "Address": "آدرس آزمایشی شماره ۱",
        "Job": "داروخانه",
        "Email": "test@example.com",
        "ErpCode": b64(i),
    })
# 2 ALL-LOWERCASE-field records (the Phase 15.4 case-insensitive mapping proof)
customers.append({"erpcode": "bBAPlow0001=", "code": "2297", "name": "مشتری حروف کوچک یک",
                  "mandeh": "777000.5", "credit": "1000.0", "mobile": "09150000001",
                  "city": "مشهد", "ostan": "خراسان رضوی", "isactive": "true"})
customers.append({"erpcode": "bBAPlow0002=", "code": "2298", "name": "مشتری حروف کوچک دو",
                  "mandeh": "888000.5", "credit": "2000.0", "mobile": "09150000002",
                  "city": "مشهد", "ostan": "خراسان رضوی", "isactive": "true"})
# 2 keyless records (mixed-list skip evidence)
customers.append({"Code": "2299", "Name": "مشتری بدون کلید یک", "Tel": "05138000099"})
customers.append({"Code": "2300", "Name": "مشتری بدون کلید دو", "Tel": "05138000098"})
state["customers"] = customers
state["modes"]["Customer"] = "real"
state["sarfasl"] = [
    {"Code": "1030212", "Name": "سرفصل آزمایشی", "Price": 320000},
    {"Code": "1031001", "Name": "سرفصل دوم", "Price": -12500.5},
    {"Code": "1031002", "Name": "سرفصل سوم", "Price": 0},
]
state["kardex"] = {  # the owner's LIVE Kardex probe result: 14 rows for the harvested sample code
    "1030212": [
        {"Code": "1030212", "Comment": f"گردش آزمایشی {k}", "Date": "1404/01/{k+1:02d}",
         "Bed": 1000000 if k % 2 == 0 else 0, "Bes": 0 if k % 2 == 0 else 1000000}
        for k in range(14)
    ]
}
json.dump(state, open(sys.argv[1], 'w'), ensure_ascii=False)
print("state: 2300 customers (2296 exact + 2 lowercase + 2 keyless), sarfasl=3, kardex[1030212]=14")
PYEOF
chk "Z3 fixture written (2300 records)" \
  "py \"import json;s=json.load(open('$MOCK_STATE'));exit(0 if len(s['customers'])==2300 else 1)\""

# ── Z4: THE CORE REPRODUCTION — manual sync under live conditions ─────
echo "== Z4: core reproduction — sync stores customers while other sources fail =="
trigger_sync
Z4DONE=1
for i in $(seq 1 240); do
  curl -s -b $W/cj $BASE/api/admin/holoo/status -o $W/z_status.json
  if py "import json;d=json.load(open('$W/z_status.json'))['sync']['lastRun'];exit(0 if d and d['kind']=='manual' and d['status']!='running' else 1)"; then Z4DONE=0; break; fi
  sleep 1
done
chk "Z4 sync finished (≤240s — 2298 payments targets included)" "[ '$Z4DONE' = '0' ]"
chk "Z4 ErpCustomer rows = 2298 (2296 exact-case + 2 lowercase; 2 keyless skipped)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==2298 else 1)\""
chk "Z4 bridged MedPad customers = 2298 (no auto-assignment; unassigned rows)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM Customer WHERE erpCode IS NOT NULL').fetchone()[0]==2298 else 1)\""
chk "Z4 counts via API: erpCustomers=2298, erpProducts=0, erpPayments=0, holooPurchases=0" \
  "py \"import json;c=json.load(open('$W/z_status.json'))['sync']['counts'];exit(0 if c['erpCustomers']==2298 and c['erpProducts']==0 and c['erpPayments']==0 and c['holooPurchases']==0 else 1)\""
chk "Z4 run status=partial (customers stored; products/invoices/payments failed)" \
  "py \"import json;d=json.load(open('$W/z_status.json'))['sync']['lastRun'];exit(0 if d['status']=='partial' else 1)\""
chk "Z4 customers section: received=2300 · valid=2300 · checked=2298 · created=2298 · skipped=2 (success + note per the Phase-14 skip decision)" \
  "py \"import json;s=json.load(open('$W/z_status.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['received']==2300 and s['valid']==2300 and s['checked']==2298 and s['created']==2298 and s['skipped']==2 and s['status']=='success' else 1)\""
chk "Z4 customers note = skip evidence with the real field names" \
  "py \"import json;s=json.load(open('$W/z_status.json'))['sync']['lastRun']['sections']['customers'];n=s.get('note') or '';exit(0 if '2 رکورد' in n and 'ErpCode' in n and 'نام فیلدهای رکورد پاسخ' in n else 1)\""
chk "Z4 lowercase-field records stored with values read case-insensitively" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\\\"SELECT mandeh,name FROM ErpCustomer WHERE erpCode='bBAPlow0001='\\\").fetchone();exit(0 if r and r[0]==777000.5 and 'حروف کوچک' in r[1] else 1)\""
chk "Z4 STRING-typed Mandeh \"125000.5\" parsed (PDF value forms)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute(\\\"SELECT mandeh FROM ErpCustomer WHERE code='00001' AND mandeh=125000.5\\\").fetchone() else 1)\""
chk "Z4 products section: error + timeout classified in errors" \
  "py \"import json;d=json.load(open('$W/z_status.json'))['sync']['lastRun'];exit(0 if d['sections']['products']['status']=='error' and any('[timeout]' in e for e in d['errors']) else 1)\""
chk "Z4 products failure did NOT block customers (isolation proof)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==2298 else 1)\""
chk "Z4 invoices section: error (every window timed out on the live-slow polarity) — never «موفق» or empty" \
  "py \"import json;s=json.load(open('$W/z_status.json'))['sync']['lastRun']['sections']['invoices'];exit(0 if s['status']=='error' and s['created']==0 else 1)\""
chk "Z4 invoice windows recorded independently (13 windows, all timeouts, per-window fetchMs)" \
  "py \"import json;s=json.load(open('$W/z_status.json'))['sync']['lastRun']['sections']['invoices'];w=s.get('windows') or [];exit(0 if len(w)==13 and all(x['status']=='error' and x['errorKind']=='timeout' for x in w) else 1)\""
chk "Z4 the invoice wire was FILTERED (windows + type; the paramless full-scan is GONE)" \
  "grep -q 'Invoice/Invoice?type=2&date.from=' $MOCK_LOG && ! grep -q 'Invoice/Invoice? auth' $MOCK_LOG"
chk "Z4 payments section: every report was {} → error, NEVER «پرداخت موفق خالی» (2296 sarfasl targets; the 2 lowercase customers have NO sarfasl — honestly skipped, never requested)" \
  "py \"import json;s=json.load(open('$W/z_status.json'))['sync']['lastRun']['sections']['payments'];exit(0 if s['status']=='error' and s['customers']==2296 and (s.get('noSarfasl') or 0)==2 and (s.get('fetchErrors') or 0)==0 else 1)\""
chk "Z4 payments requests were DEDUPED by unique Sarfasl (91 unique codes, not 2296 requests — no duplicate requests)" \
  "TOTAL=\$(grep -c 'Report/GetCustPay?code=10' $MOCK_LOG); [ \"\$TOTAL\" -eq 91 ]"
chk "Z4 no request was ever sent for the sarfasl-less customers (no bBAP-style code on the wire)" \
  "! grep -q 'Report/GetCustPay?code=bBAP' $MOCK_LOG && ! grep -q customerErpCode $MOCK_LOG"
chk "Z4 GetCustPay {} summary error present (unextractable, not success-empty)" \
  "py \"import json;d=json.load(open('$W/z_status.json'))['sync']['lastRun'];exit(0 if any('GetCustPay ساختار شناسایی‌شده نداشت' in e for e in d['errors']) else 1)\""
chk "Z4 no ErpPayment rows (the {} never fabricated payments)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0]==0 else 1)\""

# ── Z5: re-run — idempotency, no duplicate rows ────────────────────────
echo "== Z5: re-run (no duplicates anywhere) =="
trigger_sync
Z5DONE=1
for i in $(seq 1 240); do
  curl -s -b $W/cj $BASE/api/admin/holoo/status -o $W/z_status5.json
  if py "import json;d=json.load(open('$W/z_status5.json'))['sync']['lastRun'];exit(0 if d and d['kind']=='manual' and d['status']!='running' else 1)"; then Z5DONE=0; break; fi
  sleep 1
done
chk "Z5 sync finished" "[ '$Z5DONE' = '0' ]"
chk "Z5 ErpCustomer rows still 2298 (no duplicates)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==2298 else 1)\""
chk "Z5 MedPad bridged customers still 2298 (no duplicate bridge rows)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM Customer WHERE erpCode IS NOT NULL').fetchone()[0]==2298 else 1)\""
chk "Z5 customers section: created=0 · updated=0 · unchanged=2298" \
  "py \"import json;s=json.load(open('$W/z_status5.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['created']==0 and s['updated']==0 and s['unchanged']==2298 and s['skipped']==2 else 1)\""

# ── Z6: mutate one record — the update path ───────────────────────────
echo "== Z6: one-customer update =="
python3 - "$MOCK_STATE" << 'PYEOF'
import json, sys
state = json.load(open(sys.argv[1]))
state["customers"][1]["Mandeh"] = "999999.75"   # exact-case record #2 changes
json.dump(state, open(sys.argv[1], 'w'), ensure_ascii=False)
print("mutated: customer[1].Mandeh -> 999999.75")
PYEOF
trigger_sync
Z6DONE=1
for i in $(seq 1 240); do
  curl -s -b $W/cj $BASE/api/admin/holoo/status -o $W/z_status6.json
  if py "import json;d=json.load(open('$W/z_status6.json'))['sync']['lastRun'];exit(0 if d and d['kind']=='manual' and d['status']!='running' else 1)"; then Z6DONE=0; break; fi
  sleep 1
done
chk "Z6 sync finished" "[ '$Z6DONE' = '0' ]"
chk "Z6 customers section: updated=1 · unchanged=2297 · created=0" \
  "py \"import json;s=json.load(open('$W/z_status6.json'))['sync']['lastRun']['sections']['customers'];exit(0 if s['updated']==1 and s['unchanged']==2297 and s['created']==0 else 1)\""
chk "Z6 the changed balance reached the DB" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer WHERE mandeh=999999.75').fetchone()[0]==1 else 1)\""
chk "Z6 rows still 2298 (update, not insert)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');exit(0 if c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0]==2298 else 1)\""

# ── Z7: battery on the live-mirror state (params echo + shapes) ───────
echo "== Z7: connection-test battery (probe params recorded) =="
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/z_test.json
chk "Z7 battery ok (login + probes)" "py \"import json;d=json.load(open('$W/z_test.json'));exit(0 if d['ok'] else 1)\""
chk "Z7 Customer probe: wrapper Customer · count 2300 · live field names present" \
  "py \"import json;d=json.load(open('$W/z_test.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];exit(0 if e['ok'] and e['wrapper']=='Customer' and e['count']==2300 and 'BedSarfasl' in (e.get('firstRecordKeys') or []) else 1)\""
chk "Z7 Product probe: honest timeout (never «empty data»)" \
  "py \"import json;d=json.load(open('$W/z_test.json'));e=[x for x in d['endpoints'] if x['path']=='Product'][0];exit(0 if (not e['ok']) and e.get('errorKind')=='timeout' else 1)\""
chk "Z7 Invoice probe: 404 route-level (invalid endpoint — never success)" \
  "py \"import json;d=json.load(open('$W/z_test.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice'][0];exit(0 if (not e['ok']) and e.get('status')==404 else 1)\""
chk "Z7 Invoice/Invoice probe: honest timeout" \
  "py \"import json;d=json.load(open('$W/z_test.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'][0];exit(0 if (not e['ok']) and e.get('errorKind')=='timeout' else 1)\""
chk "Z7 GetCustPay P2-Bed probe: 200 + {} (unrecognized — never «موفق خالی») + the REAL Sarfasl code param echoed" \
  "py \"import json;d=json.load(open('$W/z_test.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetCustPay'][0];p=e.get('params') or {};exit(0 if e['ok'] and e.get('kind')=='unrecognized' and p.get('code')=='1030212' and 'customerErpCode' not in p else 1)\""
chk "Z7 GetCustPay P2-Bes probe: the alternative side fired (code=4010046) + the Invoice/Invoice probes were FILTERED windows" \
  "grep -q 'Report/GetCustPay?code=4010046' $MOCK_LOG && grep -q 'Invoice/Invoice?date.from=' $MOCK_LOG"
chk "Z7 GetSarfasl probe: wrapper «report»" \
  "py \"import json;d=json.load(open('$W/z_test.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetSarfasl'][0];exit(0 if e['ok'] and e['wrapper']=='report' else 1)\""
chk "Z7 Kardex probe: 14 rows (live parity) + REAL code/count params recorded" \
  "py \"import json;d=json.load(open('$W/z_test.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetKardexSarfasl'][0];p=e.get('params') or {};exit(0 if e['ok'] and e['count']==14 and p.get('code')=='1030212' and p.get('count')==1600 else 1)\""

# ── Z8: security sweep ────────────────────────────────────────────────
echo "== Z8: security sweep =="
chk "Z8 no plain password in the mock log" "! grep -q '$HOLOO_PASS' $MOCK_LOG"
chk "Z8 no password in any API response of this suite" "! grep -q '$HOLOO_PASS' $W/z_test.json $W/z_status.json $W/z_status5.json $W/z_status6.json"

echo; echo "== zero-sync suite: $PASS passed, $FAIL failed, $SKIP skipped =="
[ "$FAIL" -eq 0 ] || exit 1
exit 0
