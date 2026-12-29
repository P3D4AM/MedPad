#!/usr/bin/env bash
# test-customer-search18-browser.sh — Phase 18 (v1.9.16-dev.13 / Task 86):
# the customer-search UX + the standalone results page in a REAL browser
# (Playwright/headless Chromium — the same pattern as the 15.7.1 UI suite).
#
# Proves the mission §2/§4/§5 behaviors with REQUEST COUNTING + DOM
# evidence + measured timings:
#   UX1  typing fires ONE debounced request ≤ ~250 ms after the keystroke
#        (150 ms debounce + margin) — the search starts from the FIRST
#        typed character
#   UX2  while the new page loads, the PREVIOUS results stay rendered
#        (no blanking) — the dimmed-while-loading contract
#   UX3  typing over a pending request: only the FINAL query fires (the
#        debounce coalesces; an outdated response can never overwrite)
#   UX4  Enter with a query → the standalone /search page opens: query
#        echo + total count + the page-1 rows rendered
#   UX5  /search pagination: صفحهٔ بعدی → ONE instant page-2 request
#   UX6  /search sorting: the sort select re-requests with sort=name
#   UX7  a row on /search opens the customer profile (same dialog)
#   UX8  بازگشت → the customers tab with the SAME query + results + the
#        shared sessionStorage state intact (no second keystroke needed)
#   UX9  Enter with an EMPTY query NEVER navigates
#   UX10 type-to-render time measured and reported (mission §5 evidence)
#   UX11 ZERO bare /api/customers full-list requests the whole session
#
# Deterministic: fresh non-interactive install; curl + python3 + sqlite3
# seeds; Playwright headless Chromium (SKIPPED loudly, not silently, when
# no browser is available — an honest skip, never a false pass).
# Run:  bash test-customer-search18-browser.sh [PKG_DIR]
set -u
PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="${P18UI_WORK:-$(mktemp -d "${TMPDIR:-/tmp}/medpad-p18ui.XXXXXXXX")}"
rm -rf "$W"; mkdir -p "$W"
[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
echo "== PKG: $PKG =="; echo "== WORKDIR: $W =="

PANEL_PORT=3421; RT_PORT=3422; BASE="http://127.0.0.1:$PANEL_PORT"
ADMIN_USER="admin"; ADMIN_PASS='P18UIpass123!'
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
# the panel serves BEFORE the boot migrations complete (observed in the
# 18 suite) — poll the DB until the norm layer is installed
for _ in $(seq 1 40); do
  n=$(py "import sqlite3;print(len(sqlite3.connect('$DB').execute('SELECT name FROM sqlite_master WHERE type=\"trigger\" AND name LIKE \"%_norm_%\"').fetchall()))" 2>/dev/null || echo 0)
  [ "$n" = "4" ] && break; sleep 1
done
chk "P0 the phase18 layer installed at boot" "[ '$n' = '4' ]"
curl -s -c "$W/cj" -X POST $BASE/api/login -H 'content-type: application/json' \
  -d "{\"username\":\"$ADMIN_USER\",\"password\":\"$ADMIN_PASS\"}" -o "$W/admin-login.json"
chk "P0 admin login (API)" "grep -q '\"ok\":true' $W/admin-login.json"

# seed: 80 customers — رضا رستگار + مرکز بهداشت + 78 «مشتری مصنوعی N»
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
chk "P0 seed 80 customers" "[ '$N_SEED' = '80' ]"
[ "$N_SEED" = '80' ] || { echo 'seed failed — aborting'; exit 1; }

# ── UX1..UX11: the browser session ─────────────────────────────────
if python3 -c "from playwright.sync_api import sync_playwright" 2>/dev/null; then
  cat > "$W/p18ui_browser.py" <<'PYBROWSER'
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
    page.on("pageerror", lambda e: out["errors"].append(f"pageerror: {e!r}"))

    t0 = time.time()
    search_requests = []      # /api/customers/search (all phases)
    full_list_requests = []   # the BARE /api/customers list route (banned)
    def on_request(req):
        u = req.url
        ts = round((time.time() - t0) * 1000, 1)
        if "/api/customers/search" in u and "unassigned" not in u:
            search_requests.append((ts, u))
        elif u.rstrip("/").endswith("/api/customers") or "/api/customers?" in u:
            full_list_requests.append((ts, u))
    page.on("request", on_request)

    page.goto(BASE + "/", wait_until="domcontentloaded")
    page.fill("#u", "admin")
    page.fill("#p", PASSWORD)
    page.click("button[type=submit]")
    page.wait_for_selector('button[title="تنظیمات"]')

    def settle(expect, window=1.0, timeout=12.0):
        deadline = time.time() + timeout
        while time.time() < deadline and len(search_requests) < expect:
            page.wait_for_timeout(25)
        got = len(search_requests)
        if got < expect:
            return got
        hold_until = time.time() + window
        while time.time() < hold_until:
            page.wait_for_timeout(25)
        return len(search_requests)

    def count():
        return len(search_requests)

    # ── mount the customers tab (one request) ──
    page.evaluate("location.hash = '#tab=customers'")
    page.wait_for_function("() => document.body.innerText.includes('رضا رستگار')", timeout=15000)
    step("mount_count", lambda: settle(1))

    # ── UX1: debounce timing — type ONE char-set and measure keystroke→request ──
    def type_to_request():
        before = len(search_requests)
        ts0 = time.time()
        page.fill('input[placeholder^="جستجو در نام و نام خانوادگی"]', "رستگ")
        deadline = time.time() + 3.0
        while time.time() < deadline and len(search_requests) <= before:
            page.wait_for_timeout(10)
        ms = (time.time() - ts0) * 1000.0
        return round(ms, 1)
    step("ux1_debounce_ms", type_to_request)
    step("ux1_request_count", lambda: settle(2))

    # ── UX2: previous results stay while the next page loads ──
    def keep_old_results():
        # the CURRENT results (رستگ) are rendered; a slow new query is on
        # its way — the old row must STILL be in the DOM right now
        page.fill('input[placeholder^="جستجو در نام و نام خانوادگی"]', "مصنوعی")
        page.wait_for_timeout(30)   # mid-flight (before the new response)
        return page.locator('div[data-testid="cust-row"]').count() > 0
    step("ux2_old_results_kept", keep_old_results)
    # all 80 seeded rows carry address 'آدرس مصنوعی' → the page-1 (newest
    # first) contains the two named rows + مصنوعی rows ≥ ۲۸
    step("ux2_new_results", lambda: page.wait_for_function("() => document.body.innerText.includes('مشتری مصنوعی 7')", timeout=15000) is not None)
    step("ux2_request_count", lambda: settle(3))

    # ── UX3: overwrite protection — type over a pending request ──
    def overwrite_protection():
        before = len(search_requests)
        # type then QUICKLY extend the same word (within the 150ms window)
        page.fill('input[placeholder^="جستجو در نام و نام خانوادگی"]', "")
        page.type('input[placeholder^="جستجو در نام و نام خانوادگی"]', "مرک", delay=20)
        page.wait_for_timeout(60)
        page.type('input[placeholder^="جستجو در نام و نام خانوادگی"]', "ز بهداشت", delay=20)
        page.wait_for_timeout(900)   # past the debounce + response
        return len(search_requests) - before
    step("ux3_requests_for_coalesced_typing", overwrite_protection)
    step("ux3_final_results", lambda: page.wait_for_function("() => document.body.innerText.includes('مرکز بهداشت شماره یک')", timeout=15000) is not None)

    # ── UX4: Enter opens the standalone results page ──
    def enter_opens_search():
        page.fill('input[placeholder^="جستجو در نام و نام خانوادگی"]', "مصنوعی")
        page.wait_for_timeout(900)  # let the tab's own search settle
        page.press('input[placeholder^="جستجو در نام و نام خانوادگی"]', "Enter")
        page.wait_for_url("**/search", timeout=8000)
        return page.url
    step("ux4_url", enter_opens_search)
    step("ux4_page_marker", lambda: page.wait_for_selector('[data-testid="search-results-page"]', timeout=8000) is not None)
    step("ux4_query_echo", lambda: page.wait_for_function("() => document.body.innerText.includes('مصنوعی')", timeout=8000) is not None)
    step("ux4_rows", lambda: page.wait_for_selector('[data-testid="search-results-row"]', timeout=8000) is not None)
    # Phase 19: the default fields are now name+lastName, so 'مصنوعی'
    # matches the 78 name-matching rows (the 2 named rows match only by
    # ADDRESS — not searched by default anymore) → 'از ۷۸'
    step("ux4_total", lambda: page.wait_for_function("() => document.body.innerText.includes('از ۷۸')", timeout=8000) is not None)

    # ── UX5: pagination on /search — one instant page-2 request ──
    def page2():
        before = len(search_requests)
        page.locator('[data-testid="search-results-page-next"]').click()
        page.wait_for_timeout(900)
        urls = [u for _, u in search_requests[before:]]
        return all("page=2" in u for u in urls), len(urls)
    step("ux5_page2", page2)

    # ── UX6: sorting on /search re-requests with the sort key ──
    def resort():
        before = len(search_requests)
        page.select_option('select[aria-label="مرتب‌سازی"]', 'name:asc')
        page.wait_for_timeout(900)
        urls = [u for _, u in search_requests[before:]]
        return ("sort=name" in " ".join(urls)), len(urls)
    step("ux6_sort", resort)

    # ── UX7: a row opens the profile (the full-width PROFILE MODE,
    # the same component the tab uses — not a dialog) ──
    def profile_open():
        page.locator('[data-testid="search-results-row"]').first.click()
        page.wait_for_function("() => document.body.innerText.includes('مجموع خرید')", timeout=10000)
        return True
    step("ux7_profile_opened", profile_open)
    def profile_close():
        page.locator('[data-testid="search-results-profile-back"]').click()
        page.wait_for_selector('[data-testid="search-results-row"]', timeout=8000)
        return True
    step("ux7_profile_closed", profile_close)

    # ── UX8: back → the customers tab with the SAME query + results ──
    def back_restores_tab():
        page.locator('[data-testid="search-results-back"]').click()
        page.wait_for_url("**/#tab=customers", timeout=8000)
        page.wait_for_selector('[data-testid="cust-search-input"]', timeout=8000)
        # the restored view carries the /search state (sort=name, page=2) —
        # wait for the restored PAGE's rows (any content), not a fixed name
        page.wait_for_selector('[data-testid="cust-row"]', timeout=15000)
        page.wait_for_timeout(600)
        return page.input_value('[data-testid="cust-search-input"]')
    step("ux8_restored_query", back_restores_tab)
    def restored_view_marker():
        # the restored page + the shared state's query round-tripped
        pager = page.locator('[data-testid="cust-pages-label"]').inner_text() if page.locator('[data-testid="cust-pages-label"]').count() else ""
        return pager, page.locator('[data-testid="cust-row"]').count() > 0
    step("ux8_restored_rows", restored_view_marker)
    def state_key():
        v = page.evaluate("() => sessionStorage.getItem('medpad.custSearchState.v1')")
        return v is not None and 'مصنوعی' in v
    step("ux8_shared_state_key", state_key)

    # ── UX9: Enter with an EMPTY query never navigates ──
    def empty_enter():
        page.fill('[data-testid="cust-search-input"]', "")
        page.wait_for_timeout(400)
        page.press('[data-testid="cust-search-input"]', "Enter")
        page.wait_for_timeout(700)
        return page.url
    step("ux9_empty_enter_url", empty_enter)

    # ── UX10: type-to-render (keystroke → row visible) on the TAB ──
    def type_to_render():
        # first move the view to a query whose rows do NOT contain the
        # measurement target (so the final wait measures a REAL render)
        page.fill('[data-testid="cust-search-input"]', "مرکز")
        page.wait_for_function("() => document.body.innerText.includes('مرکز بهداشت')", timeout=10000)
        page.wait_for_timeout(500)
        ts0 = time.time()
        page.fill('[data-testid="cust-search-input"]', "رست")
        page.wait_for_function("() => document.body.innerText.includes('رضا رستگار')", timeout=10000)
        return round((time.time() - ts0) * 1000, 1)
    step("ux10_type_to_render_ms", type_to_render)

    # ── UX11: zero bare full-list requests ──
    step("ux11_full_list_requests", lambda: len(full_list_requests))

    out["search_urls"] = [u for _, u in search_requests]
    json.dump(out, open(f"{W}/browser.json", "w"), ensure_ascii=False, indent=1)
    browser.close()

json.dump({}, open(f"{W}/browser-done.json", "w"))
print("browser session finished")
PYBROWSER
  python3 "$W/p18ui_browser.py" "$BASE" "$W" "$ADMIN_PASS"
  B="$W/browser.json"
  [ -f "$B" ] && py "
import json
d = json.load(open('$B'))
print('browser.json keys:', sorted(d.keys()))
print('errors:', d.get('errors'))
" || echo "no browser.json (chromium unavailable?)"

  # ── the assertions on the browser evidence ──
  chk "UX1 typing → ONE request fired within 350 ms (150 ms debounce + margin)" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux1_debounce_ms') is not None and d['ux1_debounce_ms'] <= 350 else 1)\""
  chk "UX1 exactly one request for the typed query" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux1_request_count')==2 else 1)\""
  chk "UX2 previous results stay rendered while the next page loads" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux2_old_results_kept') else 1)\""
  chk "UX2 the new results render" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux2_new_results') else 1)\""
  chk "UX3 typing over a pending request fires only ONE coalesced request" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux3_requests_for_coalesced_typing')==1 else 1)\""
  chk "UX3 the FINAL query's results are shown (no outdated overwrite)" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux3_final_results') else 1)\""
  chk "UX4 Enter opens the standalone /search page" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux4_url') and '/search' in d['ux4_url'] else 1)\""
  chk "UX4 the page marker + rows render" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux4_page_marker') and d.get('ux4_rows') else 1)\""
  chk "UX4 the total count is displayed" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux4_total') else 1)\""
  chk "UX5 page-2 click = ONE instant server-side page request" \
    "py \"import json;d=json.load(open('$B'));v=d.get('ux5_page2') or [False,0];exit(0 if v[0] and v[1]==1 else 1)\""
  chk "UX6 the sort select re-requests with sort=name" \
    "py \"import json;d=json.load(open('$B'));v=d.get('ux6_sort') or [False,0];exit(0 if v[0] and v[1]>=1 else 1)\""
  chk "UX7 a row opens the customer profile (the tab's PROFILE MODE) and بازگشت به نتایج closes it" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux7_profile_opened') and d.get('ux7_profile_closed') else 1)\""
  chk "UX8 بازگشت → the customers tab restores the SAME query" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux8_restored_query')=='مصنوعی' else 1)\""
  chk "UX8 the restored tab renders rows from the restored state (page/sort carried)" \
    "py \"import json;d=json.load(open('$B'));v=d.get('ux8_restored_rows');exit(0 if v and v[1] and 'صفحهٔ' in v[0] else 1)\""
  chk "UX8 the shared sessionStorage state carries the query" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux8_shared_state_key') else 1)\""
  chk "UX9 Enter with an EMPTY query stays on the panel (no /search)" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux9_empty_enter_url') and '/search' not in d['ux9_empty_enter_url'] else 1)\""
  chk "UX10 type-to-render measured (≤ 800 ms hard ceiling; the number is reported)" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux10_type_to_render_ms') is not None and d['ux10_type_to_render_ms'] <= 800 else 1)\""
  chk "UX11 ZERO bare /api/customers full-list requests the whole session" \
    "py \"import json;d=json.load(open('$B'));exit(0 if d.get('ux11_full_list_requests')==0 else 1)\""
  chk "browser steps produced no JS errors" \
    "py \"import json;d=json.load(open('$B'));exit(0 if not d.get('errors') else 1)\""

  # report the measured timings (mission §5 evidence)
  py "
import json
d = json.load(open('$B'))
print('   [measured] debounce keystroke→request: %s ms (target 150)' % d.get('ux1_debounce_ms'))
print('   [measured] type-to-render on the tab:  %s ms (goal 200–300)' % d.get('ux10_type_to_render_ms'))
"
else
  s "Playwright/chromium not available in this environment (honest skip — never a false pass)"
fi

echo ""
echo "== PHASE 18 BROWSER UX SUITE: PASS=$PASS FAIL=$FAIL SKIP=$SKIP =="
[ "$FAIL" = 0 ] || exit 1
exit 0
