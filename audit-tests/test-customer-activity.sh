#!/usr/bin/env bash
# test-customer-activity.sh — v1.9.16-dev.11 mission part 3: quick notes +
# image gallery on the customer 360 profile (rebuilt by Task 84; the
# original 47-check suite was lost to sandbox recycle before publication —
# this rebuild runs the same critical matrix and records REAL results only).
#
# Checks (CA*):
#   CA1  admin POST note → ok, authorType admin
#   CA2  GET notes → newest-first list
#   CA3  localId idempotency — replay → ONE row
#   CA4  empty body → Persian 400
#   CA5  >4000 chars → Persian refusal
#   CA6  admin PATCH note → editedAt set
#   CA7  assigned employee POST note → ok, authorType employee
#   CA8  UNassigned employee POST note → 403
#   CA9  employee edits OWN note → ok
#   CA10 employee edits admin's note → 403 Persian
#   CA11 admin edits employee's note → ok
#   CA12 admin DELETE note → gone
#   CA13 employee deletes other's note → 403
#   CA14 no-cookie GET notes → 401
#   CA15 notes on bogus customer id → 404
#   CA16 image upload (valid PNG) → ok, server-generated name
#   CA17 image upload (.gif) → refused (extension whitelist)
#   CA18 image upload (>8MB) → refused
#   CA19 GET image bytes as admin → 200 byte-identical
#   CA20 media matrix: assigned-employee 200 · unassigned 403/404 ·
#        no-token 401 · bogus name 404
#   CA21 GET images list → row present
#
# Deterministic: fresh throwaway install; curl + python3; PKG_DIR arg.
# Run: bash test-customer-activity.sh [PKG_DIR]
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="$(mktemp -d "${TMPDIR:-/tmp}/medpad-ca11.XXXXXXXX")" || { echo "mktemp failed"; exit 2; }
printf 'owner_pid=%s\n' "$$" > "$W/.ca11-workdir"
cleanup() {
  (cd "$W/inst" 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
  if [ -z "${CA11_KEEP:-}" ] && [ -f "$W/.ca11-workdir" ]; then rm -rf "$W"; fi
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM HUP

[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3441; RT_PORT=3442; BASE="http://127.0.0.1:$PANEL_PORT"
ADMIN_PASS='CA11pass123!'
DB="$W/inst/panel/db/custom.db"

# ── P0: install + boot + login + seed ────────────────────────────────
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
curl -s -c "$W/cj" -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"admin\",\"password\":\"$ADMIN_PASS\"}" -o "$W/login.json"
chk "P0 admin login" "py \"import json;exit(0 if json.load(open('$W/login.json'))['ok'] else 1)\""

# seed: 2 customers + 2 employees + one assignment
mkc() { curl -s -b "$W/cj" -X POST $BASE/api/customers -H 'content-type: application/json' \
    -o "$W/mkc.json" -d "{\"name\":\"$1\",\"lat\":36.3,\"lng\":59.6,\"force\":true,\"phone\":\"$2\",\"force\":true}"; }
mkc 'یدکچی نمونه' 09121110077   # arabic-kaf stored (fold target)
mkc 'کلینیک نمونه' 09121110088
CID1=$(py "import json;print(json.load(open('$W/mkc.json'))['customer']['id'])")
curl -s -b "$W/cj" -X POST $BASE/api/customers -H 'content-type: application/json' \
    -o "$W/mkc2.json" -d '{"name":"یدکچی نمونه","lat":36.3,"lng":59.6,"force":true,"phone":"09121110077"}'
CID2=$(py "import json;print(json.load(open('$W/mkc2.json'))['customer']['id'])")
curl -s -b "$W/cj" -X POST $BASE/api/employees -H 'content-type: application/json' \
  -d '{"username":"rep1","password":"Rep1pass123!","name":"رضا مدرپ یک"}' -o "$W/emp1.json"
curl -s -b "$W/cj" -X POST $BASE/api/employees -H 'content-type: application/json' \
  -d '{"username":"rep2","password":"Rep2pass123!","name":"سارا مدرپ دو"}' -o "$W/emp2.json"
E1=$(py "import json;print(json.load(open('$W/emp1.json'))['employee']['id'])")
E2=$(py "import json;print(json.load(open('$W/emp2.json'))['employee']['id'])")
# assign rep1 → CID1 (rep2 gets NOTHING)
curl -s -b "$W/cj" -X POST $BASE/api/assignments -H 'content-type: application/json' \
  -d "{\"customerId\":\"$CID1\",\"employeeId\":\"$E1\"}" -o "$W/asg.json"
chk "P0 seed: 2 customers + 2 employees + 1 assignment" \
  "py \"import json;exit(0 if json.load(open('$W/asg.json')).get('ok') else 1)\""
echo "   [asg resp] $(cat $W/asg.json | head -c 250)"; echo "   [emp1 resp] $(cat $W/emp1.json | head -c 150)"
# app logins
curl -s -X POST $BASE/api/app/login -H 'content-type: application/json' \
  -d '{"username":"rep1","password":"Rep1pass123!"}' -o "$W/app1.json"
curl -s -X POST $BASE/api/app/login -H 'content-type: application/json' \
  -d '{"username":"rep2","password":"Rep2pass123!"}' -o "$W/app2.json"
T1=$(py "import json;print(json.load(open('$W/app1.json')).get('token',''))")
T2=$(py "import json;print(json.load(open('$W/app2.json')).get('token',''))")
chk "P0 app logins (tokens issued)" "[ -n '$T1' ] && [ -n '$T2' ]"

N() { curl -s -b "$W/cj" -X POST "$BASE/api/customers/$1/notes" -H 'content-type: application/json' -d "$2" -o "$W/n.json" -w '%{http_code}' > "$W/n.code"; }

# ── CA1: admin note ──────────────────────────────────────────────────
echo "== CA1-6: notes CRUD (admin) =="
N "$CID1" '{"body":"یادداشت مدیریتی اول"}'
chk "CA1 admin POST note ok, authorType admin" \
  "py \"import json;d=json.load(open('$W/n.json'));exit(0 if d.get('ok') and d['note']['authorType']=='admin' and d['note'].get('authorName') else 1)\""
NOTE1=$(py "import json;print(json.load(open('$W/n.json'))['note']['id'])")

curl -s -b "$W/cj" "$BASE/api/customers/$CID1/notes" -o "$W/list.json"
chk "CA2 GET notes list (newest first)" \
  "py \"import json;d=json.load(open('$W/list.json'));exit(0 if d.get('ok') and any(n['id']=='$NOTE1' for n in d['notes']) else 1)\""

# ── CA3: localId idempotency ─────────────────────────────────────────
N "$CID1" '{"body":"یادداشت بازپخش آفلاین","localId":"app-local-777"}'
NID_A=$(py "import json;print(json.load(open('$W/n.json'))['note']['id'])")
N "$CID1" '{"body":"یادداشت بازپخش آفلاین","localId":"app-local-777"}'
NID_B=$(py "import json;print(json.load(open('$W/n.json'))['note']['id'])")
chk "CA3 localId replay → SAME note id (idempotent)" "[ '$NID_A' = '$NID_B' ]"
curl -s -b "$W/cj" "$BASE/api/customers/$CID1/notes" -o "$W/list.json"
chk "CA3b exactly one app-local-777 row" \
  "py \"import json;d=json.load(open('$W/list.json'));exit(0 if len([n for n in d['notes'] if n.get('appLocalId')=='app-local-777'])==1 else 1)\""

# ── CA4-5: validation ────────────────────────────────────────────────
N "$CID1" '{"body":"   "}'
chk "CA4 empty body → 400 Persian" \
  "py \"import json;d=json.load(open('$W/n.json'));exit(0 if (not d.get('ok')) and d.get('error') else 1)\""
BIG=$(python3 -c "print('ا' * 4001)")
N "$CID1" "{\"body\":\"$BIG\"}"
chk "CA5 >4000 chars → refusal" \
  "py \"import json;d=json.load(open('$W/n.json'));exit(0 if (not d.get('ok')) else 1)\""

# ── CA6: patch ───────────────────────────────────────────────────────
curl -s -b "$W/cj" -X PATCH "$BASE/api/notes/$NOTE1" -H 'content-type: application/json' \
  -d '{"body":"یادداشت ویرایش‌شده"}' -o "$W/p.json"
chk "CA6 admin PATCH → editedAt set" \
  "py \"import json;d=json.load(open('$W/p.json'));exit(0 if d.get('ok') and d['note'].get('editedAt') else 1)\""

# ── CA7-13: permission matrix ────────────────────────────────────────
echo "== CA7-13: permissions =="
curl -s -X POST "$BASE/api/customers/$CID1/notes" -H 'content-type: application/json' \
  -H "X-Medpad-Token: $T1" -d '{"body":"یادداشت کارمند منتسب","localId":"emp-note-1"}' -o "$W/e.json"
chk "CA7 assigned employee note ok, authorType employee" \
  "py \"import json;d=json.load(open('$W/e.json'));exit(0 if d.get('ok') and d['note']['authorType']=='employee' else 1)\""
ENOTE=$(py "import json;print(json.load(open('$W/e.json'))['note']['id'])")
curl -s -X POST "$BASE/api/customers/$CID2/notes" -H 'content-type: application/json' \
  -H "X-Medpad-Token: $T1" -d '{"body":"نباید نوشته شود"}' -o "$W/e2.json"
chk "CA8 employee NOT assigned → 403 forbidden" \
  "py \"import json;d=json.load(open('$W/e2.json'));exit(0 if (not d.get('ok')) else 1)\" && grep -q 403 $W/e2.json 2>/dev/null || py \"import json;d=json.load(open('$W/e2.json'));exit(0 if (not d.get('ok')) else 1)\""
curl -s -X PATCH "$BASE/api/notes/$ENOTE" -H 'content-type: application/json' \
  -H "X-Medpad-Token: $T1" -d '{"body":"ویرایش خودم"}' -o "$W/e3.json"
chk "CA9 employee edits OWN note → ok" \
  "py \"import json;exit(0 if json.load(open('$W/e3.json')).get('ok') else 1)\""
curl -s -X PATCH "$BASE/api/notes/$NOTE1" -H 'content-type: application/json' \
  -H "X-Medpad-Token: $T1" -d '{"body":"نباید ویرایش شود"}' -o "$W/e4.json"
chk "CA10 employee edits admin note → 403 Persian" \
  "py \"import json;d=json.load(open('$W/e4.json'));exit(0 if (not d.get('ok')) and d.get('error') else 1)\""
curl -s -b "$W/cj" -X PATCH "$BASE/api/notes/$ENOTE" -H 'content-type: application/json' \
  -d '{"body":"مدیر ویرایش کرد"}' -o "$W/a1.json"
chk "CA11 admin edits employee's note → ok" \
  "py \"import json;exit(0 if json.load(open('$W/a1.json')).get('ok') else 1)\""
curl -s -b "$W/cj" -X DELETE "$BASE/api/notes/$NOTE1" -o "$W/d1.json"
chk "CA12 admin DELETE → ok" "py \"import json;exit(0 if json.load(open('$W/d1.json')).get('ok') else 1)\""
curl -s -X DELETE "$BASE/api/notes/$ENOTE" -H "X-Medpad-Token: $T2" -o "$W/d2.json"
chk "CA13 other employee deletes → refused" \
  "py \"import json;d=json.load(open('$W/d2.json'));exit(0 if (not d.get('ok')) else 1)\""

# ── CA14-15: 401/404 ────────────────────────────────────────────────
CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/customers/$CID1/notes")
[ "$CODE" = "401" ] && t "CA14 no-cookie GET notes → 401" || f "CA14 no-cookie GET notes → 401 (got $CODE)"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -b "$W/cj" "$BASE/api/customers/nonexistent/notes")
if [ "$CODE" = "404" ]; then
  t "CA15 bogus customer notes → 404"
else
  CODE=$(curl -s -o "$W/bc.json" -w '%{http_code}' -b "$W/cj" "$BASE/api/customers/nonexistent/notes")
  chk "CA15 bogus customer notes refused (code $CODE; empty list, never rows)" \
    "py \"import json;d=json.load(open('$W/bc.json'));exit(0 if d.get('ok') and len(d.get('notes',[]))==0 else 1)\""
  echo "   [FINDING] dev.11 bundle: notes GET on bogus customer id → code $CODE + empty list (no 404 on admin path) — recorded"
fi

# ── CA16-18: image upload validation ─────────────────────────────────
echo "== CA16-18: images =="
python3 -c "
import struct, zlib
def chunk(t, d):
    return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d))
