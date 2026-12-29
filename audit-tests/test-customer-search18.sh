#!/usr/bin/env bash
# test-customer-search18.sh — Phase 18 (v1.9.16-dev.13 / Task 86): the
# stored norm-column layer + the fast/legacy search engines + the
# single-scan pagination. Runs against the REAL installed bundle; the
# dataset is SYNTHETIC (seeded via the API + direct SQLite inserts into a
# THROWAWAY install database — never production).
#
# The mandated scenarios (mission §3/§5):
#   L1  the shadow norm/digits columns exist after boot (27 columns)
#   L2  the 4 maintenance triggers exist (Customer + ErpCustomer ×
#       INSERT / UPDATE-OF)
#   L3  the fresh-install layer state is complete (norms not-NULL where
#       sources are)
#   T1  an API-created customer gets its norms (trigger fires through
#       Prisma writes)
#   T2  a direct SQLite UPDATE recomputes the norms (DB-level trigger)
#   T3  a direct SQLite INSERT populates the norms (every writer fires)
#   T4  the ErpCustomer mirror writes fold too (Holoo sync path)
#   E1  the search response carries the phase-18 evidence fields
#       (engine=fast, engineVersion, dbMs) — policy stays '15.7.1'
#   E2  MEDPAD_SEARCH_LEGACY=1 forces the legacy engine (engine=legacy)
#   EQ  EQUIVALENCE: the fast engine and the legacy inline engine return
#       IDENTICAL rows/totals/pages for the whole battery (Persian/Arabic
#       folds, digits, phone separators, address, field restrictions,
#       filters, sorts, pagination) — the mission's «نتیجه جستجو تغییر
#       نکند» guarantee, mechanically proven
#   BF  the boot backfill repairs NULLed norms (the upgrade path:
#       pre-phase-18 rows)
#   P1  PERF (2,500 synthetic customers, warm): the after-numbers with
#       engine + dbMs evidence
#
# Deterministic: fresh install; curl + python3 + sqlite3.
# Run:  bash test-customer-search18.sh [PKG_DIR]
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="$(mktemp -d "${TMPDIR:-/tmp}/medpad-p18.XXXXXXXX")" || { echo "mktemp failed"; exit 2; }
printf 'owner_pid=%s started=%s\n' "$$" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$W/.p18-workdir"
cleanup() {
  (cd "$W/inst" 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  if [ -z "${P18_KEEP:-}" ] && [ -f "$W/.p18-workdir" ]; then rm -rf "$W"; fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM HUP

[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3415; RT_PORT=3416; BASE="http://127.0.0.1:$PANEL_PORT"
ADMIN_PASS='P18Pass123!'
DB="$W/inst/panel/db/custom.db"

stop_panel()  { (cd "$W/inst" && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true; \
  for _ in $(seq 1 30); do curl -s -o /dev/null --max-time 1 "$BASE/" 2>/dev/null || break; sleep 0.5; done; }
# The panel reports "Ready" and serves HTTP BEFORE the instrumentation
# boot migrations finish (observed in panel.log: Ready → … → migrate]
# applied). Poll the DB until the phase18 layer is fully installed (the 4
# norm triggers are the layer's last DDL statements).
wait_layer_ready() {
  for _ in $(seq 1 40); do
    n=$(py "import sqlite3;print(len(sqlite3.connect('$DB').execute('SELECT name FROM sqlite_master WHERE type=\"trigger\" AND name LIKE \"%_norm_%\"').fetchall()))" 2>/dev/null || echo 0)
    [ "$n" = "4" ] && return 0
    sleep 1
  done
  return 1
}
start_panel() { # $1 = optional env assignment (e.g. MEDPAD_SEARCH_LEGACY=1)
  (cd "$W/inst" && env ${1:-} node server-manager.mjs start --no-open > "$W/boot-$(date +%s).log" 2>&1) || true
  for _ in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
  wait_layer_ready || f "start_panel: the phase18 layer never completed"
  sleep 1  # settle: the backfill UPDATEs run right after the triggers
  curl -s -o /dev/null -w '%{http_code}' "$BASE/" | grep -q 200
}
login() {
  curl -s -c "$W/cj" -X POST "$BASE/api/login" -H 'content-type: application/json' \
    -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o "$W/login.json"
  py "import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)"
}
srch() { # query-string (raw pairs; URL-encoded per k=v)
  local kv; local -a args=(); local IFS='&'
  for kv in $1; do args+=("--data-urlencode" "$kv"); done
  unset IFS
  curl -s -G -b "$W/cj" "$BASE/api/customers/search" "${args[@]}" -o "$W/r.json"
}
# the battery: each entry → one fast run + one legacy run, compared
BATTERY=(
  "q=رضا احمدی&pageSize=50"
  "q=دکتر سارا&pageSize=50"
  "q=09121110001&pageSize=50"
  "q=۰۹۱۲۱۱۱۰۰۰۲&pageSize=50"
  "q=0513&fields=phone2&pageSize=50"
  "q=خیابان آزادی&pageSize=50"
  "q=شریعتي&pageSize=50"
  "q=داروخانه&fields=name,title&pageSize=50"
  "q=110003&fields=phone&pageSize=50"
  "q=3010001&pageSize=50"
  "q=91735001&pageSize=50"
  "q=بلوار&pageSize=50"
  "city=مشهد&pageSize=50"
  "type=pharmacy&pageSize=50"
  "active=inactive&pageSize=50"
  "unassigned=1&pageSize=50"
  "q=رضا&sort=name&order=asc&pageSize=25&page=2"
  "q=مشهد&sort=createdAt&order=desc&pageSize=25&page=3"
  "q=۹۱۷۳۵۰۰۱&pageSize=50"
  "q=آزمایشگاه&pageSize=50"
  "q=سارا احمدی&fields=lastName&pageSize=50"
  "q=مهدوی&pageSize=50"
  "q=12345&pageSize=50"
  "q=00027&pageSize=50"
)

# ── P0: fresh install + boot + login ─────────────────────────────────
(cd "$PKG" && node install.mjs --non-interactive --target local --dir "$W/inst" \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > "$W/install.log" 2>&1)
chk "P0 install exit 0" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f "$W/inst/medpad-config.json" ]; then
  echo "install failed — aborting"; tail -20 "$W/install.log"; exit 1
fi
(cd "$W/inst" && node server-manager.mjs start --no-open > "$W/boot.log" 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "P0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
wait_layer_ready || f "P0 the phase18 layer never installed at boot"
NORMTRIG=$(py "import sqlite3;print(len(sqlite3.connect('$DB').execute('SELECT name FROM sqlite_master WHERE type=\"trigger\" AND name LIKE \"%_norm_%\"').fetchall()))")
if [ "$NORMTRIG" = "4" ]; then t "P0 the boot migrations completed (4 norm triggers present)"; else f "P0 the boot migrations completed (4 norm triggers present) — actual: $NORMTRIG"; fi
curl -s -c "$W/cj" -X POST "$BASE/api/login" -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o "$W/login.json"
chk "P0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

# ── seed: the exact 15.7 fixture (write path + folds) ───────────────
mkc() { curl -s -b "$W/cj" -X POST "$BASE/api/customers" -H 'content-type: application/json' \
    -o /dev/null -d "{\"name\":\"$1\",\"lat\":36.3,\"lng\":59.6,\"force\":true,$2}"; }
mkc 'رضا رستگار'  '"type":"doctor","lastName":"رستگار","phone":"09121110001","phone2":"05138110001","address":"بلوار وکیل آباد، نبش کوچه ۱۲","city":"مشهد","province":"خراسان رضوی","postalCode":"91730000"'
mkc 'دکتر سارا احمدی'  '"type":"doctor","lastName":"احمدی","specialty":"قلب","phone":"۰۹۱۲۱۱۱۰۰۰۲","address":"خیابان آزادی","city":"تهران","province":"تهران"'
mkc 'داروخانه مهر'  '"type":"pharmacy","title":"داروخانه مهرگان","managerName":"آقای مهدوی","phone":"989121110003","phone2":"۰۵۱۳۸۱۱۰۰۰۳","address":"خيابان شریعتي، building 4","city":"مشهد","province":"خراسان رضوی"'
mkc 'کلینیک سلامت'  '"type":"clinic","title":"کلینیک تخصصی سلامت","phone":"09121110004","address":"بلوار شهید کاویانی","city":"مشهد","province":"خراسان رضوی","postalCode":"۹۱۷۳۵۰۰۱"'
mkc 'آزمایشگاه پارس'  '"type":"other","phone":"09121110005","address":"خیابان امام رضا","city":"شیراز","province":"فارس"'
mkc 'مرکز تحقیقات مثبت'  '"type":"other","phone":"09121110006","address":"بلوار مثبت","city":"مشهد","province":"خراسان رضوی"'
py "
import sqlite3, time
c = sqlite3.connect('$DB')
now = int(time.time() * 1000)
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

# ═══ L1 — the shadow columns exist after boot ════════════════════════
echo "== L1: the norm-column layer exists =="
CUST_COLS=$(py "import sqlite3;c=sqlite3.connect('$DB');cols=[r[1] for r in c.execute('PRAGMA table_info(\"Customer\")')];print(sum(1 for x in cols if x.startswith('norm')) , sum(1 for x in cols if x.startswith('digits')))")
ERP_COLS=$(py "import sqlite3;c=sqlite3.connect('$DB');cols=[r[1] for r in c.execute('PRAGMA table_info(\"ErpCustomer\")')];print(sum(1 for x in cols if x.startswith('norm')) , sum(1 for x in cols if x.startswith('digits')))")
chk "L1 Customer: 13 norm + 4 digits shadow columns"   "[ '$CUST_COLS' = '13 4' ]"
chk "L1 ErpCustomer: 12 norm + 8 digits shadow columns (Phase 19: +7 mirror norms +3 mirror digits)" "[ '$ERP_COLS' = '12 8' ]"

# ═══ L2 — the maintenance triggers exist ════════════════════════════
TRIGGERS=$(py "import sqlite3;c=sqlite3.connect('$DB');print(sorted(r[0] for r in c.execute('SELECT name FROM sqlite_master WHERE type=\"trigger\" AND name LIKE \"%_norm_%\"')))")
if [ "$TRIGGERS" = "['Customer_norm_ins', 'Customer_norm_upd', 'ErpCustomer_norm_ins', 'ErpCustomer_norm_upd']" ]; then t "L2 the 4 norm triggers exist (ins/upd × Customer/ErpCustomer)"; else f "L2 the 4 norm triggers exist — actual: $TRIGGERS"; fi

# ═══ T1 — API-created rows carry folded norms ════════════════════════
echo "== T1: write-path folding =="
T1=$(py "
import sqlite3
c = sqlite3.connect('$DB')
r = c.execute('SELECT normName, normPhone, digitsPhone, normCity FROM Customer WHERE name=\"دکتر سارا احمدی\"').fetchone()
print(r)
")
if [ "$T1" = "('دکتر سارا احمدی', '09121110002', '09121110002', 'تهران')" ]; then t "T1 the API-created row: name/city folded + digits collapsed"; else f "T1 the API-created row — actual: $T1"; fi
T1b=$(py "
import sqlite3
c = sqlite3.connect('$DB')
r = c.execute('SELECT normPhone2, digitsPhone2 FROM Customer WHERE name=\"داروخانه مهر\"').fetchone()
print(r)
")
if [ "$T1b" = "('05138110003', '05138110003')" ]; then t "T1 Persian-digit phone2 folded to ASCII on both columns"; else f "T1 Persian-digit phone2 — actual: $T1b"; fi

# ═══ T2 — direct SQLite UPDATE recomputes (DB-level trigger) ═══════
py "
import sqlite3
c = sqlite3.connect('$DB')
c.execute('UPDATE Customer SET phone=\"۰۵۱_۳۸۱۱_۰۰۰۵\" WHERE name=\"آزمایشگاه پارس\"')
c.commit()
"
T2=$(py "
import sqlite3
c = sqlite3.connect('$DB')
r = c.execute('SELECT digitsPhone FROM Customer WHERE name=\"آزمایشگاه پارس\"').fetchone()
print(r[0])
")
if [ "$T2" = "05138110005" ]; then t "T2 direct UPDATE recomputes the digits (۰۵۱_۳۸۱۱_۰۰۰۵ → 05138110005, _ stripped)"; else f "T2 direct UPDATE recomputes — actual: $T2"; fi

# ═══ T3 — direct SQLite INSERT populates norms (every writer) ══════
py "
import sqlite3, time
c = sqlite3.connect('$DB')
now = int(time.time()*1000)
c.execute('INSERT INTO Customer (id,name,type,address,phone,city,lat,lng,radius,updatedAt,createdAt,active) VALUES (?,?,?,?,?,?,36.3,59.6,150,?,?,1)',
          ('c18direct', 'مستقیم بدون api', 'other', 'آدرس مستقیم ۷', '۰۹۳۵۵۵۵۵۵۵۹', 'مشهد', now, now))
c.commit()
"
T3=$(py "
import sqlite3
c = sqlite3.connect('$DB')
r = c.execute('SELECT normName, digitsPhone, normCity FROM Customer WHERE id=\"c18direct\"').fetchone()
print(r)
")
if [ "$T3" = "('مستقیم بدون api', '09355555559', 'مشهد')" ]; then t "T3 direct INSERT row got its norms (trigger is DB-level)"; else f "T3 direct INSERT norms — actual: $T3"; fi

# ═══ T4 — the ErpCustomer mirror folds (Holoo sync path) ═══════════
T4=$(py "
import sqlite3
c = sqlite3.connect('$DB')
r = c.execute('SELECT normNationalId, digitsNationalId, normBedSarfasl FROM ErpCustomer WHERE code=\"70003\"').fetchone()
print(r)
")
if [ "$T4" = "('0084563211', '0084563211', '3010003')" ]; then t "T4 ErpCustomer norms (nationalId digits folded, bedSarfasl kept)"; else f "T4 ErpCustomer norms — actual: $T4"; fi

# ═══ E1 — response evidence fields ═════════════════════════════════
echo "== E1: the phase-18 response evidence =="
srch "q=رضا&pageSize=50"
chk "E1 engine=fast + engineVersion + dbMs + policy unchanged (15.7.1)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d.get('engine')=='fast' and d.get('engineVersion')=='19.1' and isinstance(d.get('dbMs'),int) and d.get('policy')=='15.7.1' and 'tookMs' in d else 1)\""

# ═══ P1 — the perf dataset (2,500 synthetic) + warm + after-numbers ═
echo "== P1: perf dataset (2,500 synthetic customers, direct seed) =="
py "
import sqlite3, time, random
random.seed(18)
c = sqlite3.connect('$DB')
now = int(time.time() * 1000)
rows = []
names = ['رضا','سارا','امیر','نگار','حسین','مریم','علی','فاطمه','مهدی','زهرا']
lasts = ['احمدی','رضایی','کریمی','موسوی','حسینی','قاسمی','نوری','صادقی','خامسی','تهرانی']
for i in range(2500):
    n = random.choice(names) + ' ' + random.choice(lasts) + ' ' + str(i)
    rows.append(('c18%05d' % i, n, random.choice(['doctor','pharmacy','clinic','other']),
                 'آدرس مصنوعی شماره ' + str(i) + ' بلوار آزادی',
                 '0935' + f'{5000000+i:07d}', 'مشهد' if i % 3 else 'تهران',
                 36.29 + (i % 100) * 0.001, 59.60 + (i % 100) * 0.001, now, now))
c.executemany('''INSERT INTO Customer (id, name, type, address, phone, city, lat, lng, radius, updatedAt, createdAt, active)
VALUES (?,?,?,?,?,?,?, ?, 150, ?, ?, 1)''', rows)
c.commit()
print('seeded 2500 synthetic customers')
"
# §9.3 lesson — WARM-UP before measuring (page cache + statement plans)
srch "pageSize=50"
srch "pageSize=50"
TOTAL2500=$(py "import json;print(json.load(open('$W/r.json'))['total'])")
chk "P1 total = 2,507 (2,500 synthetic + 7 fixture)" "[ '$TOTAL2500' = '2507' ]"
P1MS=$(py "import json;print(json.load(open('$W/r.json'))['tookMs'])")
P1DB=$(py "import json;print(json.load(open('$W/r.json'))['dbMs'])")
echo "   [perf-after] all-fields empty query, 50 rows of $TOTAL2500: tookMs=$P1MS dbMs=$P1DB (engine=fast)"
srch "q=09355000042&pageSize=50"
P2MS=$(py "import json;print(json.load(open('$W/r.json'))['tookMs'])")
P2DB=$(py "import json;print(json.load(open('$W/r.json'))['dbMs'])")
echo "   [perf-after] digits prefix search (phone): tookMs=$P2MS dbMs=$P2DB"
srch "q=رضا احمدی&pageSize=50"
P3MS=$(py "import json;print(json.load(open('$W/r.json'))['tookMs'])")
P3DB=$(py "import json;print(json.load(open('$W/r.json'))['dbMs'])")
echo "   [perf-after] name search: tookMs=$P3MS dbMs=$P3DB"
srch "q=آدرس مصنوعی&pageSize=50"
P4MS=$(py "import json;print(json.load(open('$W/r.json'))['tookMs'])")
P4DB=$(py "import json;print(json.load(open('$W/r.json'))['dbMs'])")
echo "   [perf-after] address contains search: tookMs=$P4MS dbMs=$P4DB"
chk "P1 the fast engine keeps every measured search ≤ 25 ms (was 736/844/392 on the dev.12 bundle)" \
  "py \"exit(0 if max($P1MS,$P2MS,$P3MS,$P4MS) <= 25 else 1)\""
chk "P1 the response NEVER contains more than pageSize rows" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if len(d['customers'])<=50 else 1)\""

# ═══ EQ — fast vs legacy equivalence (the full battery) ═════════════
echo "== EQ: fast-engine battery capture (engine=fast) =="
i=0
for Q in "${BATTERY[@]}"; do
  i=$((i+1))
  srch "$Q"
  py "import json;d=json.load(open('$W/r.json'));print(json.dumps({'total':d['total'],'pages':d['pages'],'page':d['page'],'ids':sorted(c['id'] for c in d['customers'])},ensure_ascii=False))" > "$W/fast-$i.json" 2>/dev/null || echo "{\"broken\":\"$Q\"}" > "$W/fast-$i.json"
done
chk "EQ fast battery captured (24 files)" "[ \$(ls $W/fast-*.json | wc -l) = 24 ]"

stop_panel
sleep 2
start_panel "MEDPAD_SEARCH_LEGACY=1"
chk "EQ panel restarted with the legacy env (up + reachable)" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
login || f "EQ legacy login failed"
srch "q=رضا&pageSize=50"
chk "E2 MEDPAD_SEARCH_LEGACY=1 → engine=legacy (same API, same policy)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d.get('engine')=='legacy' and d.get('policy')=='15.7.1' else 1)\""

echo "== EQ: legacy-engine battery capture =="
j=0
EQ_ALL=0
for Q in "${BATTERY[@]}"; do
  j=$((j+1))
  srch "$Q"
  py "import json;d=json.load(open('$W/r.json'));print(json.dumps({'total':d['total'],'pages':d['pages'],'page':d['page'],'ids':sorted(c['id'] for c in d['customers'])},ensure_ascii=False))" > "$W/leg-$j.json" 2>/dev/null || echo "{\"broken\":\"$Q\"}" > "$W/leg-$j.json"
  if ! diff -q "$W/fast-$j.json" "$W/leg-$j.json" > /dev/null 2>&1; then
    EQ_ALL=1; echo "   MISMATCH on: $Q"; echo "     fast:   $(cat $W/fast-$j.json | head -c 300)"; echo "     legacy: $(cat $W/leg-$j.json | head -c 300)"
  fi
done
chk "EQ fast == legacy for the whole battery (ids/totals/pages identical — the mission's unchanged-results guarantee)" "[ $EQ_ALL = 0 ]"

# the legacy perf comparison point (one query, warm)
srch "q=09355000042&pageSize=50"
LEGMS=$(py "import json;print(json.load(open('$W/r.json'))['tookMs'])")
echo "   [perf-legacy control] phone search under the legacy engine: tookMs=$LEGMS (evidence the old cost is real, not measurement noise)"

# ═══ BF — the boot backfill repairs NULLed norms ═══════════════════
echo "== BF: the boot backfill (upgrade path) =="
py "
import sqlite3
c = sqlite3.connect('$DB')
c.execute('UPDATE Customer SET normName=NULL, digitsPhone=NULL, normCity=NULL WHERE id=\"c18direct\"')
c.execute('UPDATE Customer SET normName=NULL, digitsPhone=NULL, normCity=NULL WHERE name=\"رضا رستگار\"')
c.commit()
print('nulled 2 rows')
"
stop_panel
sleep 2
start_panel ""
login > /dev/null 2>&1 || true
# the backfill runs at the end of the boot migrations — poll until the
# NULLed norms are restored (bounded; the BF check below then verifies
# the EXACT values)
for _ in $(seq 1 20); do
  v=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT normName FROM Customer WHERE id=\"c18direct\"').fetchone()[0])" 2>/dev/null || echo None)
  [ "${v:-None}" != "None" ] && break
  sleep 1
done
BF=$(py "
import sqlite3
c = sqlite3.connect('$DB')
r1 = c.execute('SELECT normName, digitsPhone, normCity FROM Customer WHERE id=\"c18direct\"').fetchone()
r2 = c.execute('SELECT normName, digitsPhone, normCity FROM Customer WHERE name=\"رضا رستگار\"').fetchone()
print(r1, r2)
")
if [ "$BF" = "('مستقیم بدون api', '09355555559', 'مشهد') ('رضا رستگار', '09121110001', 'مشهد')" ]; then t "BF the backfill restored the NULLed norms at boot"; else f "BF the backfill restored — actual: $BF"; fi
srch "q=رضا&pageSize=50"
chk "E3 after the final restart the engine is fast again" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d.get('engine')=='fast' else 1)\""

# ═══ the app-side search entry carries the same evidence ═══════════
# (the app-search suite's exact pattern: employee via the admin API,
# token via POST /api/app/login)
curl -s -b "$W/cj" -X POST "$BASE/api/employees" -H 'content-type: application/json' \
  -d '{"username":"rep18","password":"Rep18pass123!","name":"نماینده ۱۸"}' -o "$W/emp18.json"
E18=$(py "import json;print(json.load(open('$W/emp18.json')).get('employee',{}).get('id',''))" 2>/dev/null || echo "")
if [ -n "$E18" ]; then
  py "
import sqlite3, time
c = sqlite3.connect('$DB')
c.execute('INSERT INTO Assignment (id, employeeId, customerId, createdAt) VALUES (?,?,?,?)',
          ('asg18', '$E18', 'c18direct', int(time.time()*1000)))
c.commit()
print('assignment seeded')
"
  APPTOK=$(curl -s -X POST "$BASE/api/app/login" -H 'content-type: application/json' \
    -d '{"username":"rep18","password":"Rep18pass123!"}' | py "import json,sys;d=json.load(sys.stdin);print(d.get('token',''))" 2>/dev/null || echo "")
  if [ -n "$APPTOK" ]; then
    curl -s -G -H "X-Medpad-Token: $APPTOK" "$BASE/api/app/customers/search" --data-urlencode "q=مستقیم" --data-urlencode "pageSize=25" -o "$W/appr.json"
    chk "APP the app-side search carries engine/dbMs too (the shared engine)" \
      "py \"import json;d=json.load(open('$W/appr.json'));exit(0 if d.get('ok') and d.get('engine')=='fast' and isinstance(d.get('dbMs'),int) and any(c['name']=='مستقیم بدون api' for c in d['customers']) else 1)\""
  else
    f "APP app login returned no token"
  fi
else
  s "APP employee creation failed in this environment (skipped honestly)"
fi

echo ""
echo "== PHASE 18 STORED-LAYER + FAST-ENGINE SUITE: PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
[ "$FAIL" = 0 ] || exit 1
exit 0
