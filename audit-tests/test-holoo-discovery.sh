#!/usr/bin/env bash
# test-holoo-discovery.sh — HOLOO-LIVE-API-DISCOVERY (Nov 2026; v2 after the
# Task 75.1 audit): OFFLINE proof of the discovery-layer claims in
# docs/HOLOO-LIVE-API-DISCOVERY.md.
#
# Runs the REAL installed bundle against EXPLICIT local mocks on 127.0.0.1
# (audit-tests/holoo-mock.mjs — NOT modified by this suite — plus the
# dedicated live-polarity holoo-disc-mock.mjs for D7/D8) and locks the
# following findings WITHOUT any real Holoo connection, WITHOUT touching the
# sync engine, and WITHOUT any real customer data (every record is synthetic
# — bBAP… prefixes are invented).
#
# HONEST-CLAIMS HEADER (Task 75.1, correction 6):
#   * NO test in this suite is a live validation of the owner's service.
#     What these tests DO prove: MedPad's extractor / classifier / probe
#     behave compatibly with the documented and observed response shapes.
#   * The 2,294 / 414 records in D4 are ARTIFICIAL (a scale/wrapper/
#     behavior replica of the owner's live observation) — not real data and
#     not proof that the live lists are complete (completeness stays
#     PARTIALLY VERIFIED until the owner's count match).
#   * D5 is the positive control that makes D4's negative meaningful: the
#     pagination detector is awake, not asleep.
#   * D3 replays the parser's behavior on the observed empty-object shapes.
#   * D7/D8 (correction 4) run against the DEDICATED live-polarity mock:
#     /Invoice -> 404, /Invoice/Invoice -> the documented read route.
#     They prove extractor/classifier compatibility with BOTH polarities
#     ONLY — nothing about the real service's responsiveness (the route on
#     the real deployment stays NOT VERIFIED; discovery doc §۷.۱).
#
# SAFE-WORKDIR MECHANISM (Task 75.1, correction 3):
#   * W is ALWAYS a unique `mktemp -d` directory created by THIS run
#     (default parent /tmp -> /tmp/thldisc.XXXXXXXX) and carries a
#     `.thldisc-owned` marker.
#   * HL_DISC_WORK, if set, is used ONLY as the PARENT of that unique dir —
#     it is NEVER deleted and NEVER becomes W itself; a pre-existing dir
#     with content inside the parent is left untouched.
#   * Unsafe overrides (empty / relative / '/' / $HOME / the package dir /
#     an existing file) are REJECTED with exit 2 BEFORE anything is created
#     or started.
#   * The cleanup trap removes ONLY this run's marked dir and only on
#     success; on failure or HL_DISC_KEEP=1 the dir is KEPT and its path
#     printed. The trap also kills the two mocks this run started and stops
#     the server this run booted — nothing else.
#   * Exit codes: 0 = all green · 1 = test failure / aborted run ·
#     2 = unsafe-invocation rejection.
#
#   D0  fresh install + boot + admin login + common mock up
#   D1  DOCUMENTED INVOICE CONTRACT via the common mock: {"invoice":[{…}]}
#       → the extractor unwraps `invoice` + the documented keys.
#   D2  DOCUMENTED GetCustPay CONTRACT via the common mock: {"report":[{…}]}
#   D3  LIVE EMPTY-RESPONSE CLASSIFICATION: HTTP 200 + {} (and {report:[]})
#       → a REAL EMPTY RESULT, not a parsing failure, not an HTTP error.
#   D4  LIVE-SCALE PARITY: 2,294 synthetic customers + 414 synthetic
#       products, live wrappers, pagination NOT detected (artificial data).
#   D5  PAGINATION POSITIVE CONTROL: WITH page/total metadata the detector
#       flips to detected=true + suspectedIncomplete=true.
#   D6  DISCOVERY DOC VALIDATION: 6 detailed endpoint sections x 10
#       attributes + mandated status vocabulary + the live numbers.
#   D7  CURRENT-PATH extraction via the DEDICATED live-polarity mock
#       (/Invoice -> 404, /Invoice/Invoice -> documented {invoice:[…]}) —
#       extractor compatibility with both polarities ONLY.
#   D8  HUNG read path (timeout mode, probe budget shrunk to 1.5s via
#       MEDPAD_HOLOO_INVOICE_PROBE_TIMEOUT_MS at boot) -> errorKind=timeout
#       with the reported timeoutMs — a FAST simulation of the live
#       30,000ms classification, not a reproduction of it.
#
# Deterministic: fresh install; curl + python3. No network beyond 127.0.0.1.
# Read-only towards the panel APIs (settings PUT + probe POST only — the
# sync engine is never triggered). The plain Holoo password must never
# appear in any probe response (SEC sweep).
#
# Run:  bash test-holoo-discovery.sh [PKG_DIR]
#       (HL_DISC_WORK=<parent-dir> overrides the workdir PARENT only;
#        HL_DISC_KEEP=1 keeps the workdir after a failure)
set -u
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }

