#!/usr/bin/env bash
# test-holoo-discovery-safety.sh — the negative/positive SAFETY suite for
# test-holoo-discovery.sh's safe-workdir mechanism (Task 75.1, correction 3).
#
# The v1 script did `rm -rf $W` unquoted on an env-controllable path; v2
# rebuilt the whole workdir mechanism (unique mktemp -d + ownership marker +
# override validation + scoped trap + full quoting). This suite LOCKS that
# mechanism with the five mandatory scenarios from the Task 75.1 audit
# (docs/HOLOO-LIVE-API-DISCOVERY-AUDIT-fa.md §۲, finding 3):
#
#   S1  a FULL successful run with a SPACE inside HL_DISC_WORK (the exact
#       word-splitting case the v1 `rm -rf $W` bug would have destroyed)
#       + its own unique workdir cleaned up afterwards
#   S2  all FIVE unsafe overrides rejected — empty / relative / '/' / $HOME /
#       an existing FILE — each: exit 2 + an explicit rejection message +
#       NOTHING created (no workdir, no residue anywhere)
#   S3  a pre-existing dir WITH CONTENT inside the override parent survives
#       BOTH a successful run (S1's run) AND an early-failure run (S4's)
#   S4  a broken package (no install.mjs): the run aborts with exit 1 + an
#       abort message + the parent stays healthy + the failed run's workdir
#       is KEPT and carries the .thldisc-owned marker (inside the override
#       parent — no fallback) + the mock port is freed by the abort
#   S5  a normal run with NO override: exit 0 + green inside + the default
#       /tmp parent + the unique workdir fully removed afterwards
#
# The suite includes TWO full discovery executions (S1 and S5) — everything
# runs on 127.0.0.1 against local mocks with synthetic data only; no real
# Holoo connection is ever made. Exit codes: 0 = all 32 checks green,
# 1 = at least one failure.
#
# Run:  bash test-holoo-discovery-safety.sh [PKG_DIR]
set -u
PASS=0; FAIL=0
t() { echo "[PASS] $1"; PASS=$((PASS+1)); }
f() { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }

PKG="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PKG="$(cd "$PKG" 2>/dev/null && pwd)" || { echo "PKG_DIR not found"; exit 1; }
DISC="$PKG/audit-tests/test-holoo-discovery.sh"
[ -f "$DISC" ] || { echo "discovery suite not found: $DISC"; exit 1; }

SW="$(mktemp -d /tmp/thlsafety.XXXXXXXX)" || { echo "mktemp failed"; exit 1; }
cleanup_safety() { rc=$?; if [ "$rc" -eq 0 ]; then rm -rf "$SW"; else echo "== kept safety workdir: $SW ==" >&2; fi; }
trap cleanup_safety EXIT

MOCK_PORT=8413   # must match the discovery suite's common-mock port

# ══════════════════════════════════════════════════════════════ S1 + S3a ══
echo "== S1: full run with a SPACE inside HL_DISC_WORK =="
PARENT1="$SW/parent with space"   # a SPACE inside the override
PRECIOUS1="$PARENT1/precious-data"
mkdir -p "$PRECIOUS1"
echo "keep me (S1/S3a)" > "$PRECIOUS1/marker.txt"

HL_DISC_WORK="$PARENT1" bash "$DISC" "$PKG" > "$SW/s1.out" 2>&1
RC1=$?
if [ "$RC1" -eq 0 ]; then t "S1 full run with a SPACE in HL_DISC_WORK exits 0 (fresh install + boot + 36 checks)"; else f "S1 full run with a SPACE in HL_DISC_WORK exits 0 (got rc=$RC1)"; fi
if grep -q 'PASS=36 FAIL=0' "$SW/s1.out"; then t "S1 the discovery suite itself is green inside (PASS=36 FAIL=0)"; else f "S1 the discovery suite itself is green inside (see $SW/s1.out)"; fi
if [ -z "$(ls -d "$PARENT1"/thldisc.* 2>/dev/null)" ]; then t "S1 cleanup removed its own unique workdir (no thldisc.* left inside the space-parent)"; else f "S1 cleanup removed its own unique workdir (residue left in the space-parent)"; fi

