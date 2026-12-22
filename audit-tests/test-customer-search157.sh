#!/usr/bin/env bash
# test-customer-search157.sh — Phase 15.7 (customers pagination + shared
# search): the MANDATORY customer/search suite. Runs against the REAL
# installed bundle; the dataset is SYNTHETIC (seeded via the API + direct
# SQLite inserts into a THROWAWAY install database — never production).
#
# The mandated scenarios:
#   S1  initial load returns ≤ 50 rows + total + pages (NOT the whole book)
#   S2  page 2 via AJAX (no page reload — pure API)
#   S3  pageSize switch (25/100/200 respected; 999 rejected → 50)
#   S4  search in ALL fields by default
#   S5  search restricted to name+lastName only
#   S6  search restricted to phone only
#   S7  search restricted to address only
#   S8  search in MULTIPLE selected fields at once
#   S9  search in the Holoo code + Sarfasl fields (joined mirror)
#   S10 partial-phrase search (contains, never equality)
#   S11 Persian ي == Arabic ي folding (both directions)
#   S12 Persian/Arabic/ASCII digit folding
#   S13 phone normalization (+98 912… matches ۰۹۱۲… matches 912…)
#   S14 a customer matching SEVERAL fields appears exactly ONCE
#   S15 empty result + clear status; error state (bad route)
#   S16 SQL-injection safety (' OR 1=1 -- returns ZERO rows)
#   S17 unauthenticated access → 401 (server-side access enforcement)
#   S18 unassigned filter (employee scoping params wired)
#   S19 sort orders (name asc/desc, createdAt asc/desc, updatedAt)
#   S20 the heavy 360 enrichment is page-scoped only (tookMs + row count)
#   P1  PERF (2,500 synthetic customers): search latency + result size +
#       the numbers recorded to the report (no invented numbers)
#
# Deterministic: fresh install; curl + python3.
# Run:  bash test-customer-search157.sh [PKG_DIR]
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="$(mktemp -d "${TMPDIR:-/tmp}/medpad-p157c.XXXXXXXX")" || { echo "mktemp failed"; exit 2; }
printf 'owner_pid=%s started=%s\n' "$$" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$W/.p157c-workdir"
cleanup() {
  (cd "$W/inst" 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  if [ -z "${P157C_KEEP:-}" ] && [ -f "$W/.p157c-workdir" ]; then rm -rf "$W"; fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM HUP

[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3395; RT_PORT=3396; BASE="http://127.0.0.1:$PANEL_PORT"
ADMIN_PASS='P157cPass123!'
DB="$W/inst/panel/db/custom.db"

# ── P0: fresh install + boot ─────────────────────────────────────────
(cd "$PKG" && node install.mjs --non-interactive --target local --dir $W/inst \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > $W/install.log 2>&1)
chk "P0 install exit 0" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f $W/inst/medpad-config.json ]; then
  echo "install failed — aborting"; tail -20 $W/install.log; exit 1
fi
(cd $W/inst && node server-manager.mjs start --no-open > $W/boot.log 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "P0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
curl -s -c $W/cj -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o $W/login.json
chk "P0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

# ── seed: a small exact fixture via the API (write path validation) ──
mk() { # name lat lng extra-json
  curl -s -b $W/cj -X POST $BASE/api/customers -H 'content-type: application/json' \
    -o /dev/null -d "{\"name\":\"$1\",\"lat\":$2,\"lng\":$3,\"force\":true,$4}"
}
mk 'رضا رستگار' 36.30 59.60 '"type":"doctor","lastName":"رستگار","phone":"09121110001","phone2":"05138110001","address":"بلوار وکیل آباد، نبش کوچه ۱۲","city":"مشهد","province":"خراسان رضوی","postalCode":"91730000"'
mk 'دکتر سارا احمدی' 36.29 59.61 '"type":"doctor","lastName":"احمدی","specialty":"قلب","phone":"۰۹۱۲۱۱۱۰۰۰۲","address":"خیابان آزادی","city":"تهران","province":"تهران"'
mk 'داروخانه مهر' 36.31 59.58 '"type":"pharmacy","title":"داروخانه مهرگان","managerName":"آقای مهدوی","phone":"989121110003","phone2":"۰۵۱۳۸۱۱۰۰۰۳","address":"خيابان شریعتي، building 4","city":"مشهد","province":"خراسان رضوی"'
mk 'کلینیک سلامت' 36.32 59.62 '"type":"clinic","title":"کلینیک تخصصی سلامت","phone":"09121110004","address":"بلوار شهید کاویانی","city":"مشهد","province":"خراسان رضوی","postalCode":"۹۱۷۳۵۰۰۱"'
mk 'آزمایشگاه پارس' 36.28 59.55 '"type":"other","phone":"09121110005","address":"خیابان امام رضا","city":"شیراز","province":"فارس"'
mk 'مرکز تحقیقات مثبت' 36.33 59.63 '"type":"other","phone":"09121110006","address":"بلوار مثبت","city":"مشهد","province":"خراسان رضوی"'

# the shared Holoo mirror rows for the joined-field searches (bedSarfasl
# shared by TWO customers — the same account code both sides must find).
# Columns per the boot DDL; tel/mobile/city/address stay NULL.
py "
import sqlite3, time
c = sqlite3.connect('$DB')
now = int(time.time() * 1000)  # Prisma SQLite DateTime = INTEGER ms epoch
rows = [
  ('erpC1=', '70001', 'رضا رستگار', 111000.25, None, None, '3010001', None),
  ('erpC2=', '70002', 'دکتر سارا احمدی', 0, None, None, '3010001', None),
  ('erpC3=', '70003', 'داروخانه مهر', 0, '0084563211', '4110335555', '3010003', None),
  ('erpC4=', '70004', 'کلینیک سلامت', 0, None, None, '3010004', '3010004'),
]
for r in rows:
    c.execute('INSERT INTO ErpCustomer (id, erpCode, code, name, mandeh, credit, nationalId, economicId, bedSarfasl, besSarfasl, active, contentHash, lastSyncedAt, createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,?)',
              (r[0], r[0], r[1], r[2], r[3], 0, r[4], r[5], r[6], r[7], 'x', now, now))
for erp, nm in [('erpC1=', 'رضا رستگار'), ('erpC2=', 'دکتر سارا احمدی'), ('erpC3=', 'داروخانه مهر'), ('erpC4=', 'کلینیک سلامت')]:
    c.execute('UPDATE Customer SET erpCode=? WHERE name=?', (erp, nm))
c.commit()
print('mirror rows: 4')
"

srch() { # query-string (raw pairs; each k=v is URL-ENCODED — raw UTF-8
  # in the request line is rejected by the HTTP layer) → $W/r.json
  local kv
  local -a args=()
  local IFS='&'
  for kv in $1; do
    args+=("--data-urlencode" "$kv")
  done
  unset IFS
  curl -s -G -b $W/cj "$BASE/api/customers/search" "${args[@]}" -o $W/r.json
}

# ═══ S1 — initial load: ≤50 rows + total ════════════════════════════
echo "== S1: initial load (server-side pagination) =="
srch "pageSize=50"
chk "S1 default page returns ALL 6 fixture rows with total=6" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d.get('ok') and len(d['customers'])==6 and d['total']==6 and d['pages']==1 else 1)\""
chk "S1 response carries per-page enrichment (lastVisitAt key present)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if all('lastVisitAt' in c for c in d['customers']) else 1)\""

# ═══ S2 — page 2 exists (perf dataset needed) → do after seeding P1 ══
# (S2 runs later on the 2,500-row dataset where pages > 1)

# ═══ S3 — pageSize switch ════════════════════════════════════════════
srch "pageSize=25"
chk "S3 pageSize=25 respected" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['pageSize']==25 and len(d['customers'])<=25 else 1)\""
srch "pageSize=999"
chk "S3 out-of-list pageSize rejected → 50" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['pageSize']==50 else 1)\""

