#!/usr/bin/env bash
# test-customer-search-ui-browser.sh — Phase 15.7.1, audit 1.1 + 1.5:
# the customer search UI in a REAL browser (Playwright/headless Chromium
# — the same pattern as test-panel-bell-ui.sh).
#
# Proves the audit-1.1 fix (duplicate-request double loop) with REQUEST
# COUNTING — the one proof that only works in a real browser:
#   CS1  customers tab mounts → EXACTLY ONE /api/customers/search request
#        (the pre-fix code fired the same search TWICE: instantly + again
#        300 ms later; the 900 ms observation window covers both)
#   CS2  typing a query → ONE debounced request (300 ms) + the single
#        matching row RENDERS (real render evidence, not just the API)
#   CS3  a multi-page query → page 1 request; «صفحهٔ بعدی» → ONE instant
#        page-2 request (server-side pagination through the real UI)
#   CS4  the plans tab mounts with NO customer-search request; clicking
#        the shared CustomerSearchPicker (the new-visit customer filter)
#        fires EXACTLY ONE search (the pre-fix picker open fired TWO)
#   CS5  typing in the picker → ONE debounced request + results render in
#        the dropdown
#   CS6  the WHOLE session makes ZERO requests to the bare /api/customers
#        full-list route (the phase 15.7 ban, now browser-proven)
#
# Deterministic: fresh non-interactive install; curl + python3 + sqlite3
# seeds; Playwright headless Chromium (SKIPPED loudly, not silently, when
# no browser is available — an honest skip, never a false pass).
# Run:  bash test-customer-search-ui-browser.sh [PKG_DIR]
#       P157UI_WORK=<dir> overrides the work directory.
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2"; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="${P157UI_WORK:-/tmp/medpad-p157ui}"
rm -rf "$W"; mkdir -p "$W"
[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="
echo "== WORKDIR: $W =="

PANEL_PORT=3401; RT_PORT=3402; BASE="http://127.0.0.1:$PANEL_PORT"
ADMIN_USER="admin"; ADMIN_PASS='P157UIpass123!'
DB="$W/inst/panel/db/custom.db"

cleanup() {
  (cd "$W/inst" 2>/dev/null && node server-manager.mjs stop --quiet > /dev/null 2>&1) || true
}
trap cleanup EXIT

# ── P0: install + boot + login + seed ─────────────────────────────
echo "== P0: fresh install + boot + seed =="
(cd "$PKG" && node install.mjs --non-interactive --target local --dir "$W/inst" \
   --port $PANEL_PORT --rt-port $RT_PORT \
   --admin-user "$ADMIN_USER" --admin-pass "$ADMIN_PASS" > "$W/install.log" 2>&1)
chk "P0 install exit 0 (medpad-config.json)" "[ -f $W/inst/medpad-config.json ]"
if [ ! -f "$W/inst/medpad-config.json" ]; then
  echo "install failed — aborting"; tail -20 "$W/install.log"; exit 1
fi
(cd "$W/inst" && node server-manager.mjs start --no-open > "$W/boot.log" 2>&1)
for i in $(seq 1 40); do curl -s -o /dev/null "$BASE/" && break; sleep 1; done
chk "P0 panel up" "curl -s -o /dev/null -w '%{http_code}' $BASE/ | grep -q 200"
curl -s -c "$W/cj" -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"$ADMIN_USER\",\"password\":\"$ADMIN_PASS\"}" -o "$W/admin-login.json"
chk "P0 admin login (API)" "grep -q '\"ok\":true' $W/admin-login.json"

# seed: 80 customers — رضا رستگار + مرکز بهداشت + 78 «مشتری مصنوعی N»
# (default pageSize 50 → 2 pages; the two NAMED rows get NEWER timestamps so
# they render on page 1 under the default createdAt-desc sort)
py "
import sqlite3, time
c = sqlite3.connect('$DB')
now = int(time.time() * 1000)
rows = [('ui-a1', 'رضا رستگار', now + 86400000), ('ui-a2', 'مرکز بهداشت شماره یک', now + 86399000)] + \
       [('ui-s%03d' % i, 'مشتری مصنوعی %d' % i, now) for i in range(78)]
for n, (cid, name, ts) in enumerate(rows):
    c.execute('''INSERT INTO Customer (id, name, type, phone, address, city, lat, lng, radius, updatedAt, createdAt, active)
                 VALUES (?,?, 'doctor', ?, 'آدرس مصنوعی','مشهد',36.29,59.60,150,?,?,1)''',
               (cid, name, '0912111%05d' % (n + 1), ts, ts))
c.commit()
print('seeded %d customers' % len(rows))
"
N_SEED=$(py "import sqlite3;print(sqlite3.connect('$DB').execute('SELECT COUNT(*) FROM Customer').fetchone()[0])")
chk "P0 seed 80 customers (a failed seed must FAIL loudly, never pass silently)" "[ '$N_SEED' = '80' ]"
[ "$N_SEED" = '80' ] || { echo 'seed failed — aborting'; exit 1; }

# ── CS1..CS6: the browser session ────────────────────────────────
if python3 -c "from playwright.sync_api import sync_playwright" 2>/dev/null; then
  cat > "$W/p157ui_browser.py" <<'PYBROWSER'
import json, sys, time
from playwright.sync_api import sync_playwright

BASE, W, PASSWORD = sys.argv[1:4]
out = {"errors": []}

def step(name, fn):
    try:
        out[name] = fn()
    except Exception as e:
        out["errors"].append(f"{name}: {e!r}")
        out[name] = None

with sync_playwright() as p:
    try:
        browser = p.chromium.launch(headless=True)
    except Exception as e:
        out["skip"] = f"chromium launch failed: {e!r}"
        json.dump(out, open(f"{W}/browser.json", "w"), ensure_ascii=False, indent=1)
        print(out["skip"]); sys.exit(0)

    page = browser.new_page()
    page.set_default_timeout(20000)

    # JS errors land in out["errors"] (diagnostics — a failing step must
    # never pass silently)
    page.on("pageerror", lambda e: out["errors"].append(f"pageerror: {e!r}"))

    # ── the request counters (the audit-1.1 evidence) ──
    t0 = time.time()
    search_requests = []      # /api/customers/search WITHOUT unassigned=1
    full_list_requests = []   # the BARE /api/customers list route (banned)
    def on_request(req):
        u = req.url
        if "/api/customers/search" in u and "unassigned" not in u:
            search_requests.append((round(time.time() - t0, 2), u))
        elif u.rstrip("/").endswith("/api/customers") or "/api/customers?" in u:
            full_list_requests.append((round(time.time() - t0, 2), u))
    page.on("request", on_request)

    # login
    page.goto(BASE + "/", wait_until="domcontentloaded")
    page.fill("#u", "admin")
    page.fill("#p", PASSWORD)
    page.click("button[type=submit]")
    page.wait_for_selector('button[title="تنظیمات"]')  # dashboard ready

    def settle(expect, window=1.2, timeout=10.0):
        """event-based wait: hold until `expect` search requests arrived
        (no fixed sleeps), then keep the window open and return the FINAL
        count — an extra (duplicate) request inside the window is caught."""
        deadline = time.time() + timeout
        while time.time() < deadline and len(search_requests) < expect:
            page.wait_for_timeout(50)
        got = len(search_requests)
        if got < expect:
            return got
        hold_until = time.time() + window
        while time.time() < hold_until:
            page.wait_for_timeout(50)
        return len(search_requests)

    def hold_still(window=0.8):
        """assert NOTHING fires for a window (mount adds no request)."""
        stop = time.time() + window
        while time.time() < stop:
            page.wait_for_timeout(50)
        return len(search_requests)

    # CS1: customers tab mounts → exactly ONE search request
    page.evaluate("location.hash = '#tab=customers'")
    page.wait_for_function("() => document.body.innerText.includes('رضا رستگار')", timeout=15000)  # results rendered
    step("cs1_search_count", lambda: settle(1))          # +1.2s duplicate window (pre-fix fired at +300ms)
    step("cs1_row_rendered", lambda: True)

    # CS2: type a single-match query → ONE debounced request + render
    page.fill('input[placeholder^="جستجو در نام و نام خانوادگی"]', "رستگ")
    step("cs2_search_count", lambda: settle(2))
    step("cs2_row_rendered", lambda: page.wait_for_function("() => document.body.innerText.includes('رضا رستگار')", timeout=15000) is not None)

    # CS3: a multi-page query → page 1; next-page → ONE instant request
    page.fill('input[placeholder^="جستجو در نام و نام خانوادگی"]', "مصنوعی")
    step("cs3_p1_count", lambda: settle(3))
    page.locator('button:has-text("صفحهٔ بعدی")').click()
    step("cs3_p2_count", lambda: settle(4))

    # CS4: plans tab — no search on mount; the shared picker (inside the
    # «فیلتر مشتری…» dialog) opens with the dialog's AUTOFOCUS → ONE request
    page.evaluate("location.hash = '#tab=plans'")
    page.wait_for_selector('button:has-text("فیلتر مشتری")')
    step("cs4_plans_mount_count", lambda: hold_still())   # tab mount must add NOTHING
    page.locator('button:has-text("فیلتر مشتری")').click()      # opens the filter dialog
    page.wait_for_selector('input[placeholder*="همان جستجوی تب مشتریان"]')
    # the dialog AUTOFOCUSES the picker input → onFocus → open → ONE search
    step("cs4_picker_open_count", lambda: settle(5))      # +1.2s duplicate window (pre-fix fired TWO)
    page.locator('input[placeholder*="همان جستجوی تب مشتریان"]').click()
    step("cs4_click_open_count", lambda: hold_still())     # already open — adds NOTHING

    # CS5: type in the picker → ONE debounced request + results in dropdown
    page.fill('input[placeholder*="همان جستجوی تب مشتریان"]', "رست")
    step("cs5_picker_typed_count", lambda: settle(6))
    step("cs5_dropdown_result", lambda: page.wait_for_function("() => document.body.innerText.includes('رضا رستگار')", timeout=15000) is not None)

    # CS6: the whole session never fetched the bare full-list route
    step("cs6_full_list_requests", lambda: len(full_list_requests))

    # diagnostics: the full request timeline (URLs + seconds)
    out["search_timeline"] = [f"{t}s {u}" for t, u in search_requests]
    out["search_urls"] = [u for _, u in search_requests]

    # visual evidence for the report
    page.screenshot(path=f"{W}/cs-final.png")
    browser.close()

json.dump(out, open(f"{W}/browser.json", "w"), ensure_ascii=False, indent=1)
PYBROWSER

  python3 "$W/p157ui_browser.py" "$BASE" "$W" "$ADMIN_PASS" > "$W/browser-stdout.log" 2>&1
  chk "browser session ran (browser.json produced)" "[ -s $W/browser.json ]"

  # map the browser evidence to suite checks
  J() { py "import json,sys;d=json.load(open('$W/browser.json'));print(d.get('$1'))"; }
  chk "CS1 customers-tab mount fires EXACTLY ONE search (audit 1.1 — was two)" \
    "[ \"\$(J cs1_search_count)\" = '1' ]"
  chk "CS1 the matching row RENDERS in the real browser" \
    "[ \"\$(J cs1_row_rendered)\" = 'True' ]"
  chk "CS2 typing fires ONE debounced search (+1 total)" \
    "[ \"\$(J cs2_search_count)\" = '2' ]"
  chk "CS2 the single match renders" \
    "[ \"\$(J cs2_row_rendered)\" = 'True' ]"
  chk "CS3 multi-page query page-1 = ONE request" \
    "[ \"\$(J cs3_p1_count)\" = '3' ]"
  chk "CS3 «صفحهٔ بعدی» page-2 = ONE instant request" \
    "[ \"\$(J cs3_p2_count)\" = '4' ]"
  chk "CS4 plans-tab mount adds NO customer-search request" \
    "[ \"\$(J cs4_plans_mount_count)\" = '4' ]"
  chk "CS4 the dialog's autofocused picker fires EXACTLY ONE search (audit 1.1 — was two)" \
    "[ \"\$(J cs4_picker_open_count)\" = '5' ]"
  chk "CS4 clicking the already-open picker adds NOTHING" \
    "[ \"\$(J cs4_click_open_count)\" = '5' ]"
  chk "CS5 typing in the picker = ONE debounced request" \
    "[ \"\$(J cs5_picker_typed_count)\" = '6' ]"
  chk "CS5 the picker dropdown RENDERS the result" \
    "[ \"\$(J cs5_dropdown_result)\" = 'True' ]"
  chk "CS6 ZERO bare /api/customers full-list requests the whole session" \
    "[ \"\$(J cs6_full_list_requests)\" = '0' ]"
  ERRS=$(py "import json;d=json.load(open('$W/browser.json'));print(len(d.get('errors',[])))")
  chk "browser steps produced no errors" "[ '$ERRS' = '0' ]"
  [ "$ERRS" != "0" ] && py "import json;print(json.load(open('$W/browser.json')).get('errors'))"
else
  s "playwright not available — the REAL-BROWSER suite (audit 1.1/1.5) not run"
  s "install python playwright + chromium to run CS1..CS6 (an honest skip, never a silent pass)"
fi

echo ""
echo "== PHASE 15.7.1 BROWSER UI SUITE: PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
if [ "$FAIL" -gt 0 ]; then exit 1; fi