# ── safe unique workdir (correction 3) — reject unsafe overrides first ──
reject_override() {
  echo "HL_DISC_WORK REJECTED (unsafe override): $1" >&2
  echo "aborting before any workdir creation or process start (exit 2)" >&2
  exit 2
}
if [ -n "${HL_DISC_WORK+x}" ]; then
  [ -n "$HL_DISC_WORK" ] || reject_override "empty value"
  case "$HL_DISC_WORK" in
    /*) ;;
    *)  reject_override "relative path (must be absolute): '$HL_DISC_WORK'" ;;
  esac
  [ "$HL_DISC_WORK" != "/" ]     || reject_override "'/' is not an allowed workdir parent"
  [ "$HL_DISC_WORK" != "$HOME" ]  || reject_override "\$HOME is not an allowed workdir parent"
  if [ -d "$HL_DISC_WORK" ] && [ "$(cd "$HL_DISC_WORK" && pwd)" = "$PKG" ]; then
    reject_override "the package dir itself is not a workdir parent"
  fi
  [ ! -f "$HL_DISC_WORK" ] || reject_override "existing file (not a directory): '$HL_DISC_WORK'"
fi
W="$(mktemp -d "${HL_DISC_WORK:-/tmp}/thldisc.XXXXXXXX")" || { echo "mktemp failed for the workdir parent '${HL_DISC_WORK:-/tmp}'"; exit 1; }
touch "$W/.thldisc-owned"   # ownership marker — cleanup removes ONLY marked dirs
echo "== PKG: $PKG =="
echo "== WORKDIR: $W =="

[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
[ -f "$PKG/docs/HOLOO-LIVE-API-DISCOVERY.md" ] || { echo "discovery doc missing: $PKG/docs/HOLOO-LIVE-API-DISCOVERY.md"; exit 1; }
[ -f "$PKG/audit-tests/holoo-mock.mjs" ] || { echo "common mock missing: $PKG/audit-tests/holoo-mock.mjs"; exit 1; }
[ -f "$PKG/audit-tests/holoo-disc-mock.mjs" ] || { echo "dedicated mock missing: $PKG/audit-tests/holoo-disc-mock.mjs"; exit 1; }

PANEL_PORT=3353; RT_PORT=3356; BASE="http://127.0.0.1:$PANEL_PORT"
MOCK_PORT=8413; DISC_PORT=8414
ADMIN_PASS='HLdisc123!'
HOLOO_PASS='HolooPass123!'
DB="$W/inst/panel/db/custom.db"
MOCK_STATE="$W/holoo-state.json"
MOCK_LOG="$W/holoo-requests.log"
DOC="$PKG/docs/HOLOO-LIVE-API-DISCOVERY.md"

cleanup() {
  rc=$?
  [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null
  [ -n "${DISC_MOCK_PID:-}" ] && kill "$DISC_MOCK_PID" 2>/dev/null
  if [ -d "$W/inst" ]; then
    (cd "$W/inst" && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  fi
  if [ "$rc" -eq 0 ] && [ "${HL_DISC_KEEP:-0}" != "1" ]; then
    if [ -f "$W/.thldisc-owned" ]; then rm -rf "$W"; fi
  else
    echo "== kept workdir (failure or HL_DISC_KEEP=1): $W ==" >&2
  fi
}
trap cleanup EXIT

# ── the COMMON mock Holoo service (existing file, unmodified; ALL DATA SYNTHETIC) ─
# State: 2,294 customers + 414 products (the owner's LIVE counts, synthetic
# content), documented invoice + GetCustPay shapes via raw modes.
python3 - "$MOCK_STATE" << 'SEOF'
import json, sys
n_cust, n_prod = 2294, 414
customers = []
for i in range(1, n_cust + 1):
    customers.append({
        "ErpCode": f"bBAPd{i:05d}=", "Code": f"{i:05d}",
        "Name": f"مشتری آزمایشی {i}",
        "BedSarfasl": f"103{i:04d}", "BesSarfasl": f"401{i:04d}",
        "Mandeh": 0, "Credit": 0, "City": "مشهد", "Ostan": "خراسان رضوی",
        "IsActive": True,
    })
products = []
for i in range(1, n_prod + 1):
    products.append({
        "ErpCode": f"bBAPp{i:05d}=", "Code": f"{i:05d}",
        "Name": f"کالای آزمایشی {i}", "Few": "عدد",
        "BuyPrice": 100, "SellPrice": 150, "m_groupname": "آزمایشی",
    })
state = {
    "customers": customers,
    "products": products,
    "invoices": [],
    "payments": {},
    "modes": {"Invoice": "raw", "GetCustPay": "raw"},
    # the DOCUMENTED invoice-list shape (official PDF /Invoice section)
    "rawInvoice": {"invoice": [{
        "Code": "10001", "Type": "2", "SanadCode": "4501",
        "CustomerName": "مشتری آزمایشی ۱", "CustomerErpCode": "bBAPd00001=",
        "Date": "2026/11/10", "Time": "12:45:41",
        "SumNaghd": "0.0", "SumNesiyeh": "1000", "SumDiscount": "0.0",
        "SumCheck": "0.0", "SumLevy": "0.0", "SumScot": "0.0",
        "SumPrice": "3.02352E8", "ErpCode": "bBAPinv0001=",
    }]},
    # the DOCUMENTED GetCustPay shape (official PDF Report section)
    "rawGetCustPay": {"report": [{
        "Code": "00001", "Name": "مشتری آزمایشی ۱",
        "Price": "1530000.0", "Date": "2026/11/10", "Mandeh": "0.0",
    }]},
}
json.dump(state, open(sys.argv[1], 'w'), ensure_ascii=False)
print(f"state written: {n_cust} customers, {n_prod} products (ALL SYNTHETIC)")
SEOF
node "$PKG/audit-tests/holoo-mock.mjs" "$MOCK_PORT" "$MOCK_STATE" "$MOCK_LOG" > "$W/mock.log" 2>&1 &
MOCK_PID=$!
for i in $(seq 1 15); do curl -s -o /dev/null "http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer" && break; sleep 1; done
chk "D0 common mock up (401 without token is fine)" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer | grep -q 401"

# ── D0: fresh install + boot + login ─────────────────────────────────
echo "== D0: fresh install + boot =="
(cd "$PKG" && node install.mjs --non-interactive --target local --dir "$W/inst" \
   --port "$PANEL_PORT" --rt-port "$RT_PORT" \
   --admin-user admin --admin-pass "$ADMIN_PASS" > "$W/install.log" 2>&1)
chk "D0 install exit 0 (medpad-config.json)" "[ -f '$W/inst/medpad-config.json' ]"
if [ ! -f "$W/inst/medpad-config.json" ]; then
  echo "install failed — aborting (broken or incomplete package?)"; tail -20 "$W/install.log"; exit 1
fi
# the invoice probe budget is shrunk ONLY for this suite's boot (fast D8);
# the default 30,000ms ≈ the live observation. Other probes / the sync are
# untouched (the knob is invoice-probe-specific).
(cd "$W/inst" && MEDPAD_HOLOO_INVOICE_PROBE_TIMEOUT_MS=1500 node server-manager.mjs start --no-open > "$W/boot.log" 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "D0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
curl -s -c "$W/cj" -X POST "$BASE/api/login" -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o "$W/login.json"
chk "D0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""
curl -s -b "$W/cj" -X PUT "$BASE/api/admin/holoo/settings" -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"http://127.0.0.1:$MOCK_PORT/TncHoloo/api\",\"dbname\":\"HolooTest\",\"username\":\"holoadmin\",\"password\":\"$HOLOO_PASS\",\"syncIntervalMin\":5}" -o "$W/h_set.json"
chk "D0 holoo settings saved (configured=true)" \
  "py \"import json;d=json.load(open('$W/h_set.json'))['settings'];exit(0 if d['configured'] else 1)\""
chk "D0 sync stays disabled in this suite (no background runs)" \
  "py \"import json;d=json.load(open('$W/h_set.json'))['settings'];exit(0 if d['enabled'] is False else 1)\""

# ── probe round 1: documented contracts + live-scale parity ──────────
echo "== D1+D2+D4: probe round 1 (documented shapes + live-scale lists) =="
curl -s -b "$W/cj" -X POST "$BASE/api/admin/holoo/test" -o "$W/probe1.json"
# Phase 15.5: the battery is 9 probes now — the 5 readable routes + the two
# FILTERED Invoice/Invoice probes (T1-b window-only, T1-c window+type) +
# the GetCustPay Bed/Bes Sarfasl pair (P2). On this common mock the
# Invoice/Invoice mode is 'real' with an EMPTY invoice list → the windowed
# probes see a VALID EMPTY window (ok, count 0) — never an error.
chk "D0 probe round 1 ok (login + 9 endpoints)" \
  "py \"import json;d=json.load(open('$W/probe1.json'));exit(0 if d['ok'] and len(d['endpoints'])==9 else 1)\""

echo "== D1: documented invoice contract extraction =="
chk "D1 Invoice: 200 + wrapped {invoice:array(1)}" \
  "py \"import json;d=json.load(open('$W/probe1.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice'][0];exit(0 if e['ok'] and e['status']==200 and e['shape']=='object{invoice:array(1)}' and e['kind']=='wrapped' else 1)\""
chk "D1 Invoice: wrapper 'invoice' + count 1" \
  "py \"import json;d=json.load(open('$W/probe1.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice'][0];exit(0 if e['wrapper']=='invoice' and e['count']==1 else 1)\""
chk "D1 Invoice: documented fields visible in the probe's 12-key diagnostic window" \
  "py \"import json;d=json.load(open('$W/probe1.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice'][0];k=e.get('firstRecordKeys') or [];need=['Code','Type','SanadCode','CustomerName','CustomerErpCode','Date','Time','SumNaghd','SumNesiyeh','SumDiscount','SumCheck','SumLevy'];exit(0 if k[:12]==need else 1)\""
chk "D1 Invoice/Invoice T1-b: FILTERED window probe → valid EMPTY window (ok, count 0, params date.from/date.to)" \
  "py \"import json;d=json.load(open('$W/probe1.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'][0];exit(0 if e['ok'] and e['count']==0 and (e.get('params') or {}).get('date.from') and 'type' not in (e.get('params') or {}) else 1)\""
chk "D1 Invoice/Invoice T1-c: window + type param on the wire (kiarad read code)" \
  "py \"import json;d=json.load(open('$W/probe1.json'));es=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'];e=es[1];exit(0 if e['ok'] and (e.get('params') or {}).get('type')=='2' else 1)\""
chk "D1 the wire NEVER carries a paramless Invoice/Invoice request (full-scan banned)" \
  "! grep -q 'Invoice/Invoice? auth' '$MOCK_LOG'"

echo "== D2: documented GetCustPay contract extraction =="
chk "D2 GetCustPay: 200 + wrapped {report:array(1)}" \
  "py \"import json;d=json.load(open('$W/probe1.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetCustPay'][0];exit(0 if e['ok'] and e['status']==200 and e['shape']=='object{report:array(1)}' and e['kind']=='wrapped' else 1)\""
chk "D2 GetCustPay: wrapper 'report' + documented fields (Code/Name/Price/Date/Mandeh)" \
  "py \"import json;d=json.load(open('$W/probe1.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetCustPay'][0];k=e.get('firstRecordKeys') or [];exit(0 if e['wrapper']=='report' and e['count']==1 and all(x in k for x in ['Code','Name','Price','Date','Mandeh']) else 1)\""
chk "D2 the wire carries the DOCUMENTED code parameter with the REAL Sarfasl value (BedSarfasl 1030001 — Phase 15.5)" \
  "grep -q 'Report/GetCustPay?code=1030001' '$MOCK_LOG'"
chk "D2 the P2-alternative Bes-side probe also fired (code=4010001, the BesSarfasl sample)" \
  "grep -q 'Report/GetCustPay?code=4010001' '$MOCK_LOG'"
chk "D2 the undocumented customerErpCode parameter is GONE from the wire" \
  "! grep -q customerErpCode '$MOCK_LOG'"

echo "== D4: live-scale parity (2294/414, wrappers, no pagination signals) =="
chk "D4 Customer: count exactly 2294 with live wrapper 'Customer'" \
  "py \"import json;d=json.load(open('$W/probe1.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];exit(0 if e['ok'] and e['wrapper']=='Customer' and e['count']==2294 else 1)\""
chk "D4 Customer: pagination NOT detected (no page/total signals — live parity)" \
  "py \"import json;d=json.load(open('$W/probe1.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];p=e.get('pagination') or {};exit(0 if p.get('detected') is False else 1)\""
chk "D4 Product: count exactly 414 with live lowercase wrapper 'product'" \
  "py \"import json;d=json.load(open('$W/probe1.json'));e=[x for x in d['endpoints'] if x['path']=='Product'][0];exit(0 if e['ok'] and e['wrapper']=='product' and e['count']==414 else 1)\""
chk "D4 Product: pagination NOT detected" \
  "py \"import json;d=json.load(open('$W/probe1.json'));e=[x for x in d['endpoints'] if x['path']=='Product'][0];p=e.get('pagination') or {};exit(0 if p.get('detected') is False else 1)\""

# ── D3: live empty-response classification ───────────────────────────
echo "== D3: live empty-object classification =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['rawGetCustPay'] = {}          # the EXACT live observation: HTTP 200 + {}
json.dump(st, open(p, 'w'), ensure_ascii=False)
PEOF
curl -s -b "$W/cj" -X POST "$BASE/api/admin/holoo/test" -o "$W/probe2.json"
chk "D3a live shape {} → 200 + REAL EMPTY RESULT (ok=true, count=0)" \
  "py \"import json;d=json.load(open('$W/probe2.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetCustPay'][0];exit(0 if e['ok'] and e['status']==200 and e['count']==0 else 1)\""
chk "D3a classified 'unrecognized' — NOT a parsing failure (invalid-response) nor HTTP error" \
  "py \"import json;d=json.load(open('$W/probe2.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetCustPay'][0];exit(0 if e['kind']=='unrecognized' else 1)\""
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['rawGetCustPay'] = {"report": []}   # the array-empty variant
json.dump(st, open(p, 'w'), ensure_ascii=False)
PEOF
curl -s -b "$W/cj" -X POST "$BASE/api/admin/holoo/test" -o "$W/probe3.json"
chk "D3b live variant {report:[]} → 200 + wrapped with count 0" \
  "py \"import json;d=json.load(open('$W/probe3.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetCustPay'][0];exit(0 if e['ok'] and e['status']==200 and e['kind']=='wrapped' and e['wrapper']=='report' and e['count']==0 else 1)\""

# ── D5: pagination positive control ──────────────────────────────────
echo "== D5: pagination positive control =="
python3 - "$MOCK_STATE" << 'PEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st.pop('rawInvoice', None)
st.pop('rawGetCustPay', None)
st['modes'] = {"Customer": "paginated"}   # full list + TotalCount/Page/PageCount
st['pagTotal'] = 6882                     # 3x the received count
json.dump(st, open(p, 'w'), ensure_ascii=False)
PEOF
curl -s -b "$W/cj" -X POST "$BASE/api/admin/holoo/test" -o "$W/probe4.json"
chk "D5 WITH pagination metadata the detector flips to detected=true" \
  "py \"import json;d=json.load(open('$W/probe4.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];p=e.get('pagination') or {};exit(0 if p.get('detected') is True else 1)\""
chk "D5 totalCount 6882 > received 2294 → suspectedIncomplete=true (D4 negative is meaningful)" \
  "py \"import json;d=json.load(open('$W/probe4.json'));e=[x for x in d['endpoints'] if x['path']=='Customer'][0];p=e.get('pagination') or {};exit(0 if p.get('totalCount')==6882 and p.get('suspectedIncomplete') is True else 1)\""

# ── D6: discovery doc validation ─────────────────────────────────────
echo "== D6: discovery doc contract validation =="
D6RC=0
python3 - "$DOC" > "$W/d6.log" 2>&1 << 'PEOF' || D6RC=1
import re, sys
doc = open(sys.argv[1], encoding='utf-8').read()
problems = []

# (1) every DETAILED endpoint section ۳.۱..۳.۶ carries the 10 required attributes
#     (sections ۳.۷..۳.۱۰ are compact summary sections by design — not checked here)
required = ["Route", "HTTP Method", "پارامتر", "Headers", "شکل پاسخ",
            "Wrapper", "صفحه‌بندی", "تعداد رکورد", "وضعیت تأیید", "محدودیت"]
sections = re.split(r'\n### ', doc)
detailed = []
for s in sections:
    m = re.match(r'۳\.(\d+)', s)
    if m and 1 <= int(m.group(1)) <= 6:
        detailed.append(s)
if len(detailed) != 6:
    problems.append(f"expected exactly 6 detailed sections (۳.۱..۳.۶), found {len(detailed)}")
for s in detailed:
    title = s.split('\n', 1)[0]
    for req in required:
        if req not in s:
            problems.append(f"section {title}: missing attribute '{req}'")

# (2) summary-table statuses (column 4) use only the mandated vocabulary
#     (Task 75.1: the status check is scoped to the §۰ summary table ONLY —
#     the doc's other numbered tables, e.g. §۷.۰'s 3-column priority table,
#     are not status tables by design)
allowed = ["VERIFIED", "PARTIALLY VERIFIED", "NOT VERIFIED", "FAILED", "خارج از دامنه"]
m0 = re.search(r'^## ۰\..*?(?=^## )', doc, re.M | re.S)
if not m0:
    problems.append("section ۰ (executive summary) not found")
    sec0 = ""
else:
    sec0 = m0.group(0)
rows = re.findall(r'^\|\s*\d+\s*\|[^|]*\|[^|]*\|\s*([^|]*)', sec0, re.M)
if len(rows) < 10:
    problems.append(f"expected >= 10 summary rows in §۰, found {len(rows)}")
for r in rows:
    status = r.replace('*', '').strip()
    if not any(status == a or status.startswith(a + ' ') or status.startswith(a + '(') for a in allowed):
        problems.append(f"summary row status not in vocabulary: '{status}'")

# (3) the four live observations are recorded verbatim
for needle in ["۲٬۲۹۴", "۴۱۴", "404", "۳۰٬۰۰۰"]:
    if needle not in doc:
        problems.append(f"live observation missing from doc: '{needle}'")

if problems:
    print("D6 PROBLEMS:")
    for p in problems:
        print(" -", p)
    sys.exit(1)
print(f"D6 OK: {len(detailed)} detailed sections x 10 attributes, {len(rows)} summary rows status-checked")
PEOF
chk "D6 discovery doc: 10 attributes per endpoint + mandated status vocabulary + live numbers" "[ '$D6RC' = '0' ]"
[ "$D6RC" = '0' ] || cat "$W/d6.log"

# ── D7/D8: the DEDICATED live-polarity mock (correction 4) ────────────
# The common mock (untouched) models the Task-12 fixture polarity
# (/Invoice readable, /Invoice/Invoice 404). The owner's LIVE build showed
# the opposite: /Invoice -> 404, /Invoice/Invoice -> the documented read
# route (and a timeout when called unfiltered). holoo-disc-mock.mjs models
# that live polarity so D7/D8 prove extractor/classifier compatibility with
# BOTH — and NOTHING about the real service (doc §۷.۱: still NOT VERIFIED).
echo "== D7: dedicated live-polarity mock (documented mode) =="
DISC_STATE="$W/disc-state.json"
DISC_LOG="$W/disc-requests.log"
python3 - "$DISC_STATE" << 'DEOF'
import json, sys
# ALL DATA SYNTHETIC (bBAP… prefixes invented). The invoice record is the
# DOCUMENTED shape (same documented keys as the common mock's D1 fixture);
# the polarity differs: /Invoice -> 404, /Invoice/Invoice -> documented.
state = {
    "mode": "documented",
    "customers": [
        {"ErpCode": "bBAPd00001=", "Code": "00001", "Name": "مشتری آزمایشی ۱",
         "BedSarfasl": "1030001", "BesSarfasl": "4010001", "Mandeh": 0,
         "Credit": 0, "City": "مشهد", "Ostan": "خراسان رضوی", "IsActive": True},
        {"ErpCode": "bBAPd00002=", "Code": "00002", "Name": "مشتری آزمایشی ۲",
         "BedSarfasl": "1030002", "BesSarfasl": "4010002", "Mandeh": 0,
         "Credit": 0, "City": "مشهد", "Ostan": "خراسان رضوی", "IsActive": True},
        {"ErpCode": "bBAPd00003=", "Code": "00003", "Name": "مشتری آزمایشی ۳",
         "BedSarfasl": "1030003", "BesSarfasl": "4010003", "Mandeh": 0,
         "Credit": 0, "City": "مشهد", "Ostan": "خراسان رضوی", "IsActive": True},
    ],
    "products": [
        {"ErpCode": "bBAPp00001=", "Code": "00001", "Name": "کالای آزمایشی ۱",
         "Few": "عدد", "BuyPrice": 100, "SellPrice": 150, "m_groupname": "آزمایشی"},
        {"ErpCode": "bBAPp00002=", "Code": "00002", "Name": "کالای آزمایشی ۲",
         "Few": "عدد", "BuyPrice": 100, "SellPrice": 150, "m_groupname": "آزمایشی"},
        {"ErpCode": "bBAPp00003=", "Code": "00003", "Name": "کالای آزمایشی ۳",
         "Few": "عدد", "BuyPrice": 100, "SellPrice": 150, "m_groupname": "آزمایشی"},
    ],
    "invoice": {"invoice": [{
        "Code": "10001", "Type": "2", "SanadCode": "4501",
        "CustomerName": "مشتری آزمایشی ۱", "CustomerErpCode": "bBAPd00001=",
        "Date": "2026/11/10", "Time": "12:45:41",
        "SumNaghd": "0.0", "SumNesiyeh": "1000", "SumDiscount": "0.0",
        "SumCheck": "0.0", "SumLevy": "0.0", "SumScot": "0.0",
        "SumPrice": "3.02352E8", "ErpCode": "bBAPinv0001=",
    }]},
    "custPay": {"report": [
        {"Code": "00001", "Name": "مشتری آزمایشی ۱",
         "Price": "1530000.0", "Date": "2026/11/10", "Mandeh": "0.0"}
    ]},
}
json.dump(state, open(sys.argv[1], 'w'), ensure_ascii=False)
print("disc state written: live polarity, documented mode (ALL SYNTHETIC)")
DEOF
node "$PKG/audit-tests/holoo-disc-mock.mjs" "$DISC_PORT" "$DISC_STATE" "$DISC_LOG" > "$W/disc-mock.log" 2>&1 &
DISC_MOCK_PID=$!
for i in $(seq 1 15); do curl -s -o /dev/null "http://127.0.0.1:$DISC_PORT/TncHoloo/api/Customer" && break; sleep 1; done
chk "D7 dedicated live-polarity mock up (401 without token)" "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:$DISC_PORT/TncHoloo/api/Customer | grep -q 401"
curl -s -b "$W/cj" -X PUT "$BASE/api/admin/holoo/settings" -H 'content-type: application/json' \
  -d "{\"baseUrl\":\"http://127.0.0.1:$DISC_PORT/TncHoloo/api\",\"dbname\":\"HolooTest\",\"username\":\"holoadmin\",\"password\":\"$HOLOO_PASS\",\"syncIntervalMin\":5}" -o "$W/h_set2.json"
curl -s -b "$W/cj" -X POST "$BASE/api/admin/holoo/test" -o "$W/probe5.json"
# Phase 15.5: 9 probes here too; the Invoice/Invoice probes are now the
# FILTERED windows (this mock serves the documented body regardless of the
# date params — extractor compatibility is what D7 proves) and GetCustPay
# probes fire with the harvested Bed/Bes Sarfasl samples.
chk "D7 probe round on the live-polarity mock ok (login + 9 endpoints)" \
  "py \"import json;d=json.load(open('$W/probe5.json'));exit(0 if d['ok'] and len(d['endpoints'])==9 else 1)\""
echo "== D7: documented contract extracted from the CURRENT read path =="
chk "D7 Invoice/Invoice (the CURRENT MedPad read path): 200 + object{invoice:array(1)} + kind=wrapped" \
  "py \"import json;d=json.load(open('$W/probe5.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'][0];exit(0 if e['ok'] and e['status']==200 and e['shape']=='object{invoice:array(1)}' and e['kind']=='wrapped' else 1)\""
chk "D7 Invoice/Invoice: wrapper 'invoice' + count 1 (documented contract, current path)" \
  "py \"import json;d=json.load(open('$W/probe5.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'][0];exit(0 if e['wrapper']=='invoice' and e['count']==1 else 1)\""
chk "D7 Invoice/Invoice: documented fields in the probe's 12-key diagnostic window (Code..SumLevy)" \
  "py \"import json;d=json.load(open('$W/probe5.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'][0];k=e.get('firstRecordKeys') or [];need=['Code','Type','SanadCode','CustomerName','CustomerErpCode','Date','Time','SumNaghd','SumNesiyeh','SumDiscount','SumCheck','SumLevy'];exit(0 if k[:12]==need else 1)\""
chk "D7 /Invoice on this build: honest 404 (errorKind=http) — the live route-level parity" \
  "py \"import json;d=json.load(open('$W/probe5.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice'][0];exit(0 if (not e['ok']) and e.get('errorKind')=='http' and e.get('status')==404 else 1)\""
chk "D7 GetCustPay documented {report:array(1)} also extracted from the dedicated mock" \
  "py \"import json;d=json.load(open('$W/probe5.json'));e=[x for x in d['endpoints'] if x['path']=='Report/GetCustPay'][0];exit(0 if e['ok'] and e['wrapper']=='report' and e['count']==1 else 1)\""

# ── D8: hung read path (timeout classification — FAST simulation) ────
echo "== D8: hung read path (timeout classification) =="
python3 - "$DISC_STATE" << 'TEOF'
import json, sys
p = sys.argv[1]
st = json.load(open(p))
st['mode'] = 'timeout'   # /Invoice/Invoice never responds now (live parity)
json.dump(st, open(p, 'w'), ensure_ascii=False)
TEOF
curl -s -b "$W/cj" -X POST "$BASE/api/admin/holoo/test" -o "$W/probe6.json"
chk "D8 hung Invoice/Invoice → errorKind=timeout (budget classification)" \
  "py \"import json;d=json.load(open('$W/probe6.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'][0];exit(0 if (not e['ok']) and e.get('errorKind')=='timeout' else 1)\""
chk "D8 timeoutMs reported = 1500 (the shrunken MEDPAD_HOLOO_INVOICE_PROBE_TIMEOUT_MS boot budget)" \
  "py \"import json;d=json.load(open('$W/probe6.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'][0];exit(0 if e.get('timeoutMs')==1500 else 1)\""
chk "D8 elapsedMs inside the budget window (1000..10000ms — a FAST simulation, NOT the live 30,000ms)" \
  "py \"import json;d=json.load(open('$W/probe6.json'));e=[x for x in d['endpoints'] if x['path']=='Invoice/Invoice'][0];m=e.get('elapsedMs') or 0;exit(0 if 1000<=m<=10000 else 1)\""
chk "D8 the request really reached the mock before the budget ended (log evidence — extractor-compatibility only, NOT service responsiveness)" \
  "grep -q 'GET /TncHoloo/api/Invoice/Invoice' '$DISC_LOG'"

# ── security sweep (no secrets anywhere in this suite's artifacts) ───
chk "SEC the plain Holoo password never appears in any probe response" \
  "! grep -q '$HOLOO_PASS' '$W/probe1.json' '$W/probe2.json' '$W/probe3.json' '$W/probe4.json' '$W/probe5.json' '$W/probe6.json'"

echo
echo "== RESULT: PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
[ "$FAIL" = '0' ]