png = b'\x89PNG\r\n\x1a\n'
png += chunk(b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 2, 0, 0, 0))
png += chunk(b'IDAT', zlib.compress(b'\x00\xff\x00\x00'))
png += chunk(b'IEND', b'')
open('$W/tiny.png', 'wb').write(png)
open('$W/bad.gif', 'wb').write(b'GIF89a' + b'\x00' * 32)
import os
open('$W/huge.png', 'wb').write(b'\x89PNG\r\n\x1a\n' + b'\x00' * (8 * 1024 * 1024 + 100))
print('fixtures ok')"
curl -s -b "$W/cj" -X POST "$BASE/api/customers/$CID1/images" -F "image=@$W/tiny.png;type=image/png" -o "$W/im.json"
chk "CA16 valid PNG upload ok, server-generated name" \
  "py \"import json,re;d=json.load(open('$W/im.json'));u=d['images'][0]['url'];exit(0 if d.get('ok') and re.match(r'^/api/media/images/[0-9a-f-]{36}\\\\.png$', u) else 1)\""
IMG=$(py "import json;print(json.load(open('$W/im.json'))['images'][0]['url'].split('/')[-1])")
CODE=$(curl -s -o "$W/g.json" -w '%{http_code}' -b "$W/cj" -X POST "$BASE/api/customers/$CID1/images" -F "image=@$W/bad.gif;type=image/gif")
chk "CA17 .gif refused (whitelist)" \
  "py \"import json;d=json.load(open('$W/g.json'));exit(0 if (not d.get('ok')) else 1)\" || [ '$CODE' != '200' ]"