echo "== S3a: pre-existing content survives the SUCCESSFUL run =="
if [ -d "$PRECIOUS1" ]; then t "S3a pre-existing content dir survived the successful run (dir)"; else f "S3a pre-existing content dir survived the successful run (dir)"; fi
if grep -q 'keep me (S1/S3a)' "$PRECIOUS1/marker.txt" 2>/dev/null; then t "S3a pre-existing content survived the successful run (file intact)"; else f "S3a pre-existing content survived the successful run (file intact)"; fi

# ═══════════════════════════════════════════════════════════════════ S2 ══
echo "== S2: the five unsafe overrides are rejected (exit 2 + message + nothing created) =="
# "nothing created" is verified as a DELTA (before/after snapshot of every
# location a rejected invocation could have created work in) — an earlier
# failed run's intentionally-KEPT workdir must not be mistaken for residue.
s2_snapshot() {
  { ls -d /tmp/thldisc.* "$HOME"/thldisc.* /thldisc.* "$SW"/rel-parent 2>/dev/null; } | sort
}
s2_run() { # $1=case name  $2=override value — captures rc + the nothing-created delta
  local before
  before="$(s2_snapshot)"
  ( cd "$SW" && HL_DISC_WORK="$2" bash "$DISC" "$PKG" > "$SW/s2-$1.out" 2>&1 )
  eval "RC_$1=\$?"
  if [ "$(s2_snapshot)" = "$before" ]; then eval "CREATED_$1=no"; else eval "CREATED_$1=yes"; fi
}

s2_run empty ''
s2_run relative 'rel-parent/thldisc-target'
s2_run root '/'
s2_run home "$HOME"
touch "$SW/an-existing-file"
s2_run file "$SW/an-existing-file"

for c in empty relative root home file; do
  eval "rc=\$RC_$c"
  if [ "$rc" = '2' ]; then t "S2 case '$c': rejected with exit 2"; else f "S2 case '$c': rejected with exit 2 (got rc=$rc)"; fi
  if grep -q 'HL_DISC_WORK REJECTED' "$SW/s2-$c.out"; then t "S2 case '$c': explicit rejection message printed"; else f "S2 case '$c': explicit rejection message printed"; fi
done
# per-case "nothing created" evidence (delta against the pre-invocation snapshot)
if [ "${CREATED_empty:-yes}" = 'no' ]; then t "S2 case 'empty': nothing created (no new thldisc.* anywhere)"; else f "S2 case 'empty': nothing created (no new thldisc.* anywhere)"; fi
if [ "${CREATED_relative:-yes}" = 'no' ] && [ ! -e "$SW/rel-parent" ]; then t "S2 case 'relative': nothing created (no rel-parent in CWD, no new thldisc.*)"; else f "S2 case 'relative': nothing created (no rel-parent in CWD, no new thldisc.*)"; fi
if [ "${CREATED_root:-yes}" = 'no' ]; then t "S2 case 'root': nothing created (no new /thldisc.*)"; else f "S2 case 'root': nothing created (no new /thldisc.*)"; fi
if [ "${CREATED_home:-yes}" = 'no' ]; then t "S2 case 'home': nothing created (no new \$HOME/thldisc.*)"; else f "S2 case 'home': nothing created (no new \$HOME/thldisc.*)"; fi
if [ "${CREATED_file:-yes}" = 'no' ] && [ -f "$SW/an-existing-file" ]; then t "S2 case 'file': the existing file untouched (still a regular file, nothing created)"; else f "S2 case 'file': the existing file untouched (still a regular file, nothing created)"; fi

# ════════════════════════════════════════════════════ S4 (broken pkg) ══
echo "== S4: broken package (no install.mjs) aborts safely =="
BROKEN="$SW/broken-pkg"
mkdir -p "$BROKEN/audit-tests" "$BROKEN/docs"
cp -r "$PKG/app" "$BROKEN/app"
cp "$PKG/docs/HOLOO-LIVE-API-DISCOVERY.md" "$BROKEN/docs/"
cp "$PKG/audit-tests/holoo-mock.mjs" "$PKG/audit-tests/holoo-disc-mock.mjs" "$BROKEN/audit-tests/"
# deliberately NO install.mjs — this is the broken package

