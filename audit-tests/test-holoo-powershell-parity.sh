#!/usr/bin/env bash
# test-holoo-powershell-parity.sh — Phase 15.3 (Task 77): reproduce the
# owner's PROVEN PowerShell Holoo connection INSIDE MedPad, against the
# REAL installed bundle with the EXPLICIT local MOCK of the Holoo service
# (audit-tests/holoo-mock.mjs — extended in this phase with tokenStyle).
#
# The golden reference is the owner's PowerShell script (login via
# POST /Login with {"userinfo":{username, userpass=Base64(UTF-8), dbname}},
# Content-Type "application/json; charset=utf-8", Accept "application/json",
# Token taken verbatim from Login.Token and sent as Authorization WITHOUT
# any added "Bearer " prefix, GET Report/GetKardexSarfasl?code&count with
# -TimeoutSec 60, records extracted from the "report" wrapper). Everything
# below drives MedPad's own stack through the same wire contract:
#
#   G0  fresh install + boot + settings + sync (mock in tokenStyle=bare)
#   G1  golden login parity: userinfo fields, Base64(UTF-8) password, the
#       EXACT Content-Type/Accept headers, the /TncHoloo/api base path
#   G2  BARE token passthrough: every GET carries form=bare, never
#       form=bearer (the pre-15.3 "Bearer " normalization would 401 here)
#   G3  PREFIXED token passthrough (documented shape): flip tokenStyle →
#       form=bearer on every GET — verbatim in BOTH directions
#   G4  the two statement GETs are SEQUENTIAL: GetSarfasl completes (slow
#       fixture) before GetKardexSarfasl is issued (timestamp proof)
#   G5  statement basics: wrapper parse, anchored balance, chronology
#   G6  the REAL 718-record fixture under the golden conditions (bare
#       token): exact totals 164344005026 / 166980104110 / −2636099084
#   G7  the connection-test battery reproduces the golden run: 7 probes,
#       GetSarfasl readable, GetKardexSarfasl with the data-harvested
#       Sarfasl code + count=1600 → 718 records
#   G8  boot token drop: a panel restart forces ONE fresh login before the
#       next GET (no legacy-normalized token is ever replayed)
#   G9  error classification: GetSarfasl timeout degrades the anchor but
#       keeps the statement; Kardex timeout → 502 timeout; wrong dbname →
#       502 auth
#   G10 regression + security: sync imports intact, GetCustPay dual param,
#       read-only traffic, no password/token values anywhere
#
# Deterministic: fresh install; curl + python3 (sqlite3 via python3).
# Run:  bash test-holoo-powershell-parity.sh [PKG_DIR]  (HP_WORK=<dir> overrides)
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="${HP_WORK:-/tmp/thp}"
rm -rf "$W"; mkdir -p "$W"
[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3361; RT_PORT=3364; BASE="http://127.0.0.1:$PANEL_PORT"
MOCK_PORT=8421
ADMIN_PASS='HPpass123!'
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
# tokenStyle='bare' = the golden PowerShell conditions: Login.Token comes
# back WITHOUT a "Bearer " prefix and the service accepts ONLY the exact
# token string (the pre-15.3 client normalization would be 401-rejected
# here). customers: 0001 both sarfasl codes (bed wins) · 0002 credit-only ·
# 0003 no code. kardex rows are DESCENDING (the verified live order).
py "
import json
state = {
  'tokenStyle': 'bare',
  'customers': [
    {'ErpCode':'bPSWcust0001=','Code':'00001','Name':'داروخانه پاریته یک','Mandeh':0,'Credit':0,'BedSarfasl':'1030001','BesSarfasl':'1030009','City':'مشهد','Ostan':'خراسان رضوی','IsActive':True,'IsPurchaser':'true','IsSeller':'false'},
    {'ErpCode':'bPSWcust0002=','Code':'00002','Name':'کلینیک پاریته دو','Mandeh':0,'Credit':0,'BesSarfasl':'1030002','City':'مشهد','Ostan':'خراسان رضوی','IsActive':True,'IsPurchaser':'true','IsSeller':'false'},
    {'ErpCode':'bPSWcust0003=','Code':'00003','Name':'آزمایشگاه بدون سرفصل','Mandeh':0,'Credit':0,'City':'تهران','Ostan':'تهران','IsBlackList':True}
  ],
  'products': [
    {'ErpCode':'bPSWprod0001=','Code':'1001','Name':'دارو پاریته','Few':'عدد','BuyPrice':1000,'SellPrice':1500,'m_groupname':'مکمل'}
  ],
  'invoices': [
    {'ErpCode':'bPSWinv0001=','Code':'70001','CustomerErpCode':'bPSWcust0001=','Date':'2026-09-16','SumPrice':1500000,'SumNaghd':1500000,'Nesiyeh':0,'Scot':0,'SanadCode':'7701','Type':'2','Time':'12:00:00'}
  ],
  'payments': {
    '1030001': [
      {'Code':'88001','Name':'دریافت نقدی','Price':1000000,'Date':'1404/08/20','Mandeh':1250000.5}
    ],
    '1030002': []
  },
  'sarfasl': [
    {'Code':'1030001','Name':'حساب جاری مشتریان','Price':320000},
    {'Code':'1030002','Name':'حساب بستانکار کلینیک','Price':100000},
    {'Code':'1030009','Name':'سرفصل مازاد','Price':1}
  ],
  'kardex': {
    '1030001': [
      {'Code':'91001','Date':'2026/12/10','Bed':500000,'Bes':0,'Comment':'دریافت از فروشگاه 2436'},
      {'Code':'91002','Date':'2026/11/05','Bed':0,'Bes':200000,'Comment':'دریافت نقدی از مشتری'},
      {'Code':'91001','Date':'2026/09/18','Bed':120000,'Bes':0,'Comment':'INV 120 - PAID'},
      {'Code':'91003','Date':'2025/07/01','Bed':0,'Bes':30000,'Comment':'چک دریافتی'},
      {'Code':'91004','Date':'2024/02/29','Bed':80000,'Bes':0,'Comment':'فاکتور فروش'},
      {'Code':'91005','Date':'2023/03/21','Bed':0,'Bes':150000,'Comment':'سند افتتاحیه'}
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
chk "mock up (401 without token is fine)" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer | grep -q 401"

# ── G0: fresh install + boot + sync ────────────────────────────────────
echo "== G0: fresh install + boot + sync =="
(cd "$PKG" && node install.mjs --non-interactive --target local --dir $W/inst \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > $W/install.log 2>&1)
chk "G0 install exit 0 (medpad-config.json)" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f $W/inst/medpad-config.json ]; then
  echo "install failed — aborting"; tail -20 $W/install.log; exit 1
fi
(cd $W/inst && MEDPAD_HOLOO_STATEMENT_TIMEOUT_MS=2500 MEDPAD_HOLOO_KARDEX_CACHE_MS=2000 node server-manager.mjs start --no-open > $W/boot.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "G0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"

curl -s -c $W/cj -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o $W/login.json
chk "G0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"http://127.0.0.1:$MOCK_PORT/TncHoloo/api\",\"dbname\":\"HolooTest\",\"username\":\"holoadmin\",\"password\":\"$HOLOO_PASS\",\"syncIntervalMin\":5}" -o $W/h_set.json
chk "G0 holoo settings saved (configured)" "py \"import json;d=json.load(open('$W/h_set.json'))['settings'];exit(0 if d['configured'] else 1)\""
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/sync -o $W/h_sync.json
for i in $(seq 1 40); do
  ST=$(py "import sqlite3;c=sqlite3.connect('$DB');r=c.execute('SELECT status FROM HolooSyncLog ORDER BY startedAt DESC LIMIT 1').fetchone();print(r[0] if r else '')")
  [ "$ST" = "success" ] && break; sleep 2
done
chk "G0 manual sync success (3 customers)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0];exit(0 if n==3 else 1)\""
chk "G0 sync captured BedSarfasl (cust0001 → 1030001)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\\\"SELECT bedSarfasl FROM ErpCustomer WHERE erpCode='bPSWcust0001='\\\").fetchone();exit(0 if r[0]=='1030001' else 1)\""

CID1=$(py "import sqlite3;c=sqlite3.connect('$DB');r=c.execute(\"SELECT id FROM Customer WHERE erpCode='bPSWcust0001='\").fetchone();print(r[0] if r else '')")
[ -n "$CID1" ] && t "G0 MedPad customer id resolved" || f "G0 MedPad customer id resolved"
[ -n "$CID1" ] || { echo "ABORT: CID1 empty"; exit 1; }
STMT="$BASE/api/customers/$CID1/holoo-statement"

# ── G1: golden login parity (mock log) ──────────────────────────────────
echo "== G1: golden login parity =="
HOLOO_PASS_B64=$(python3 -c "import base64;print(base64.b64encode('$HOLOO_PASS'.encode()).decode())")
chk "G1 login sent userinfo fields (user/db exact)" "grep -q 'LOGIN user=holoadmin db=HolooTest' $MOCK_LOG"
chk "G1 password traveled as Base64 (never plain)" "grep -q 'pass=$HOLOO_PASS_B64 ' $MOCK_LOG"
chk "G1 mock log has NO plain password" "! grep -q '$HOLOO_PASS' $MOCK_LOG"
chk "G1 EXACT golden login Content-Type + Accept (charset=utf-8)" \
  "grep -q 'ctype=application/json; charset=utf-8 accept=application/json tokenStyle=bare' $MOCK_LOG"
chk "G1 requests hit the /TncHoloo/api base (same URL the script builds)" \
  "grep -q 'GET /TncHoloo/api/Customer auth=yes form=bare' $MOCK_LOG"

# ── G2: BARE token passthrough (the golden condition) ─────────────────
echo "== G2: bare token passthrough =="
chk "G2 every authenticated GET carried the bare token (form=bare)" \
  "py \"ls=[l for l in open('$MOCK_LOG') if ' auth=yes ' in l];exit(0 if ls and all('form=bare' in l for l in ls) else 1)\""
chk "G2 NO request carried a manufactured form=bearer" "! grep -q 'form=bearer' $MOCK_LOG"
chk "G2 sync imported products too (1 ErpProduct)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpProduct').fetchone()[0];exit(0 if n==1 else 1)\""

# ── G3: PREFIXED token passthrough (the documented shape) ──────────────
echo "== G3: prefixed token passthrough =="
L0=$(wc -l < "$MOCK_LOG")
py "
import json
s=json.load(open('$MOCK_STATE'))
s['tokenStyle']='prefixed'
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/g3test.json
chk "G3 connection test ok under the prefixed (documented) shape" \
  "py \"import json;exit(0 if json.load(open('$W/g3test.json'))['ok'] else 1)\""
tail -n +$((L0+1)) "$MOCK_LOG" > $W/g3lines.txt
chk "G3 prefixed login issued (tokenStyle=prefixed)" "grep -q 'tokenStyle=prefixed' $W/g3lines.txt"
chk "G3 GETs then carried form=bearer (verbatim again)" \
  "py \"ls=[l for l in open('$W/g3lines.txt') if ' auth=' in l];exit(0 if len(ls)>=5 and all('form=bearer' in l for l in ls) else 1)\""
chk "G3 no bare form leaked while prefixed was active" "! grep -q 'form=bare' $W/g3lines.txt"
# back to the golden (bare) conditions + a fresh login so later sections run bare
py "
import json
s=json.load(open('$MOCK_STATE'))
s['tokenStyle']='bare'
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/g3back.json
chk "G3 back to bare: a fresh login happened (tokenStyle=bare)" \
  "py \"ls=[l for l in open('$MOCK_LOG') if 'tokenStyle=bare' in l];exit(0 if len(ls)>=2 else 1)\""

# ── G4: the two statement GETs are SEQUENTIAL ───────────────────────────
echo "== G4: sequential statement GETs =="
py "
import json
s=json.load(open('$MOCK_STATE'))
s['slow']={'GetSarfasl':1500}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
curl -s -b $W/cj -o $W/g4.json "$STMT?refresh=1"
chk "G4 statement ok with the slow Sarfasl fixture" \
  "py \"import json;exit(0 if json.load(open('$W/g4.json'))['ok'] else 1)\""
chk "G4 GetSarfasl COMPLETES before GetKardexSarfasl is issued (≥1.4s gap)" \
  "py \"
import datetime
lines=open('$MOCK_LOG').read().splitlines()
si=max(i for i,l in enumerate(lines) if 'Report/GetSarfasl' in l and ' auth=' in l)
ki=max(i for i,l in enumerate(lines) if 'Report/GetKardexSarfasl' in l and ' auth=' in l)
ts=lambda l: datetime.datetime.strptime(l[:24],'%Y-%m-%dT%H:%M:%S.%fZ')
exit(0 if ki>si and (ts(lines[ki])-ts(lines[si])).total_seconds()>=1.4 else 1)\""
py "
import json
s=json.load(open('$MOCK_STATE'))
s['slow']={}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"

# ── G5: statement basics under the golden conditions ───────────────────
echo "== G5: statement basics =="
curl -s -b $W/cj -o $W/g5.json "$STMT?refresh=1"
chk "G5 debit-first account (bedSarfasl 1030001)" \
  "py \"import json;d=json.load(open('$W/g5.json'));exit(0 if d['account']['code']=='1030001' and d['account']['source']=='bedSarfasl' else 1)\""
chk "G5 6 rows CHRONOLOGICAL (oldest first — api order is descending)" \
  "py \"import json;r=json.load(open('$W/g5.json'))['statement']['rows'];exit(0 if len(r)==6 and r[0]['dateStr']=='2023/03/21' and r[5]['dateStr']=='2026/12/10' else 1)\""
chk "G5 authoritative balance = GetSarfasl Price (320000)" \
  "py \"import json;d=json.load(open('$W/g5.json'));exit(0 if d['balance']['price']==320000 else 1)\""
chk "G5 the statement fetch carried the BARE token (golden form)" \
  "py \"ls=[l for l in open('$MOCK_LOG') if 'Report/GetKardexSarfasl' in l];exit(0 if ls and 'form=bare' in ls[-1] else 1)\""

# ── G6: the REAL 718-record fixture under the golden conditions ───────
echo "== G6: REAL fixture (tools/Holoo-Kardex-1030026.json) =="
FIX="$PKG/tools/Holoo-Kardex-1030026.json"
if [ -f "$FIX" ]; then
  py "
import json
s=json.load(open('$MOCK_STATE'))
fx=json.load(open('$FIX'))
s['kardex']['1030001']=fx['report']
s['sarfasl'][0]={'Code':'1030001','Name':fx['report'][0]['Comment'],'Price':-2636099084}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
  curl -s -b $W/cj -o $W/g6.json "$STMT?refresh=1"
  chk "G6 fixture: 718 rows through MedPad (the PowerShell record count)" \
    "py \"import json;d=json.load(open('$W/g6.json'));exit(0 if len(d['statement']['rows'])==718 else 1)\""
  chk "G6 fixture: Bed total 164344005026 EXACT (owner's verified number)" \
    "py \"import json;d=json.load(open('$W/g6.json'));exit(0 if d['statement']['fullTotals']['bed']==164344005026 else 1)\""
  chk "G6 fixture: Bes total 166980104110 EXACT" \
    "py \"import json;d=json.load(open('$W/g6.json'));exit(0 if d['statement']['fullTotals']['bes']==166980104110 else 1)\""
  chk "G6 fixture: net −2636099084 EXACT" \
    "py \"import json;d=json.load(open('$W/g6.json'));exit(0 if d['statement']['fullNet']==-2636099084 else 1)\""
  chk "G6 fixture: 593 unique Codes of 718 (no dedup)" \
    "py \"import json;r=json.load(open('$W/g6.json'))['statement']['rows'];exit(0 if len(set(x['code'] for x in r))==593 else 1)\""
  chk "G6 fixture: all 718 comments mojibake-repaired (zero C1 controls)" \
    "py \"import json;r=json.load(open('$W/g6.json'))['statement']['rows'];exit(0 if not any(any(0x80<=ord(c)<=0x9f for c in x['comment']) for x in r) else 1)\""
else
  s "G6 fixture regression (tools/Holoo-Kardex-1030026.json missing)"
fi

# ── G7: the connection test reproduces the golden battery ─────────────
echo "== G7: connection-test battery =="
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/test -o $W/g7.json
chk "G7 battery is 9 probes now (Phase 15.5: + windowed T1-b/T1-c invoice probes + GetCustPay Bed/Bes P2 pair)" \
  "py \"import json;d=json.load(open('$W/g7.json'));exit(0 if d['ok'] and len(d['endpoints'])==9 else 1)\""
chk "G7 GetSarfasl probe readable (wrapper report)" \
  "py \"import json;d=json.load(open('$W/g7.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetSarfasl'][0];exit(0 if e['ok'] and e['wrapper']=='report' else 1)\""
chk "G7 GetKardexSarfasl probe ok (fixture → 718 records)" \
  "py \"import json;d=json.load(open('$W/g7.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetKardexSarfasl'][0];exit(0 if e['ok'] and e['count']==718 else 1)\""
chk "G7 Kardex probe used the DATA-HARVESTED Sarfasl code + count=1600" \
  "grep -q 'Report/GetKardexSarfasl?code=1030001&count=1600' $MOCK_LOG"
chk "G7 Invoice/Invoice probes are now FILTERED windows (T1-b + T1-c; never paramless)" \
  "py \"import json;d=json.load(open('$W/g7.json'));es=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'];exit(0 if es[0]['ok'] and (es[0].get('params') or {}).get('date.from') and (es[1].get('params') or {}).get('type')=='2' else 1)\""
chk "G7 every probe carries elapsedMs + timeoutMs" \
  "py \"import json;d=json.load(open('$W/g7.json'));exit(0 if all(e.get('elapsedMs',-1)>=0 and e.get('timeoutMs',0)>0 for e in d['endpoints']) else 1)\""

# ── G8: boot token drop (one fresh login per boot) ────────────────────
echo "== G8: boot token drop =="
L1=$(wc -l < "$MOCK_LOG")
(cd $W/inst && node server-manager.mjs stop --quiet > /dev/null 2>&1)
(cd $W/inst && MEDPAD_HOLOO_STATEMENT_TIMEOUT_MS=2500 MEDPAD_HOLOO_KARDEX_CACHE_MS=2000 node server-manager.mjs start --no-open > $W/boot2.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "G8 panel restarted" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/sync -o $W/g8sync.json
for i in $(seq 1 40); do
  ST=$(py "import sqlite3;c=sqlite3.connect('$DB');r=c.execute('SELECT status FROM HolooSyncLog ORDER BY startedAt DESC LIMIT 1').fetchone();print(r[0] if r else '')")
  [ "$ST" = "success" ] && break; sleep 2
done
chk "G8 post-restart sync success (fresh login worked)" "[ '$ST' = 'success' ]"
chk "G8 the FIRST Holoo traffic after restart is a fresh LOGIN (cache dropped at boot)" \
  "tail -n +$((L1+1)) $MOCK_LOG | head -1 | grep -q 'LOGIN user=holoadmin db=HolooTest'"
tail -n +$((L1+1)) "$MOCK_LOG" > $W/g8lines.txt
chk "G8 the post-restart GETs carry form=bare again" \
  "py \"ls=[l for l in open('$W/g8lines.txt') if ' auth=yes ' in l];exit(0 if ls and all('form=bare' in l for l in ls) else 1)\""

# ── G9: error classification ────────────────────────────────────────────
echo "== G9: error classification =="
py "
import json
s=json.load(open('$MOCK_STATE'))
s['modes']={'GetSarfasl':'timeout'}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
curl -s -b $W/cj -o $W/g9a.json --max-time 20 "$STMT?refresh=1"
chk "G9 GetSarfasl timeout → statement SURVIVES unanchored (warning, rows kept)" \
  "py \"import json;d=json.load(open('$W/g9a.json'));exit(0 if d['ok'] and d['available'] and len(d['statement']['rows'])==718 and d.get('warnings') else 1)\""
py "
import json
s=json.load(open('$MOCK_STATE'))
s['modes']={'GetKardexSarfasl':'timeout'}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
START=$(date +%s%N)
CODE=$(curl -s -b $W/cj -o $W/g9b.json -w '%{http_code}' --max-time 20 "$STMT?refresh=1")
END=$(date +%s%N)
ELAPSED_MS=$(( (END - START) / 1000000 ))
chk "G9 Kardex timeout → 502 errorKind=timeout (per-request budget)" \
  "[ '$CODE' = '502' ] && py \"import json;d=json.load(open('$W/g9b.json'));exit(0 if d.get('errorKind')=='timeout' else 1)\""
chk "G9 timeout classified within the shrunken 2.5s budget (+tolerance)" "[ $ELAPSED_MS -le 8000 ]"
py "
import json
s=json.load(open('$MOCK_STATE'))
s['modes']={'GetKardexSarfasl':'fail'}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
CODE=$(curl -s -b $W/cj -o $W/g9c.json -w '%{http_code}' --max-time 20 "$STMT?refresh=1")
chk "G9 Kardex HTTP 500 → 502 errorKind=http (its own error, per endpoint)" \
  "[ '$CODE' = '502' ] && py \"import json;d=json.load(open('$W/g9c.json'));exit(0 if d.get('errorKind')=='http' else 1)\""
py "
import json
s=json.load(open('$MOCK_STATE'))
s['modes']={}
json.dump(s,open('$MOCK_STATE','w'),ensure_ascii=False)
"
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d '{"dbname":"WrongDB"}' > /dev/null
curl -s -b $W/cj -o $W/g9d.json "$STMT?refresh=1" --max-time 20
chk "G9 login refusal (wrong dbname) → 502 errorKind=auth" \
  "py \"import json;d=json.load(open('$W/g9d.json'));exit(0 if d.get('errorKind')=='auth' else 1)\""
curl -s -b $W/cj -X PUT $BASE/api/admin/holoo/settings -H 'content-type: application/json' \
  -d '{"dbname":"HolooTest"}' > /dev/null

# ── G10: regression + security sweep ────────────────────────────────────
echo "== G10: regression + security =="
curl -s -b $W/cj -X POST $BASE/api/admin/holoo/sync -o $W/g10sync.json
for i in $(seq 1 40); do
  ST=$(py "import sqlite3;c=sqlite3.connect('$DB');r=c.execute('SELECT status FROM HolooSyncLog ORDER BY startedAt DESC LIMIT 1').fetchone();print(r[0] if r else '')")
  [ "$ST" = "success" ] && break; sleep 2
done
chk "G10 sync still succeeds after the parity changes" "[ '$ST' = 'success' ]"
chk "G10 ErpCustomer count intact (3)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0];exit(0 if n==3 else 1)\""
chk "G10 ErpPayment count intact (1)" \
  "py \"import sqlite3;c=sqlite3.connect('$DB');n=c.execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0];exit(0 if n==1 else 1)\""
chk "G10 GetCustPay carries ONLY the documented Sarfasl code parameter (Phase 15.5)" \
  "grep -q 'Report/GetCustPay?code=1030001' $MOCK_LOG && ! grep -q customerErpCode $MOCK_LOG"
chk "G10 the customer WITHOUT a Sarfasl was never requested (noSarfasl — no wasted request)" \
  "! grep -q 'Report/GetCustPay?code=bBAP' $MOCK_LOG"
chk "G10 no paramless Invoice/Invoice request (the full-scan is banned) + windowed+typed wire" \
  "! grep -q 'Invoice/Invoice? auth' $MOCK_LOG && grep -q 'Invoice/Invoice?type=2&date.from=' $MOCK_LOG"
chk "G10 ALL traffic read-only (no POST beyond Login in the mock log)" \
  "! grep -q 'POST /TncHoloo' $MOCK_LOG"
chk "G10 no plain password in the mock log" "! grep -q '$HOLOO_PASS' $MOCK_LOG"
chk "G10 no token VALUE ever logged by the mock (form only)" "! grep -q 'mock-token' $MOCK_LOG"
chk "G10 no password/token in any panel response captured" \
  "! grep -q '$HOLOO_PASS' $W/g5.json $W/g6.json $W/g7.json 2>/dev/null && ! grep -q 'mock-token' $W/g5.json $W/g6.json $W/g7.json 2>/dev/null"
PAY_BEFORE=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0])")
curl -s -b $W/cj -o /dev/null "$STMT?refresh=1"
curl -s -b $W/cj -o /dev/null "$STMT?refresh=1"
PAY_AFTER=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM ErpPayment').fetchone()[0])")
chk "G10 repeated statements persist ZERO financial records" "[ '$PAY_BEFORE' = '$PAY_AFTER' ]"

echo ""
echo "== RESULT: PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
[ $FAIL -eq 0 ] || exit 1
exit 0
