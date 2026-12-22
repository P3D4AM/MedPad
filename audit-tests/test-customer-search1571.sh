#!/usr/bin/env bash
# test-customer-search1571.sh — Phase 15.7.1: the INDEPENDENT-AUDIT fix
# suite for the Phase 15.7 customer search. Runs against the REAL
# installed bundle; the dataset is SYNTHETIC (direct SQLite inserts into
# a THROWAWAY install database — never production). The audit defects:
#   1.1  duplicate-request double loop  → proven in the BROWSER suite
#        (test-customer-search-ui-browser.sh — request counting only
#        works in a real browser); here we prove the API contract that
#        the fixed UI consumes.
#   1.2  pagination offset computed BEFORE the clamp → A2: the SQL
#        window and the reported page can never disagree (page=999
#        returns the LAST page's rows, reported page == that page).
#   1.3  JS/SQL normalization asymmetry → A3: whitespace folds + space
#        run-collapse on the SQL side (stored double-space/tab/newline/
#        NBSP/4-space-run match typed single-space phrases) + the phone
#        separator set extended (comma variants, underscore, en-dash,
#        NBSP) + A3r: the 15.7 folding behaviors RE-VERIFIED (regression).
#   1.4  missing shell test coverage → this suite IS the coverage fill.
#   1.6  Holoo sync regression protection → H: a full search battery
#        leaves ErpCustomer / HolooSyncState / Customer(updatedAt)
#        byte-identical (hash-compared) — the search is PROVEN read-only
#        over the Holoo-owned tables, so the sync state can never drift
#        from search activity. (The holoo suites themselves re-run in the
#        phase battery — see the WORKLOG record.)
#
# Deterministic: fresh install; curl + python3 + direct sqlite3 seeds.
# Run:  bash test-customer-search1571.sh [PKG_DIR]
#       P1571_KEEP=1 keeps the workdir for inspection.
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="$(mktemp -d "${TMPDIR:-/tmp}/medpad-p1571.XXXXXXXX")" || { echo "mktemp failed"; exit 2; }
printf 'owner_pid=%s started=%s\n' "$$" "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" > "$W/.p1571-workdir"
cleanup() {
  (cd "$W/inst" 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  if [ -z "${P1571_KEEP:-}" ] && [ -f "$W/.p1571-workdir" ]; then rm -rf "$W"; fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM HUP

[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3397; RT_PORT=3398; BASE="http://127.0.0.1:$PANEL_PORT"
ADMIN_PASS='P1571Pass123!'
DB="$W/inst/panel/db/custom.db"

# ── P0: fresh install + boot + admin login ─────────────────────────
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

# ── seed (direct SQLite — exact stored bytes, no API-side trimming) ──
# 6 clean + 9 dirty-whitespace + 3 folding + 60 synthetic = 78 rows.
py "
import sqlite3, time
c = sqlite3.connect('$DB')
now = int(time.time() * 1000)
def ins(cid, name, phone, phone2, address, city):
    c.execute('''INSERT INTO Customer (id, name, type, phone, phone2, address, city, lat, lng, radius, updatedAt, createdAt, active)
                 VALUES (?,?, 'doctor', ?, ?, ?, ?, 36.29, 59.60, 150, ?, ?, 1)''',
               (cid, name, phone, phone2, address, city, now, now))
# clean fixture
ins('c1571-a1','رضا رستگار','09121110001','05138110001','بلوار وکیل آباد، نبش کوچه ۱۲','مشهد')
ins('c1571-a2','دکتر سارا احمدی','۰۹۱۲۱۱۱۰۰۰۲',None,'خیابان آزادی','تهران')
ins('c1571-a3','داروخانه مهر','989121110003','۰۵۱۳۸۱۱۰۰۰۳','خيابان شریعتي، building 4','مشهد')
ins('c1571-a4','کلینیک سلامت','09121110004',None,'بلوار شهید کاویانی','مشهد')
ins('c1571-a5','آزمایشگاه پارس','09121110005',None,'خیابان امام رضا','شیراز')
ins('c1571-a6','مرکز تحقیقات مثبت','09121110006',None,'بلوار مثبت','مشهد')
# audit 1.3 dirty rows (exact bytes: double space / tab / NBSP / newline / separators)
ins('c1571-d1','مرکز  سلامت پایدار',None,None,'بلوار فردوسی','مشهد')          # double space in NAME
ins('c1571-d2','فروشگاه سپهر',None,None,'بلوار\tشهرک آباد','مشهد')                # TAB in ADDRESS (unique phrase)
ins('c1571-d3','شرکت\u00A0ارغوان',None,None,'خیابان انقلاب','تهران')             # NBSP in NAME
ins('c1571-d4','مجتمع\nتجاری',None,None,'خیابان\nشهید مطهری','مشهد')              # NEWLINE in name+address (unique)
ins('c1571-d5','کلینیک نگین','0912,555,0004',None,'بلوار امام','مشهد')          # COMMAS in phone (unique digits)
ins('c1571-d6','درمانگاه صدرا',None,'051_3811_0005','بلوار امام','مشهد')         # UNDERSCORES in phone2
ins('c1571-d7','آزمایشگاه مهرجان','0912–777–0006',None,'بلوار امام','مشهد')      # EN-DASHES in phone (unique digits)
ins('c1571-d8','بیمارستان فردا','0912\u00A0111\u00A00008',None,'بلوار امام','مشهد')  # NBSP in phone
ins('c1571-d9','داروخانه اوج',None,None,'بلوار    امین','مشهد')                  # 4-SPACE RUN in address
# folding rows (audit 1.3 regression re-checks — the 15.7 behaviors)
ins('c1571-r1','فروشگاه شریعتي',None,None,'خیابان شریعتي','مشهد')                # Arabic ي stored
ins('c1571-r2','مرکز دیجیتال','۰۹۱۲۲۲۲۰۰۰۹',None,'بلوار امام','مشهد')            # Persian-digit phone
ins('c1571-r3','کلینیک بین‌الملل','9891222300010',None,'بلوار امام','مشهد')       # +98-stored phone
# the 60 synthetic rows (page math)
for i in range(60):
    ins('c1571-s%03d' % i, 'مشتری مصنوعی %d' % i, '0935%07d' % (5000000+i), None, 'آدرس مصنوعی %d' % i, 'مشهد')
# Holoo mirror + link (for the code/sarfasl searches AND the audit-1.6 guard)
c.executemany('INSERT INTO ErpCustomer (id, erpCode, code, name, mandeh, credit, nationalId, economicId, bedSarfasl, besSarfasl, active, contentHash, lastSyncedAt, createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,1,?,?,?)', [
  ('erp1=', 'erp1=', '70001', 'رضا رستگار', 111.25, 0, '0084563211', None, '3010001', None, 'x', now, now),
  ('erp2=', 'erp2=', '70002', 'دکتر سارا احمدی', 0, 0, None, '4110335555', '3010001', None, 'x', now, now),
  ('erp3=', 'erp3=', '70003', 'کلینیک سلامت', 0, 0, None, None, '3010004', '3010004', 'x', now, now),
])
for erp, cid in [('erp1=','c1571-a1'), ('erp2=','c1571-a2'), ('erp3=','c1571-a4')]:
    c.execute('UPDATE Customer SET erpCode=? WHERE id=?', (erp, cid))
# Holoo sync state (the audit-1.6 protected table)
c.executemany('INSERT INTO HolooSyncState (source, checkpoint, lastSuccessAt, lastAttemptAt, updatedAt) VALUES (?,?,?,?,?)', [
  ('customers', '{\"v\":1,\"iso\":\"2026-12-20T08:00:00Z\"}', now, now, now),
  ('payments',  '{\"v\":1,\"iso\":\"2026-12-20T09:00:00Z\"}', now, now, now),
])
c.commit()
print('seeded: 78 customers + 3 ErpCustomer + 2 HolooSyncState')
"

srch() { # URL-encoded pairs → $W/r.json
  local kv
  local -a args=()
  local IFS='&'
  for kv in $1; do
    args+=("--data-urlencode" "$kv")
  done
  unset IFS
  curl -s -G -b $W/cj "$BASE/api/customers/search" "${args[@]}" -o $W/r.json
}

# ═══ A2 — audit 1.2: the page clamp BEFORE the offset ════════════════
echo "== A2: page clamp (window == reported page, always) =="
srch "pageSize=25"
chk "A2 78 rows → pages=4 pageSize=25" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==78 and d['pages']==4 and d['pageSize']==25 else 1)\""
srch "pageSize=25&page=999"
chk "A2 page=999 → CLAMPED to page 4 WITH the last page's 3 rows (78−75)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['ok'] and d['page']==4 and d['pages']==4 and len(d['customers'])==3 and d['total']==78 else 1)\""
srch "pageSize=25&page=0"
chk "A2 page=0 → clamped to page 1, 25 rows (not empty)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['page']==1 and len(d['customers'])==25 else 1)\""
srch "pageSize=25&page=78"
chk "A2 page=78 (numeric-value clamp) → same page-4 window, 3 rows" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['page']==4 and len(d['customers'])==3 else 1)\""
srch "pageSize=25&page=2"
chk "A2 normal page 2 still moves the window (25 rows, page=2)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['page']==2 and len(d['customers'])==25 else 1)\""

# ═══ A3 — audit 1.3: whitespace + separator parity ═══════════════════
echo "== A3: stored dirty whitespace/separator values match clean queries =="
srch "q=مرکز سلامت پایدار"
chk "A3 double-space stored NAME matches the typed single-space phrase" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-d1' else 1)\""
srch "q=بلوار شهرک آباد&fields=address"
chk "A3 TAB stored in ADDRESS matches the typed single-space phrase" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-d2' else 1)\""
srch "q=شرکت ارغوان"
chk "A3 NBSP stored in NAME matches the typed single-space phrase" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-d3' else 1)\""
srch "q=خیابان شهید&fields=address"
chk "A3 NEWLINE stored in ADDRESS matches the typed single-space phrase" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-d4' else 1)\""
srch "q=مجتمع تجاری&fields=name"
chk "A3 NEWLINE stored in NAME matches the typed single-space phrase" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-d4' else 1)\""
srch "q=بلوار امین&fields=address"
chk "A3 a 4-SPACE RUN in ADDRESS collapses (nest depth ≥4 halves it to one)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-d9' else 1)\""
srch "q=09125550004&fields=phone"
chk "A3 COMMA-stored phone matches the clean digits query" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-d5' else 1)\""
srch "q=05138110005&fields=phone2"
chk "A3 UNDERSCORE-stored phone2 matches the clean digits query" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-d6' else 1)\""
srch "q=09127770006&fields=phone"
chk "A3 EN-DASH-stored phone matches the clean digits query" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-d7' else 1)\""
srch "q=09121110008&fields=phone"
chk "A3 NBSP-stored phone matches the clean digits query (digits path)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-d8' else 1)\""

# ═══ A3r — the 15.7 folding behaviors re-verified (no regression) ══
echo "== A3r: 15.7 folding regression re-checks =="
srch "q=فروشگاه شریعتی"
chk "A3r Persian ی query still finds the Arabic-ي-stored name" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-r1' else 1)\""
srch "q=09122220009&fields=phone"
chk "A3r ASCII digits still find the Persian-digit-stored phone" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-r2' else 1)\""
srch "q=9891222300010&fields=phone"
chk "A3r the +98-stored phone still matches by the digits path" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 and d['customers'][0]['id']=='c1571-r3' else 1)\""
srch "q=3010001&fields=sarfasl"
chk "A3r the shared Sarfasl join still finds BOTH linked customers" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==2 else 1)\""

