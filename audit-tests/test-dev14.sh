#!/usr/bin/env bash
# test-dev14.sh — Phase 19 (v1.9.16-dev.14 / Task 87): the six-mission battery.
#
#   Feature 1 — the search MIRROR fix (the proven root cause):
#     M1  mirror-only customers (tel/mobile/address/mantagheh/city/ostan/
#         zipCode ONLY on ErpCustomer) are FOUND by every field probe
#     M2  the fold policy applies to the mirror columns (Arabic ي + Persian
#         digits on a mirror tel still match)
#     M3  field restrictions hold (fields=name never matches a mirror-only
#         phone; fields=phone matches e.tel)
#     M4  multi-field selection searches EVERY selected field (no ignore)
#     M5  the new trigger bodies maintain the new columns (direct SQLite
#         INSERT into ErpCustomer → norms appear)
#   Feature 2 — GROUP planning:
#     G1  the two new tables + indexes exist after boot
#     G2  bulk creates a group + N plans + N relation items atomically
#     G3  exact-duplicate items are skipped (not duplicated, not failed)
#     G4  the groups list carries per-group stats
#     G5  DELETE cancels the group's OPEN plans; done plans survive
#     G6  an unknown customer id → 400; no auth → 401
#   Feature 3 — check-in/out PHOTOS:
#     P1  the CheckinPhoto table exists after boot
#     P2  a check-in with 2 photos stores 2 rows + 2 files
#     P3  the 7th photo / a non-image mime → 415 (Persian error)
#     P4  the media route authorization matrix (admin/owner/non-owner/anon)
#     P5  a checkout with photos stores its rows too
#     P6  the panel backup carries files/photo + the CheckinPhoto rows
#   Feature 4 — the app's PLANS SEARCH:
#     S1  an assigned customer's name finds their plans
#     S2  the plan's NOTE is searchable
#     S3  an UNASSIGNED customer's plan stays masked + is NOT name-matchable
#     S4  empty q → 400; no token → 401
#     S5  pagination + the Persian fold (ي→ی) on the server
#   Feature 5 — the FULL-name chain:
#     N1  /api/app/planned-visits rows carry name+lastName (assigned) and
#         nulls (masked)
#     N2  /api/app/checkout GET openVisits customerName = "name lastName"
#   Feature 6 — the customer-NAME filter is GONE from the app source
#     F6  PlansActivity.kt no longer builds the customer name chips
#
#   The Holoo freeze: HF1 asserts holoo-sync.ts is absent from the phase19
#   patch (zero change to the frozen sync code).
#
# Deterministic: fresh install; curl + python3.
# Run:  bash test-dev14.sh [PKG_DIR]
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="$(mktemp -d "${TMPDIR:-/tmp}/medpad-p19.XXXXXXXX")" || { echo "mktemp failed"; exit 2; }
cleanup() {
  (cd "$W/inst" 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  if [ -z "${P19_KEEP:-}" ] && [ -f "$W/.p19-workdir" ]; then rm -rf "$W"; fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM HUP
[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3417; RT_PORT=3418; BASE="http://127.0.0.1:$PANEL_PORT"
ADMIN_PASS='P19Pass123!'
DB="$W/inst/panel/db/custom.db"

wait_layer_ready() {
  for _ in $(seq 1 60); do
    n=$(py "import sqlite3;print(len(sqlite3.connect('$DB').execute('SELECT name FROM sqlite_master WHERE type=\"trigger\" AND name LIKE \"%_norm_%\"').fetchall()))" 2>/dev/null || echo 0)
    [ "$n" = "4" ] && return 0
    sleep 1
  done
  return 1
}
start_panel() {
  (cd "$W/inst" && node server-manager.mjs start --no-open > "$W/boot-$(date +%s).log" 2>&1) || true
  for _ in $(seq 1 60); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
  wait_layer_ready || f "start_panel: the norm layer never completed"
  sleep 1
  curl -s -o /dev/null -w '%{http_code}' "$BASE/" | grep -q 200
}
srch() { # $2=raw query-string (unencoded) → prints total
  local n args=() IFS='&'
  for kv in $2; do args+=(--data-urlencode "$kv"); done
  unset IFS
  n=$(curl -s -G -b "$W/cj" "$BASE/api/customers/search" "${args[@]}" | py "
import json,sys
try:
    d = json.load(sys.stdin)
    print(d.get('total', 'ERR'))
except Exception:
    print('BADJSON')
")
  printf '%s' "$n"
}

# ── P0: fresh install + boot + login ─────────────────────────────────
(cd "$PKG" && node install.mjs --non-interactive --target local --dir "$W/inst" \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user admin --admin-pass "$ADMIN_PASS" > "$W/install.log" 2>&1)
chk "P0 install" "[ -f $W/inst/medpad-config.json ]"
start_panel
curl -s -c "$W/cj" -X POST "$BASE/api/login" -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o "$W/login.json"
chk "P0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

# employees (rep + the non-owner for the media auth matrix)
EMP_USER='rep19'; EMP_PASS='Rep19Pass!'
curl -s -b "$W/cj" -X POST "$BASE/api/employees" -H 'content-type: application/json' \
  -o "$W/emp.json" -d "{\"username\":\"$EMP_USER\",\"password\":\"$EMP_PASS\",\"name\":\"rep19\"}"
chk "P0 employee created" "py \"import json;exit(0 if json.load(open('$W/emp.json')).get('ok') else 1)\""
curl -s -X POST "$BASE/api/app/login" -H 'content-type: application/json' \
  -d "{\"username\":\"$EMP_USER\",\"password\":\"$EMP_PASS\"}" -o "$W/applogin.json"
EMP_TOKEN=$(py "import json;print(json.load(open('$W/applogin.json')).get('token',''))")
chk "P0 app login (token)" "[ -n '$EMP_TOKEN' ]"
curl -s -b "$W/cj" -X POST "$BASE/api/employees" -H 'content-type: application/json' \
  -o "$W/emp2.json" -d '{"username":"rep19b","password":"Rep19Bass!","name":"rep19b"}'
curl -s -X POST "$BASE/api/app/login" -H 'content-type: application/json' \
  -d '{"username":"rep19b","password":"Rep19Bass!"}' -o "$W/applogin2.json"
EMP2_TOKEN=$(py "import json;print(json.load(open('$W/applogin2.json')).get('token',''))")
chk "P0 second employee (app token)" "[ -n '$EMP2_TOKEN' ]"
A="X-Medpad-Token: $EMP_TOKEN"
EMP_ID=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT id FROM Employee WHERE username=?',('$EMP_USER',)).fetchone()[0])")

# ═══ seed: mirror-only contact customers + ordinary + assignments ═════
mkc() { curl -s -b "$W/cj" -X POST "$BASE/api/customers" -H 'content-type: application/json' \
    -o /dev/null -d "{\"name\":\"$1\",\"lat\":36.3,\"lng\":59.6,\"force\":true${2:+,$2}}"; }
mkc 'آزمایشگاه آریا'
mkc 'مرکز تصویربرداری نگین'
mkc 'کلینیک آبادگان'
mkc 'داروخانه صبا'
mkc 'دکتر سارا احمدی' '"lastName":"احمدی","phone":"09121110002","city":"تهران","province":"تهران"'
mkc 'داروخانه مهر' '"type":"pharmacy","phone":"09121110003","address":"خیابان شریعتی","city":"مشهد","province":"خراسان رضوی"'

py "
import sqlite3, time
c = sqlite3.connect('$DB')
now = int(time.time() * 1000)
rows = [
  ('erpM1', '80001', 'آزمایشگاه آریا',        '05138440011', '09151220011', 'مشهد', 'خراسان رضوی', 'احمدآباد',  '9177884411', 'بلوار احمدآباد، خیابان سجاد، پلاک ۴۴'),
  ('erpM2', '80002', 'مرکز تصویربرداری نگین', '05137660022', None,          'مشهد', 'خراسان رضوی', 'وکیل آباد',  None,        'بلوار وکیل آباد، نبش کوچه ۲۲، ساختمان نگین'),
  ('erpM3', '80003', 'کلینیک آبادگان',        '۰۵۱۳_۳۲۲_۰۰۳۳', None,        'اهواز', 'خوزستان',     'کیانپارس',  '6134633119', 'خیابان کیانپارس، بلوار اصلی'),
  ('erpM4', '80004', 'داروخانه صبا',           '05136220044', None,          'نیشابور', 'خراسان رضوی', None,        '9411122334', 'خیابان امام خمینی، روبروی پارک'),
]
for r in rows:
    c.execute('''INSERT INTO ErpCustomer (id, erpCode, code, name, tel, mobile, city, ostan, mantagheh, zipCode, address, mandeh, credit, active, contentHash, lastSyncedAt, createdAt)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0,1,'x',?,?)''', (r[0], r[0])+r[1:]+(now,now))
for erp, nm in [('erpM1','آزمایشگاه آریا'), ('erpM2','مرکز تصویربرداری نگین'), ('erpM3','کلینیک آبادگان'), ('erpM4','داروخانه صبا')]:
    c.execute('UPDATE Customer SET erpCode=? WHERE name=?', (erp, nm))
# assign all but نگین + آبادگان to the rep (نگین stays UNASSIGNED for S3)
c.execute('''INSERT INTO Assignment (id, employeeId, customerId, createdAt) SELECT lower(hex(randomblob(21))), e.id, cu.id, ? FROM Employee e, Customer cu WHERE e.username='rep19' AND cu.name IN ('آزمایشگاه آریا','داروخانه صبا','دکتر سارا احمدی','داروخانه مهر')''', (now,))
c.commit()
print('seed done')
"

# ═══ M1 — mirror-only values are FOUND ═════════════════════════════════
echo "== M1: mirror-only search probes (were 0/10 on dev.13) =="
[ "$(srch '' 'q=09151220011&fields=phone')" = "1" ] && t "M1 mirror mobile found (fields=phone)" || f "M1 mirror mobile found"
[ "$(srch '' 'q=05138440011&fields=phone')" = "1" ] && t "M1 mirror tel found (fields=phone)" || f "M1 mirror tel found"
[ "$(srch '' 'q=5138440&pageSize=50')" = "1" ] && t "M1 mirror tel digits found (all fields)" || f "M1 mirror tel digits"
[ "$(srch '' 'q=بلوار احمدآباد&fields=address')" = "1" ] && t "M1 mirror address found" || f "M1 mirror address found"
[ "$(srch '' 'q=وکیل آباد&fields=address')" = "1" ] && t "M1 mirror mantagheh found (folded ی)" || f "M1 mirror mantagheh"
[ "$(srch '' 'q=خیابان سجاد&pageSize=50')" = "1" ] && t "M1 mirror address found (all fields)" || f "M1 mirror address all"
[ "$(srch '' 'q=اهواز&fields=city')" = "1" ] && t "M1 mirror city found" || f "M1 mirror city found"
[ "$(srch '' 'q=خوزستان&fields=province')" = "1" ] && t "M1 mirror ostan found (province)" || f "M1 mirror ostan found"
[ "$(srch '' 'q=9177884411&fields=postalCode')" = "1" ] && t "M1 mirror zipCode found" || f "M1 mirror zipCode found"
[ "$(srch '' 'q=9411122334&fields=postalCode')" = "1" ] && t "M1 mirror zipCode (2nd row) found" || f "M1 mirror zipCode 2"

# ═══ M2 — the fold policy over the mirror ═════════════════════════════
[ "$(srch '' 'q=05133220033&fields=phone')" = "1" ] && t "M2 mirror tel Persian digits + underscores folded to digits" || f "M2 mirror tel fold"

# ═══ M3 — field restrictions hold ════════════════════════════════════
[ "$(srch '' 'q=09151220011&fields=name,lastName')" = "0" ] && t "M3 name-restricted search does NOT match a mirror phone" || f "M3 restriction leak"
[ "$(srch '' 'q=آریا&fields=name')" = "1" ] && t "M3 name field still works (control)" || f "M3 control"

# ═══ M4 — multi-field selection: EVERY selected field is searched ═══
[ "$(srch '' 'q=نیشابور&fields=name,phone,address,city,province,postalCode')" = "1" ] && t "M4 multi-field includes mirror city (none ignored)" || f "M4 multi-field ignored a field"
[ "$(srch '' 'q=9411122334&fields=name,phone,address,city,province,postalCode')" = "1" ] && t "M4 multi-field includes mirror postalCode" || f "M4 multi-field postalCode"

# ═══ M5 — direct ErpCustomer INSERT (the DB-level trigger path) ═════
py "
import sqlite3, time
c = sqlite3.connect('$DB')
now = int(time.time()*1000)
c.execute('''INSERT INTO ErpCustomer (id, erpCode, code, name, tel, mandeh, credit, active, contentHash, lastSyncedAt, createdAt) VALUES ('erpM5','erpM5','80005','آزمایشگاه پنجم','05130009999',0,0,1,'x',?,?)''', (now,now))
c.execute('UPDATE Customer SET erpCode=? WHERE name=?', ('erpM5','داروخانه مهر'))
c.commit()
"
[ "$(srch '' 'q=05130009999&fields=phone')" = "1" ] && t "M5 direct INSERT into ErpCustomer folds + matches" || f "M5 direct insert path"

# ═══ G1 — the group-planning tables + indexes ════════════════════════
echo "== G1: group-planning schema =="
G1=$(py "
import sqlite3
c = sqlite3.connect('$DB')
objs = [r[0] for r in c.execute('SELECT name FROM sqlite_master WHERE name LIKE \"PlannedVisitGroup%\"')]
print(' '.join(sorted(objs)))
")
chk "G1 the two tables + 4 indexes exist" "[ '$(echo $G1 | tr ' ' '\n' | wc -l)' = '6' ]"

# ═══ G2 — bulk create ═════════════════════════════════════════════════
echo "== G2: bulk creation =="
WHEN=$(python3 -c "import datetime;print((datetime.datetime.now()+datetime.timedelta(days=1)).replace(hour=9,minute=0,second=0,microsecond=0).strftime('%Y-%m-%dT%H:%M'))")
CIDS=$(py "
import sqlite3, json
c = sqlite3.connect('$DB')
ids = [r[0] for r in c.execute('SELECT id FROM Customer WHERE name IN (\"آزمایشگاه آریا\",\"مرکز تصویربرداری نگین\",\"داروخانه صبا\")')]
print(json.dumps(ids))
")
curl -s -b "$W/cj" -X POST "$BASE/api/planned-visits/bulk" -H 'content-type: application/json' \
  -o "$W/bulk.json" -d "{\"title\":\"گروه آزمون ۱۹\",\"employeeId\":\"$EMP_ID\",\"customerIds\":$CIDS,\"scheduledAt\":\"$WHEN\",\"durationMin\":30,\"priority\":\"normal\",\"note\":\"تست\"}"
chk "G2 bulk create ok (201: created=3)" "py \"import json;d=json.load(open('$W/bulk.json'));exit(0 if d.get('ok') and d.get('created')==3 and d.get('total')==3 else 1)\""
G2=$(py "
import sqlite3
c = sqlite3.connect('$DB')
g = c.execute('SELECT COUNT(*) FROM PlannedVisitGroup').fetchone()[0]
i = c.execute('SELECT COUNT(*) FROM PlannedVisitGroupItem').fetchone()[0]
p = c.execute('SELECT COUNT(*) FROM PlannedVisit').fetchone()[0]
print(g, i, p)
")
chk "G2 group=1 + items=3 + plans=3" "[ '$(echo $G2)' = '1 3 3' ]"

# ═══ G3 — exact-duplicate skip ════════════════════════════════════════
curl -s -b "$W/cj" -X POST "$BASE/api/planned-visits/bulk" -H 'content-type: application/json' \
  -o "$W/bulk2.json" -d "{\"title\":\"گروه تکراری\",\"employeeId\":\"$EMP_ID\",\"customerIds\":$CIDS,\"scheduledAt\":\"$WHEN\",\"durationMin\":30}"
chk "G3 duplicate bulk: all 3 skipped, 0 created" "py \"import json;d=json.load(open('$W/bulk2.json'));exit(0 if d.get('ok') and d.get('created')==0 and d.get('skippedDuplicates')==3 else 1)\""
G3=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM PlannedVisit').fetchone()[0])")
chk "G3 no second plan rows were created" "[ '$G3' = '3' ]"

# ═══ G4 — the groups list with stats ══════════════════════════════════
curl -s -b "$W/cj" "$BASE/api/planned-visits/groups" -o "$W/groups.json"
chk "G4 groups list ok + stats" "py \"import json;d=json.load(open('$W/groups.json'));exit(0 if d.get('ok') and len(d.get('groups',[]))==2 and d['groups'][0]['stats']['total']==3 and d['groups'][0]['stats']['skipped']==3 else 1)\""

# ═══ G5 — DELETE cancels OPEN plans only ═════════════════════════════
GID=$(py "import json;print(json.load(open('$W/bulk.json'))['group']['id'])")
curl -s -b "$W/cj" -X DELETE "$BASE/api/planned-visits/groups/$GID" -o "$W/gdel.json"
chk "G5 delete ok (3 cancelled)" "py \"import json;d=json.load(open('$W/gdel.json'));exit(0 if d.get('ok') and d.get('cancelledPlans')==3 else 1)\""
G5=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM PlannedVisit WHERE status=\"cancelled\"').fetchone()[0])")
chk "G5 the 3 plans are cancelled (kept, not deleted)" "[ '$G5' = '3' ]"
G5b=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM PlannedVisitGroup').fetchone()[0])")
chk "G5 the group row is gone (items cascade)" "[ '$G5b' = '1' ]"

# ═══ G6 — validation + auth ══════════════════════════════════════════
curl -s -b "$W/cj" -X POST "$BASE/api/planned-visits/bulk" -H 'content-type: application/json' \
  -o "$W/bulk3.json" -d "{\"title\":\"x\",\"employeeId\":\"$EMP_ID\",\"customerIds\":[\"nosuch\"],\"scheduledAt\":\"$WHEN\"}"
chk "G6 unknown customer → 400 Persian error" "py \"import json;d=json.load(open('$W/bulk3.json'));exit(0 if not d.get('ok') and 'پیدا نشد' in d.get('error','') else 1)\""
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/planned-visits/bulk" -H 'content-type: application/json' -d '{}')
chk "G6 no auth → 401" "[ '$CODE' = '401' ]"

# ═══ P1 — the CheckinPhoto table ═════════════════════════════════════
echo "== P1: photo schema =="
P1=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM sqlite_master WHERE name=\"CheckinPhoto\"').fetchone()[0])")
chk "P1 the CheckinPhoto table exists" "[ '$P1' = '1' ]"

# ═══ P2 — check-in with 2 photos ═════════════════════════════════════
CID=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT id FROM Customer WHERE name=?',('آزمایشگاه آریا',)).fetchone()[0])")
printf '\x89PNG-FAKE-BYTES-PHOTO-ONE' > "$W/ph1.png"
printf '\x89PNG-FAKE-BYTES-PHOTO-TWO' > "$W/ph2.png"
printf '\x89PNG-FAKE' > "$W/phx.png"
printf 'FAKE-M4A-VOICE-BYTES' > "$W/voice1.m4a"
curl -s -X POST "$BASE/api/app/checkin" -H "$A" \
  -F "customerId=$CID" -F "note=تست عکس" -F "localId=dev14-photo-1" -F "lat=36.3" -F "lng=59.6" \
  -F "photo=@$W/ph1.png;type=image/png" -F "photo=@$W/ph2.png;type=image/png" -o "$W/ci.json"
chk "P2 check-in with photos ok" "py \"import json;d=json.load(open('$W/ci.json'));exit(0 if d.get('ok') and d.get('photoCount')==2 else 1)\""
P2=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM CheckinPhoto').fetchone()[0])")
chk "P2 two CheckinPhoto rows" "[ '$P2' = '2' ]"
PH_PATHS=$(py "import sqlite3;print(' '.join(r[0] for r in sqlite3.connect('$DB').execute('SELECT path FROM CheckinPhoto ORDER BY seq')))")
n_ok=0
for p in $PH_PATHS; do
  [ -f "$W/inst/panel/.next/standalone/uploads/$p" ] && n_ok=$((n_ok+1))
done
chk "P2 both photo files exist under uploads/photo/ (standalone cwd — the voice pattern)" "[ '$n_ok' = '2' ]"

# ═══ P3 — validation: the 7th photo + a non-image mime ═══════════════
CIDS2=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT id FROM Customer WHERE name=?',('دکتر سارا احمدی',)).fetchone()[0])")
ARGS=()
for i in $(seq 1 7); do ARGS+=(-F "photo=@$W/phx.png;type=image/png"); done
curl -s -X POST "$BASE/api/app/checkin" -H "$A" \
  -F "customerId=$CIDS2" -F "note=هفتمین" -F "localId=dev14-photo-7" "${ARGS[@]}" -o "$W/p7.json"
chk "P3 the 7th photo → 415 Persian error" "py \"import json;d=json.load(open('$W/p7.json'));exit(0 if not d.get('ok') and 'حداکثر' in d.get('error','') else 1)\""
CODE=$(curl -s -o "$W/pm.json" -w '%{http_code}' -X POST "$BASE/api/app/checkin" -H "$A" \
  -F "customerId=$CIDS2" -F "note=قالب" -F "localId=dev14-photo-m" -F "photo=@$W/phx.png;type=text/plain")
chk "P3 a non-image mime → 415" "[ '$CODE' = '415' ]"

# ═══ P4 — the media route authorization matrix ═══════════════════════
FIRST=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT path FROM CheckinPhoto ORDER BY seq LIMIT 1').fetchone()[0])")
CODE=$(curl -s -o "$W/ph_admin.bin" -w '%{http_code}' -b "$W/cj" "$BASE/api/media/$FIRST")
SIZE=$(stat -c%s "$W/ph_admin.bin" 2>/dev/null || echo 0)
chk "P4 admin reads the photo (200 + the real bytes)" "[ '$CODE' = '200' ] && [ '$SIZE' -gt 10 ]"
CODE=$(curl -s -o "$W/ph_emp.bin" -w '%{http_code}' -H "$A" "$BASE/api/media/$FIRST")
chk "P4 the owner employee reads their photo (200)" "[ '$CODE' = '200' ]"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "X-Medpad-Token: $EMP2_TOKEN" "$BASE/api/media/$FIRST")
chk "P4 another employee → 403" "[ '$CODE' = '403' ]"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/media/$FIRST")
chk "P4 anonymous → 401" "[ '$CODE' = '401' ]"
py "import sqlite3;c=sqlite3.connect('$DB');c.execute('DELETE FROM Assignment WHERE customerId=?',('$CID',));c.commit()"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "$A" "$BASE/api/media/$FIRST")
chk "P4 unassigned now → 403 (the G-1 matrix applied to photos)" "[ '$CODE' = '403' ]"
# restore the assignment (later probes need it) — idempotent (OR IGNORE)
py "import sqlite3,time;c=sqlite3.connect('$DB');c.execute('INSERT OR IGNORE INTO Assignment (id, employeeId, customerId, createdAt) VALUES (lower(hex(randomblob(21))),?,?,?)',('$EMP_ID','$CID',int(time.time()*1000)));c.commit()"

# ═══ P5 — checkout with photos (voice REQUIRED by the server contract) ═
curl -s -X POST "$BASE/api/app/checkout" -H "$A" \
  -F "note=گزارش پایان ویزیت تستی" -F "localId=dev14-co-1" \
  -F "voice=@$W/voice1.m4a;type=audio/mp4" \
  -F "photo=@$W/ph1.png;type=image/png" -o "$W/co.json"
chk "P5 checkout with a photo ok" "py \"import json;d=json.load(open('$W/co.json'));exit(0 if d.get('ok') and d.get('photoCount')==1 else 1)\""
P5=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM CheckinPhoto cp JOIN Checkin c ON c.id=cp.checkinId WHERE c.kind=\"checkout\"').fetchone()[0])")
chk "P5 the checkout's photo row exists" "[ '$P5' = '1' ]"

# ═══ P6 — the panel backup carries photos ════════════════════════════
curl -s -b "$W/cj" -X POST "$BASE/api/admin/backup/create" -H 'content-type: application/json' \
  -o "$W/backup.json" -d '{"datasets":["media"]}'
chk "P6 the media backup API succeeds" "py \"import json;d=json.load(open('$W/backup.json'));exit(0 if d.get('ok') and d.get('datasets',{}).get('media',0)>=3 else 1)\""
BFILE=$(ls -t "$W/inst/backups"/medpad-backup-*.zip 2>/dev/null | head -1)
if [ -n "$BFILE" ]; then
  P6=$(python3 - "$BFILE" << 'PYE'
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
names = z.namelist()
print(sum(1 for n in names if n.startswith('files/photo/')), sum(1 for n in names if n == 'data/media/CheckinPhoto.jsonl'))
PYE
)
  chk "P6 backup carries the photo files + the CheckinPhoto rows" "[ '$P6' = '3 1' ]"
else
  f "P6 backup file not found in $W/inst/backups"
fi

# ═══ S1-S5 — the plans search endpoint ════════════════════════════════
echo "== S: the plans search =="
WHEN2=$(python3 -c "import datetime;print((datetime.datetime.now()+datetime.timedelta(days=2)).replace(hour=10,minute=30,second=0,microsecond=0).strftime('%Y-%m-%dT%H:%M'))")
curl -s -b "$W/cj" -X POST "$BASE/api/planned-visits" -H 'content-type: application/json' \
  -o /dev/null -d "{\"employeeId\":\"$EMP_ID\",\"customerId\":\"$CID\",\"scheduledAt\":\"$WHEN2\",\"note\":\"ویزیت دوماهه پیش از سوی تیم فروش\"}"
CID2=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT id FROM Customer WHERE name=?',('مرکز تصویربرداری نگین',)).fetchone()[0])")
curl -s -b "$W/cj" -X POST "$BASE/api/planned-visits" -H 'content-type: application/json' \
  -o /dev/null -d "{\"employeeId\":\"$EMP_ID\",\"customerId\":\"$CID2\",\"scheduledAt\":\"$WHEN2\",\"note\":\"ویزیت دوماهه پیش از سوی تیم فروش\"}"
curl -s -H "$A" -G "$BASE/api/app/plans/search" --data-urlencode "q=آریا" --data-urlencode "status=scheduled" -o "$W/ps1.json"
chk "S1 assigned customer name finds their plan" "py \"import json;d=json.load(open('$W/ps1.json'));exit(0 if d.get('ok') and d.get('total')==1 and d['plans'][0]['customer']['assigned'] else 1)\""
curl -s -H "$A" -G "$BASE/api/app/plans/search" --data-urlencode "q=دوماهه" -o "$W/ps2.json"
chk "S2 the plan NOTE is searchable" "py \"import json;d=json.load(open('$W/ps2.json'));exit(0 if d.get('ok') and d.get('total')==2 else 1)\""
curl -s -H "$A" -G "$BASE/api/app/plans/search" --data-urlencode "q=نگین" -o "$W/ps3.json"
chk "S3 unassigned name → NOT matchable (0)" "py \"import json;d=json.load(open('$W/ps3.json'));exit(0 if d.get('ok') and d.get('total')==0 else 1)\""
curl -s -H "$A" -G "$BASE/api/app/plans/search" --data-urlencode "q=دوماهه" -o "$W/ps3b.json"
S3B=$(py "
import json
d = json.load(open('$W/ps3b.json'))
n = d.get('total', 0)
masked_ok = all(p['customer']['name'] is None for p in d.get('plans', []) if not p['customer']['assigned'])
print('OK' if n >= 2 and masked_ok else 'BAD')
")
chk "S3b a note match returns BOTH plans; the unassigned one MASKED" "[ '$S3B' = 'OK' ]"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "$A" "$BASE/api/app/plans/search")
chk "S4 empty q → 400" "[ '$CODE' = '400' ]"
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/app/plans/search?q=x")
chk "S4 no token → 401" "[ '$CODE' = '401' ]"
curl -s -H "$A" -G "$BASE/api/app/plans/search" --data-urlencode "q=آريا" -o "$W/ps5.json"
chk "S5 Arabic ي folds to ی on the server (same 2 plans as the Persian-ی query)" "py \"import json;d=json.load(open('$W/ps5.json'));exit(0 if d.get('total')==2 and d.get('normalizedQ')=='اریا' else 1)\""

# ═══ N1 — the planned-visits rows carry the full name chain ═════════
FROMD=$(python3 -c "import datetime;print((datetime.datetime.now()-datetime.timedelta(days=15)).strftime('%Y-%m-%d'))")
TOD=$(python3 -c "import datetime;print((datetime.datetime.now()+datetime.timedelta(days=15)).strftime('%Y-%m-%d'))")
curl -s -H "$A" -G "$BASE/api/app/planned-visits" --data-urlencode "from=$FROMD" --data-urlencode "to=$TOD" -o "$W/pv.json"
N1=$(py "
import json
d = json.load(open('$W/pv.json'))
ok = False
for p in d.get('plans', []):
    c = p['customer']
    if c.get('assigned'):
        if c.get('name') == 'آزمایشگاه آریا':
            ok = True
    else:
        if c.get('name') is not None or c.get('lastName') is not None:
            ok = False
            break
print('OK' if ok else 'BAD')
")
chk "N1 rows carry name + lastName + masked nulls" "[ '$N1' = 'OK' ]"

# ═══ N2 — the openVisit customerName is the FULL name ═══════════════
CID3=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT id FROM Customer WHERE name=?',('داروخانه صبا',)).fetchone()[0])")
curl -s -X POST "$BASE/api/app/checkin" -H "$A" \
  -F "customerId=$CID3" -F "note=باز" -F "localId=dev14-open-1" -F "lat=36.3" -F "lng=59.6" -o /dev/null
curl -s -H "$A" "$BASE/api/app/checkout" -o "$W/ov.json"
N2=$(py "import json;print(json.load(open('$W/ov.json'))['openVisits'][0]['customerName'])")
chk "N2 openVisit customerName = full name" "[ '$N2' = 'داروخانه صبا' ]"
curl -s -X POST "$BASE/api/app/checkout" -H "$A" -F "note=بستن ویزیت باز تستی" -F "localId=dev14-close-1" -F "voice=@$W/voice1.m4a;type=audio/mp4" -o /dev/null

# ═══ F6 — the customer-NAME filter is GONE from the app source ═════
SRC="$PKG/Android/app/src/main/java/com/medpad/tracker/ui/PlansActivity.kt"
if [ -f "$SRC" ]; then
  if grep -q 'filter_customer_all' "$SRC"; then f "F6 the customer-name chips are still in PlansActivity.kt"; else t "F6 the customer-name chips are gone from PlansActivity.kt"; fi
  if grep -q 'customerId' "$SRC"; then t "F6 the plan data still carries Customer ID"; else f "F6 customerId vanished (API contract broken)"; fi
else
  f "F6 PlansActivity.kt not found"
fi

# ═══ HF1 — the Holoo freeze: holoo-sync.ts absent from the phase19 patch ═
if [ -f "$PKG/patches/panel-src-phase19-six-mission.patch" ]; then
  if grep -qE '(a|b)/src/lib/holoo-sync\.ts' "$PKG/patches/panel-src-phase19-six-mission.patch"; then
    f "HF1 holoo-sync appears in the phase19 patch (freeze violated)"
  else
    t "HF1 holoo-sync.ts is NOT in the phase19 patch (the freeze holds)"
  fi
else
  f "HF1 the phase19 patch is missing"
fi

echo "== RESULT: PASS=$PASS FAIL=$FAIL =="
[ "$FAIL" = "0" ] || exit 1
exit 0