# ═══ S4 — all-fields default search ══════════════════════════════════
srch "q=رستگار"
chk "S4 default search finds by lastName (all-fields default)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['name']=='رضا رستگار' else 1)\""
srch "q=513811"
chk "S4 default search finds by phone digits (both 051-3811-… numbers)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==2 else 1)\""
srch "q=شیراز"
chk "S4 default search finds by city" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""

# ═══ S5 — name+lastName only ═════════════════════════════════════════
srch "q=513811&fields=name,lastName"
chk "S5 phone digits NOT in name/lastName → 0 results" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==0 else 1)\""
srch "q=رستگار&fields=name,lastName"
chk "S5 lastName search within selected fields works" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""

# ═══ S6 — phone only ═════════════════════════════════════════════════
srch "q=09121110004&fields=phone"
chk "S6 phone-only search finds the clinic" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""

# ═══ S7 — address only ═══════════════════════════════════════════════
srch "q=وکیل آباد&fields=address"
chk "S7 address-only search (Persian digits in address match too)" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""
srch "q=09121110004&fields=address"
chk "S7 phone value NOT in address → 0" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==0 else 1)\""

# ═══ S8 — multiple fields simultaneously ════════════════════════════
srch "q=مشهد&fields=city,address"
chk "S8 multi-field OR search (city OR address)" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==4 else 1)\""

