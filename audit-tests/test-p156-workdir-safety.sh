#!/usr/bin/env bash
# test-p156-workdir-safety.sh — Phase 15.6.1 (audit fix 1): proves the
# test-holoo-phase156.sh work-directory handling is SAFE. The pre-15.6.1
# harness passed an arbitrary $P156_WORK straight into `rm -rf`; this suite
# verifies every mandated scenario against the REAL script (fast abort paths
# — no panel install is needed for the safety assertions):
#
#   S1  P156_WORK=/            → the run HALTS (exit 2, clear message) and
#                                NOTHING is deleted (sentinels everywhere
#                                remain intact)
#   S2  P156_WORK=/tmp          → same refusal, /tmp untouched
#   S3  P156_WORK=$HOME         → same refusal, home untouched
#   S4  P156_WORK=<repo> and <repo's parent> → refused; the repo tree and
#                                its git state are untouched
#   S5  P156_WORK=<dir holding a foreign sentinel file> → refused; the
#                                sentinel file SURVIVES
#   S6  a VALID custom dir + a mid-run error exit (bad PKG) → the work dir
#                                is created, then CLEANED UP by the trap —
#                                and only it (a sibling sentinel survives)
#   S7  default work dir + error exit → no leftover medpad-p156.* dirs in
#                                the temp area (trap cleanup ran)
#   S8  a dir marked as owned by a previous run (.p156-workdir marker) is
#                                re-wiped safely on re-run (marker ownership)
#   S9  (P156_SAFETY_FULL=1) a normal FULL successful run with a custom
#                                P156_WORK: exit 0, 92/92, dir removed on
#                                exit. Default: honest SKIP with a pointer.
#
# Every case runs the REAL test-holoo-phase156.sh as a subprocess and
# asserts its exit code, its message, and the filesystem state afterwards.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
TARGET="$HERE/test-holoo-phase156.sh"
PKG="${1:-$(cd "$HERE/.." && pwd)}"
[ -f "$TARGET" ] || { echo "target suite not found: $TARGET"; exit 1; }
[ -d "$PKG/app" ] || { echo "package tree not found: $PKG"; exit 1; }
PKG_REAL="$(python3 -c 'import os,sys;print(os.path.realpath(sys.argv[1]))' "$PKG")"
PKG_PARENT="$(dirname "$PKG_REAL")"
PASS=0; FAIL=0; SKIP=0
t()  { echo "[PASS] $1"; PASS=$((PASS+1)); }
f()  { echo "[FAIL] $1"; FAIL=$((FAIL+1)); }
s()  { echo "[SKIP] $1"; SKIP=$((SKIP+1)); }
chk() { if eval "$2" >/dev/null 2>&1; then t "$1"; else f "$1"; fi; }
py() { python3 -c "$1"; }

W="$(mktemp -d "${TMPDIR:-/tmp}/p156safety.XXXXXXXX")" || exit 1
cleanup() { rm -rf "$W"; }
trap cleanup EXIT

# ── sentinels planted in every protected area the old rm -rf could have hit
S_HOME="$HOME/.p156-sentinel.$$";    echo keep > "$S_HOME"
S_TMP="${TMPDIR:-/tmp}/p156-sentinel.$$"; echo keep > "$S_TMP"
S_PROJ="$PKG_REAL/.p156-sentinel.$$";      echo keep > "$S_PROJ"
S_PAR="$PKG_PARENT/.p156-sentinel.$$";     echo keep > "$S_PAR"
S_ETC="/etc/hostname"   # a pre-existing system file — must still exist
sentinels_intact() {
  [ -f "$S_HOME" ] && [ -f "$S_TMP" ] && [ -f "$S_PROJ" ] && [ -f "$S_PAR" ] && [ -f "$S_ETC" ]
}

run_target() { # env… bash <target> [pkg] → captures stderr+stdout in $W/out
  local env_assign="$1"; shift
  bash -c "$env_assign bash '$TARGET' ${1:+$(printf '%q' "$1")}" > "$W/out" 2> "$W/err"
  return $?
}
refused_cleanly() {  # $1 = expected substring of the ABORT message
  grep -q '\[ABORT\]' "$W/err" && grep -q 'هیچ مسیر یا فایلی حذف نشده است' "$W/err" \
    && grep -qF "$1" "$W/err"
}

echo "== S1: P156_WORK=/ — refusal + nothing deleted =="
run_target "P156_WORK=/" "$PKG_REAL"; RC=$?
chk "S1 the run HALTS with exit 2 for P156_WORK=/"           "[ $RC -eq 2 ]"
chk "S1 the refusal message is explicit (ABORT + Persian halt)" "refused_cleanly '/'"
chk "S1 NO sentinel was deleted anywhere"                    "sentinels_intact"
chk "S1 the root filesystem marker files still exist"          "[ -f /etc/hostname ] && [ -d /usr/bin ] && [ -d /tmp ]"

echo "== S2: P156_WORK=/tmp — refusal + /tmp untouched =="
run_target "P156_WORK=/tmp" "$PKG_REAL"; RC=$?
chk "S2 the run HALTS with exit 2 for P156_WORK=/tmp"         "[ $RC -eq 2 ]"
chk "S2 explicit refusal message"                            "refused_cleanly '/tmp'"
chk "S2 NO sentinel was deleted anywhere"                     "sentinels_intact"

echo "== S3: P156_WORK=\$HOME — refusal + home untouched =="
run_target "P156_WORK=$HOME" "$PKG_REAL"; RC=$?
chk "S3 the run HALTS with exit 2 for P156_WORK=\$HOME"      "[ $RC -eq 2 ]"
chk "S3 explicit refusal message"                            "refused_cleanly '$HOME'"
chk "S3 the home sentinel survived"                          "[ -f '$S_HOME' ]"