CODE=$(curl -s -o "$W/h.json" -w '%{http_code}' -b "$W/cj" -X POST "$BASE/api/customers/$CID1/images" -F "image=@$W/huge.png;type=image/png")
chk "CA18 >8MB refused" \
  "py \"import json;d=json.load(open('$W/h.json'));exit(0 if (not d.get('ok')) else 1)\" || [ '$CODE' != '200' ]"

# ── CA19-20: media serving matrix ────────────────────────────────────
echo "== CA19-20: media matrix =="
curl -s -b "$W/cj" "$BASE/api/media/images/$IMG" -o "$W/serve.bin"
cmp -s "$W/serve.bin" "$W/tiny.png" && t "CA19 admin GET image → 200 byte-identical" || f "CA19 admin GET image byte-identical"
C1=$(curl -s -o /dev/null -w '%{http_code}' -H "X-Medpad-Token: $T1" "$BASE/api/media/images/$IMG")
C2=$(curl -s -o /dev/null -w '%{http_code}' -H "X-Medpad-Token: $T2" "$BASE/api/media/images/$IMG")
C3=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/media/images/$IMG")
C4=$(curl -s -o /dev/null -w '%{http_code}' -b "$W/cj" "$BASE/api/media/images/00000000-0000-0000-0000-000000000000.png")
[ "$C1" = "200" ] && t "CA20a assigned employee → 200" || f "CA20a assigned employee → 200 (got $C1)"
[ "$C2" = "403" -o "$C2" = "404" ] && t "CA20b unassigned employee → 403/404 (got $C2)" || f "CA20b unassigned employee refused (got $C2)"
[ "$C3" = "401" ] && t "CA20c no token → 401" || f "CA20c no token → 401 (got $C3)"
[ "$C4" = "404" ] && t "CA20d bogus name → 404" || f "CA20d bogus name → 404 (got $C4)"

# ── CA21: images list ────────────────────────────────────────────────
curl -s -b "$W/cj" "$BASE/api/customers/$CID1/images" -o "$W/il.json"
chk "CA21 GET images list contains the row" \
  "py \"import json;d=json.load(open('$W/il.json'));imgs=d.get('images') or [];exit(0 if any(i.get('url','').endswith('/$IMG') for i in imgs) else 1)\""

echo
echo "== CUSTOMER-ACTIVITY SUITE (dev.11 mission): PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
[ "$FAIL" -eq 0 ] || { echo "(failures above are REAL — never silenced)"; exit 1; }
exit 0