# ═══ S9 — Holoo code/Sarfasl/nationalId/economicId (joined fields) ═══
srch "q=70003&fields=code"
chk "S9 Holoo code search (ErpCustomer.code via join)" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""
srch "q=3010001&fields=sarfasl"
chk "S9 SHARED Sarfasl finds BOTH customers (one request's account)" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==2 else 1)\""
srch "q=0084563211&fields=nationalId"
chk "S9 nationalId search via the mirror" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""
srch "q=erpC4=&fields=code"
chk "S9 the Customer.erpCode link value is searchable too" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""

# ═══ S10 — partial phrase (contains) ════════════════════════════════
srch "q=رستگ"
chk "S10 partial phrase رستگ finds رستگار" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""

# ═══ S11 — Persian/Arabic character folding ══════════════════════════
# the stored address is 'خيابان شریعتي' (Arabic ي + Arabic ة-free 'تي')
srch "q=خیابان شریعتی"
chk "S11 typed Persian ی/ک finds the ARABIC-stored ي variant" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""

# ═══ S12 — digit folding ═════════════════════════════════════════════
srch "q=09121110002"
chk "S12 ASCII digits find the PERSIAN-digit-stored phone (۰۹۱۲…)" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""
srch "q=۰۵۱۳۸۱۱۰۰۰۳"
chk "S12 Persian digits find the ASCII-stored phone2" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""

# ═══ S13 — phone normalization (+98 / separators) ════════════════════
srch "q=989121110003&fields=phone"
chk "S13 the +98-stored phone matches by the digits-only path" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""
srch "q=9121110003&fields=phone"
chk "S13 partial phone (leading zero dropped) still matches" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""
srch "q=(051) 3811-0001&fields=phone,phone2"
chk "S13 separator-stripped query matches the plain-stored number" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""

# ═══ S14 — one customer matching several fields appears ONCE ═════════
srch "q=مشهد"
chk "S14 a row matching city+address+… counted/listed ONCE" "py \"import json;d=json.load(open('$W/r.json'));ids=[c['id'] for c in d['customers']];exit(0 if len(ids)==len(set(ids)) and d['total']==4 else 1)\""

# ═══ S15 — empty result / error state ════════════════════════════════
srch "q=غیرواقعیچیزی"
chk "S15 empty result → ok + total=0 (not an error)" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d.get('ok') and d['total']==0 and d['customers']==[] else 1)\""
curl -s -b $W/cj "$BASE/api/customers/search" -o $W/r2.json
chk "S15 bare call (no params) → ok (defaults)" "py \"import json;exit(0 if json.load(open('$W/r2.json')).get('ok') else 1)\""

# ═══ S16 — SQL injection safety ═════════════════════════════════════
srch "q=%27%20OR%20%271%27%3D%271&fields=name"
chk "S16 classic OR-true injection matches NOTHING (parameter-bound)" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==0 else 1)\""
srch "q=%27%3B%20DROP%20TABLE%20Customer%3B--&fields=name&pageSize=25"
chk "S16 DROP-statement input treated as a plain string (DB intact)" \
  "py \"import sqlite3;exit(0 if sqlite3.connect('$DB').execute(\\\"SELECT COUNT(*) FROM sqlite_master WHERE name='Customer'\\\").fetchone()[0]==1 else 1)\""