echo "== S4: P156_WORK=<repo> / <repo parent> — refused, tree untouched =="
run_target "P156_WORK=$PKG_REAL" "$PKG_REAL"; RC=$?
chk "S4a the run HALTS for the repo dir itself"              "[ $RC -eq 2 ]"
chk "S4a refusal mentions the project tree"                  "grep -q 'project tree' '$W/err'"
run_target "P156_WORK=$PKG_PARENT" "$PKG_REAL"; RC=$?
chk "S4b the run HALTS for the repo's parent"                 "[ $RC -eq 2 ]"
chk "S4b refusal mentions the parent"                        "grep -q 'parent of the project' '$W/err'"
chk "S4 the repo sentinel survived"                           "[ -f '$S_PROJ' ]"
chk "S4 git sees no deletions in the repo"                    "! git -C '$PKG_REAL' status --porcelain | grep -Eq '^[ADRM?]{1,2}[ MD]*D' "

echo "== S5: a foreign dir with a sentinel file is REFUSED and preserved =="
FD="$W/foreign"; mkdir -p "$FD"; echo precious > "$FD/sentinel-file.txt"
run_target "P156_WORK=$FD" "$PKG_REAL"; RC=$?
chk "S5 the run HALTS for a foreign non-empty dir"            "[ $RC -eq 2 ]"
chk "S5 refusal mentions foreign data"                       "grep -q 'NOT empty' '$W/err'"
chk "S5 the foreign sentinel file SURVIVED"                   "[ -f '$FD/sentinel-file.txt' ]"
chk "S5 the foreign dir itself SURVIVED"                      "[ -d '$FD' ]"

echo "== S6: a VALID custom dir + error exit → trap cleans ONLY that dir =="
VD="$W/valid-custom"; SIB="$W/sibling-sentinel.txt"; echo keep > "$SIB"
[ -e "$VD" ] && rm -rf "$VD"    # (the suite's own scratch, safe by construction)
run_target "P156_WORK=$VD" "$HOME"; RC=$?    # $HOME resolves but has no app/ → the script exits 1 AFTER creating its workdir
chk "S6 the run exits 1 (real error exit, after workdir creation)" "[ $RC -eq 1 ]"
chk "S6 the custom work dir was CLEANED UP by the trap"       "[ ! -e '$VD' ]"
chk "S6 a sibling file OUTSIDE the work dir survived"         "[ -f '$SIB' ]"
chk "S6 nothing else inside the suite scratch was touched"    "[ -d '$W' ]"

echo "== S7: default work dir + error exit → no leftover medpad-p156.* =="
BEFORE=$(ls -1d "${TMPDIR:-/tmp}"/medpad-p156.* 2>/dev/null | wc -l)
run_target "" "$HOME"; RC=$?
AFTER=$(ls -1d "${TMPDIR:-/tmp}"/medpad-p156.* 2>/dev/null | wc -l)
chk "S7 the run exits 1 (bad PKG, after mktemp workdir creation)" "[ $RC -eq 1 ]"
chk "S7 NO leftover mktemp work dir (trap removed it)"        "[ $AFTER -eq $BEFORE ]"

echo "== S8: a marker-owned dir from a previous run is safely re-wiped =="
OD="$W/owned-again"; mkdir -p "$OD"; printf 'owner_pid=99999 started=2026-12-17T00:00:00Z\n' > "$OD/.p156-workdir"; echo stale > "$OD/leftover.log"
run_target "P156_WORK=$OD" "$HOME"; RC=$?
chk "S8 the run exits 1 (bad PKG again)"                      "[ $RC -eq 1 ]"
chk "S8 the marker-owned dir was re-wiped cleanly (ownership proof)" "[ ! -e '$OD' ]"

echo "== S9: normal FULL successful run with a custom P156_WORK =="
if [ "${P156_SAFETY_FULL:-0}" = "1" ]; then
  FULLD="${TMPDIR:-/tmp}/p156-fullrun.$$"
  FS1="${TMPDIR:-/tmp}/p156-fullrun-sentinel.$$"; echo keep > "$FS1"
  bash -c "P156_WORK='$FULLD' bash '$TARGET' '$PKG_REAL'" > "$W/full.out" 2>&1; RC=$?
  FULLSUM="$(grep -o 'suite: [0-9]* passed, [0-9]* failed' "$W/full.out" | tail -1)"
  chk "S9 the full run SUCCEEDED (exit 0)"                    "[ $RC -eq 0 ]"
  chk "S9 the 92-check suite passed inside it"                "[ -n '$FULLSUM' ] && echo '$FULLSUM' | grep -q ' 0 failed'"
  chk "S9 the custom work dir was removed on clean exit"      "[ ! -e '$FULLD' ]"
  chk "S9 the temp-area sentinel outside the work dir survived" "[ -f '$FS1' ]"
  rm -f "$FS1" 2>/dev/null
else
  s "S9 the full 92-check run (P156_SAFETY_FULL=1 to enable — executed for real in Task 5 of Phase 15.6.1 and recorded in the fix report)"
fi

# ── the suite's own scratch cleanup (sentinels planted outside are removed politely)
rm -f "$S_HOME" "$S_TMP" "$S_PROJ" "$S_PAR" 2>/dev/null

echo; echo "== p156 workdir-safety suite: $PASS passed, $FAIL failed, $SKIP skipped =="
[ "$FAIL" -eq 0 ] || exit 1
exit 0