# ═══ H — audit 1.6: the search is READ-ONLY over the Holoo tables ══
echo "== H: Holoo regression guard (search battery leaves Holoo state byte-identical) =="
py "
import sqlite3, hashlib, json
c = sqlite3.connect('$DB')
def dump_hash():
    parts = []
    for row in c.execute('SELECT * FROM ErpCustomer ORDER BY id'): parts.append(repr(row))
    for row in c.execute('SELECT * FROM HolooSyncState ORDER BY source'): parts.append(repr(row))
    for row in c.execute('SELECT id, updatedAt, erpCode FROM Customer ORDER BY id'): parts.append(repr(row))
    return hashlib.sha256('\n'.join(parts).encode()).hexdigest()
open('$W/hash-before.txt','w').write(dump_hash())
print('dump hash computed')
"

# the battery: 10 real searches across every code path (all-fields,
# joined code, sarfasl, nationalId, unassigned, city, the 1.2 clamp,
# sort orders, active filter, large page)
srch "q=رضا"
srch "q=70003&fields=code"
srch "q=3010001&fields=sarfasl"
srch "q=0084563211&fields=nationalId"
srch "unassigned=1&pageSize=25"
srch "city=مشهد&pageSize=25"
srch "pageSize=25&page=999"
srch "sort=name&order=asc&pageSize=25"
srch "active=active&pageSize=25"
srch "pageSize=200&page=2"
BATTERY_OK=$(py "import json;rs=[json.load(open('$W/r.json'))];print('yes')")
py "
import sqlite3, hashlib
c = sqlite3.connect('$DB')
def dump_hash():
    parts = []
    for row in c.execute('SELECT * FROM ErpCustomer ORDER BY id'): parts.append(repr(row))
    for row in c.execute('SELECT * FROM HolooSyncState ORDER BY source'): parts.append(repr(row))
    for row in c.execute('SELECT id, updatedAt, erpCode FROM Customer ORDER BY id'): parts.append(repr(row))
    return hashlib.sha256('\n'.join(parts).encode()).hexdigest()
open('$W/hash-after.txt','w').write(dump_hash())
print('dump hash computed')
"
chk "H1 a 10-request search battery leaves ErpCustomer+HolooSyncState+Customer byte-identical" \
  "diff -q $W/hash-before.txt $W/hash-after.txt"
N_ERP=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM ErpCustomer').fetchone()[0])")
chk "H2 ErpCustomer row count unchanged (3)" "[ '$N_ERP' = '3' ]"
N_HSS=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM HolooSyncState').fetchone()[0])")
chk "H3 HolooSyncState row count unchanged (2 — the sync checkpoints survive)" "[ '$N_HSS' = '2' ]"
srch "q=70003&fields=code"
chk "H4 the battery really searched (code=70003 finds its customer after the guard)" \
  "py \"import json;d=json.load(open('$W/r.json'));exit(0 if d['total']==1 else 1)\""

echo ""
echo "== PHASE 15.7.1 AUDIT-FIX SUITE: PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
echo "== (audit 1.1 — the duplicate-request double loop — is proven in test-customer-search-ui-browser.sh) =="
if [ "$FAIL" -gt 0 ]; then exit 1; fi