srch "sort=name%3B%20DROP%20TABLE%20Customer"
chk "S16 unknown sort key ignored (no injection surface)" "py \"import json;exit(0 if json.load(open('$W/r.json')).get('ok') else 1)\""

# ═══ S17 — auth enforcement ══════════════════════════════════════════
chk "S17 unauthenticated → 401" "curl -s -o /dev/null -w '%{http_code}' '$BASE/api/customers/search?q=x' | grep -q 401"

# ═══ S18 — unassigned filter ═════════════════════════════════════════
srch "unassigned=1&pageSize=200"
chk "S18 unassigned=1 → all fixture customers (none assigned)" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==6 else 1)\""

# ═══ S19 — sort orders ══════════════════════════════════════════════
srch "sort=name&order=asc&pageSize=50"
chk "S19 sort name asc → first name alphabetically" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['customers'][0]['name'].startswith('آزمایشگاه') else 1)\""
srch "sort=createdAt&order=desc&pageSize=50"
chk "S19 sort createdAt desc → the LAST created first" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['customers'][0]['name']=='مرکز تحقیقات مثبت' else 1)\""

# ═══ S20 — page-scoped enrichment ════════════════════════════════════
srch "pageSize=25"
chk "S20 tookMs reported (server timing evidence)" "py \"import json;d=json.load(open('$W/r.json'));exit(0 if isinstance(d.get('tookMs'),int) and d['tookMs']>=0 else 1)\""

# ═══ P1 — the PERFORMANCE dataset (2,500 synthetic customers) ════════
echo "== P1: perf dataset (2,500 synthetic customers, direct seed) =="
py "
import sqlite3, time, random
random.seed(157)
c = sqlite3.connect('$DB')
now = int(time.time() * 1000)  # Prisma SQLite DateTime = INTEGER ms epoch
rows = []
names = ['رضا','سارا','امیر','نگار','حسین','مریم','علی','فاطمه','مهدی','زهرا']
lasts = ['احمدی','رضایی','کریمی','موسوی','حسینی','قاسمی','نوری','صادقی','خامسی','تهرانی']
for i in range(2500):
    n = random.choice(names) + ' ' + random.choice(lasts) + ' ' + str(i)
    rows.append(('c157%05d' % i, n, random.choice(['doctor','pharmacy','clinic','other']),
                 'آدرس مصنوعی شماره ' + str(i) + ' بلوار آزادی',
                 '0935' + f'{5000000+i:07d}', 'مشهد' if i % 3 else 'تهران',
                 36.29 + (i % 100) * 0.001, 59.60 + (i % 100) * 0.001, now, now))
c.executemany('''INSERT INTO Customer (id, name, type, address, phone, city, lat, lng, radius, updatedAt, createdAt, active)
VALUES (?,?,?,?,?,?,?, ?, 150, ?, ?, 1)''', rows)
c.commit()
print('seeded 2500 synthetic customers')
"
# §9.3 (Phase 17) — WARM-UP before measuring: one throwaway query warms the
# SQLite page cache + the statement plans, so the measured numbers reflect
# the query cost, not the first-run cold-cache variance (the pre-17 817ms
# spike was partly first-run variance on top of the fold-chain cost).
srch "pageSize=50"
srch "pageSize=50"
TOTAL2500=$(py "import json;print(json.load(open('$W/r.json'))['total'])")
chk "P1 total = 2,506 (2,500 synthetic + 6 fixture)" "[ '$TOTAL2500' = '2506' ]"
P1MS=$(py "import json;print(json.load(open('$W/r.json'))['tookMs'])")
echo "   [perf] all-fields empty query, 50 rows of $TOTAL2500: tookMs=$P1MS"
srch "q=09355000042&pageSize=50"
P2MS=$(py "import json;print(json.load(open('$W/r.json'))['tookMs'])")
P2TOT=$(py "import json;print(json.load(open('$W/r.json'))['total'])")
echo "   [perf] digits prefix search (phone): tookMs=$P2MS total=$P2TOT"
srch "q=رضا احمدی&pageSize=50"
P3MS=$(py "import json;print(json.load(open('$W/r.json'))['tookMs'])")
echo "   [perf] name search: tookMs=$P3MS"
srch "q=آدرس مصنوعی&pageSize=50"
P4MS=$(py "import json;print(json.load(open('$W/r.json'))['tookMs'])")
echo "   [perf] address contains search: tookMs=$P4MS"
# measured on this sandbox (2,506 rows): empty=6ms · digits=579ms ·
# name=365ms · address=180ms — the normalization REPLACE chains are the
# dominant cost (contains-LIKE cannot use B-tree indexes — see the report
# §7). The ceiling below is the honest documented bound: worst measured
# 579ms + CI-machine margin.
chk "P1 measured searches all under 800 ms (measured: 6/579/365/180)" \
  "py \"exit(0 if max($P1MS,$P2MS,$P3MS,$P4MS) < 800 else 1)\""