PARENT2="$SW/parent-two"
PRECIOUS2="$PARENT2/precious-data"
mkdir -p "$PRECIOUS2"
echo "keep me (S3b/S4)" > "$PRECIOUS2/marker.txt"

HL_DISC_WORK="$PARENT2" bash "$DISC" "$BROKEN" > "$SW/s4.out" 2>&1
RC4=$?
if [ "$RC4" -eq 1 ]; then t "S4 broken package aborts with exit 1 (early install failure)"; else f "S4 broken package aborts with exit 1 (got rc=$RC4)"; fi
if grep -q 'install failed' "$SW/s4.out"; then t "S4 abort message printed (install failed — aborting)"; else f "S4 abort message printed (install failed — aborting)"; fi
KEPT="$(ls -d "$PARENT2"/thldisc.* 2>/dev/null | head -1)"
if [ -n "$KEPT" ]; then t "S4 the failed run's workdir is KEPT (not deleted on failure)"; else f "S4 the failed run's workdir is KEPT (not deleted on failure)"; fi
if [ -n "$KEPT" ] && [ -f "$KEPT/.thldisc-owned" ]; then t "S4 the kept workdir carries the .thldisc-owned ownership marker"; else f "S4 the kept workdir carries the .thldisc-owned ownership marker"; fi
if [ -n "$KEPT" ]; then t "S4 the kept workdir is INSIDE the override parent (override honored, no /tmp fallback)"; else f "S4 the kept workdir is INSIDE the override parent (override honored, no /tmp fallback)"; fi
if ! curl -s --max-time 3 -o /dev/null "http://127.0.0.1:$MOCK_PORT/TncHoloo/api/Customer" 2>/dev/null; then t "S4 the mock port was freed by the abort (connection refused)"; else f "S4 the mock port was freed by the abort (connection refused)"; fi

echo "== S3b: pre-existing content survives the EARLY-FAILURE run =="
if [ -d "$PRECIOUS2" ]; then t "S3b pre-existing content dir survived the early-failure run (dir)"; else f "S3b pre-existing content dir survived the early-failure run (dir)"; fi
if grep -q 'keep me (S3b/S4)' "$PRECIOUS2/marker.txt" 2>/dev/null; then t "S3b pre-existing content survived the early-failure run (file intact)"; else f "S3b pre-existing content survived the early-failure run (file intact)"; fi

# ═══════════════════════════════════════════════════════════════════ S5 ══
echo "== S5: normal run without any override =="
bash "$DISC" "$PKG" > "$SW/s5.out" 2>&1
RC5=$?
if [ "$RC5" -eq 0 ]; then t "S5 normal run (no override) exits 0"; else f "S5 normal run (no override) exits 0 (got rc=$RC5)"; fi
if grep -q 'PASS=36 FAIL=0' "$SW/s5.out"; then t "S5 the discovery suite is green inside (PASS=36 FAIL=0)"; else f "S5 the discovery suite is green inside (see $SW/s5.out)"; fi
WLINE="$(grep -m1 'WORKDIR:' "$SW/s5.out" | sed 's/^== WORKDIR: //;s/ ==$//')"
if [ -n "$WLINE" ] && [ "${WLINE#/tmp/thldisc.}" != "$WLINE" ]; then t "S5 the default /tmp parent was used (unique mktemp dir, no fixed path)"; else f "S5 the default /tmp parent was used (got: '$WLINE')"; fi
if [ -n "$WLINE" ] && [ ! -e "$WLINE" ]; then t "S5 the unique workdir was fully removed after success"; else f "S5 the unique workdir was fully removed after success (still exists: '$WLINE')"; fi

echo
echo "== RESULT: PASS=$PASS FAIL=$FAIL =="
[ "$FAIL" = '0' ]