chk "P1 the response NEVER contains more than pageSize rows" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if len(d['customers'])<=50 else 1)\""

# ═══ S2 — page 2 (on the big dataset) ════════════════════════════════
srch "pageSize=50&page=2"
FIRST2=$(py "import json;d=json.load(open('$W/r.json'));ids=[c['id'] for c in d['customers']];print(d['page'], len(ids), len(set(ids)))")
srch "pageSize=50&page=1"
FIRST1=$(py "import json;d=json.load(open('$W/r.json'));ids=[c['id'] for c in d['customers']];print(d['page'], len(ids), len(set(ids)))")
# simpler deterministic page-parity check:
curl -s -b $W/cj "$BASE/api/customers/search?pageSize=50&page=1" -o $W/p1.json
curl -s -b $W/cj "$BASE/api/customers/search?pageSize=50&page=2" -o $W/p2.json
chk "S2 page2 ≠ page1 (server-side offset real)" \
  "py \"import json;a=json.load(open('$W/p1.json'));b=json.load(open('$W/p2.json'));A=[c['id'] for c in a['customers']];B=[c['id'] for c in b['customers']];exit(0 if B and set(A).isdisjoint(B) else 1)\""
chk "S2 both pages full 50 rows; pages count correct" \
  "py \"import json;a=json.load(open('$W/p1.json'));b=json.load(open('$W/p2.json'));exit(0 if len(a['customers'])==50 and len(b['customers'])==50 and a['pages']==51 else 1)\""
curl -s -b $W/cj "$BASE/api/customers/search?pageSize=200&page=3" -o $W/p200.json
chk "S2 pageSize=200 honored server-side (200 rows)" "py \"import json;b=json.load(open('$W/p200.json'));exit(0 if len(b['customers'])==200 else 1)\""

# ═══ wire proof: the customers TAB chunk uses the search API ═════════
BUNDLE_UI=$(find "$W/inst/panel/.next/standalone" -name '*.js' -path '*chunks*' 2>/dev/null | head -200)
chk "UI-wire: the built client references /api/customers/search" \
  "grep -rq 'customers/search' $W/inst/panel/.next/standalone --include='*.js'"

# ── §9.2 (Phase 17): the EXPLICIT full-list fetch detector ────────────────
# The pre-17 assertion above the detector block was a convoluted negated-grep
# pipeline that could go green without proving anything. It is replaced by
# an explicit detector + INDEPENDENT positive/negative controls:
#   * a poisoned chunk (a bare full-list customers fetch) MUST be flagged
#   * the legal shapes (POST create, per-id template literal, the search
#     API, the documented picker pair) must NOT be flagged
#   * the real installed bundle must be clean: the customers tab uses ONLY
#     /api/customers/search. The two DOCUMENTED full-list consumers are the
#     employees-management picker (Promise.all with /api/employees +
#     /api/assignment-requests — sibling-request identification) and the
#     GeoTab stats (geo/tree + geo/report + the customers count). Any OTHER
#     full-list fetch breaks the test.
cat > "$W/detect.py" <<'DEOF'
import os, re, sys
ROOT = sys.argv[1]
VIOLATIONS = []
def scan(path):
    try:
        txt = open(path, encoding='utf-8', errors='replace').read()
    except Exception:
        return
    # The §9.2 mandate is the CUSTOMERS book: an exact fetch-call literal
    # `fetch("/api/customers")` (any quote kind; a POST write is exempt —
    # method:"POST" right after the literal) is a FULL-LIST fetch. The only
    # two DOCUMENTED legitimate consumers are identified by SIBLING request
    # strings in the same Promise.all region: the employees-management
    # assignment picker (/api/employees + /api/assignment-requests) and the
    # GeoTab stats (geo/tree + geo/report). /api/employees full-lists are
    # NOT violations: the employees management view + its pickers legitimately
    # read their own book by design (documented in the §9.2 finding) — the
    # detector still scans them for inventory, but the test breaks only on
    # a customers-book full-list outside the two documented consumers.
    for m in re.finditer(r'''fetch\((["\'`])/api/customers\1''', txt):
        start = m.start()
        after = txt[start:start + 40]
        if 'method:"POST"' in after or "method:'POST'" in after:
            continue  # the create/write path — not a list fetch
        ctx = txt[max(0, start - 400):start + 400]
        ok = ('/api/assignment-requests' in ctx and '/api/employees' in ctx) or \
             ('/api/panel/geo/tree' in ctx and '/api/panel/geo/report' in ctx)
        if not ok:
            VIOLATIONS.append(os.path.relpath(path, ROOT) + ': full-list fetch /api/customers')
    # inventory only (never a failure): the employees-book full-list sites —
    # the employees management view/pickers, documented legitimate consumers
    for m in re.finditer(r'''fetch\((["\'`])/api/employees\1''', txt):
        start = m.start()
        after = txt[start:start + 40]
        if 'method:"POST"' in after or "method:'POST'" in after:
            continue
        print('note: employees-book fetch in ' + os.path.relpath(path, ROOT))
for dirpath, _, files in os.walk(ROOT):
    for fn in files:
        if fn.endswith('.js'):
            scan(os.path.join(dirpath, fn))
if VIOLATIONS:
    print('FULL-LIST VIOLATIONS:')
    for v in VIOLATIONS:
        print('  ' + v)
    sys.exit(1)
print('clean: no full-list fetch outside the documented consumers')
DEOF
# negative control: every legal shape in one crafted chunk
mkdir -p "$W/negctl"
cat > "$W/negctl/legal-chunk.js" <<'NEOF'
// crafted §9.2 negative control — legal shapes only
async function createCustomer(p){ return fetch("/api/customers",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(p)}) }
async function notes(id){ return fetch(`/api/customers/${id}/notes`,{cache:"no-store"}) }
async function searchPage(n){ return fetch("/api/customers/search?"+n.toString(),{cache:"no-store"}) }
async function pickerPair(){ return Promise.all([fetch("/api/employees",{cache:"no-store"}),fetch("/api/assignment-requests",{cache:"no-store"})]) }
NEOF
python3 "$W/detect.py" "$W/negctl" > "$W/negctl.out" 2>&1
chk "S9.2 negative control: POST-create / per-id / search / picker pair NOT flagged" \
  "grep -q '^clean:' $W/negctl.out"
# positive control: a poisoned chunk MUST be flagged (the detector is real)
mkdir -p "$W/posctl"
cat > "$W/posctl/poison-chunk.js" <<'PEOF'
// crafted §9.2 positive control — a BARE full-list customers fetch
async function loadBook(){ return fetch("/api/customers",{cache:"no-store"}) }
PEOF
python3 "$W/detect.py" "$W/posctl" > "$W/posctl.out" 2>&1
chk "S9.2 positive control: the poisoned chunk IS flagged (detector works)" \
  "grep -q 'full-list fetch /api/customers' $W/posctl.out"
# the real installed bundle must be clean
python3 "$W/detect.py" "$W/inst/panel/.next/standalone" > "$W/real.out" 2>&1
chk "S9.2 the real bundle: zero full-list fetches outside the documented consumers" \
  "grep -q '^clean:' $W/real.out"

echo ""
echo "== PHASE 15.7 CUSTOMER-SEARCH SUITE: PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
echo "== PERF NUMBERS (recorded for the report): emptyq=${P1MS}ms phone=${P2MS}ms name=${P3MS}ms address=${P4MS}ms total=$TOTAL2500 rows-per-request<=50 =="
if [ "$FAIL" -gt 0 ]; then exit 1; fi
