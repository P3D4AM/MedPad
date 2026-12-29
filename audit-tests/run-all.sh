#!/usr/bin/env bash
# run-all.sh — run EVERY MedPad audit/security test suite in one command.
#
# Usage:
#   bash audit-tests/run-all.sh            # phase-0 suites vs repo root + full v1.9.12 suite
#   bash audit-tests/run-all.sh <pkgDir>   # phase-0 suites vs <pkgDir>  + full suite vs <pkgDir>
#
# Suites:
#   test-process-safety.mjs    ownership heuristics + never-kill-foreign (live)
#   test-wizard-security.mjs   browser-origin hardening of the installer wizard
#   test-realtime-security.mjs fail-closed auth + /emit limits + socket handshake
#   test-v1912.sh              the full phase 3-7 install/boot/login/CF suite
#   test-functional-core.sh    phase 1 / task 1 functional core (auth, checkin
#                              idempotency, offline clientAt, ACLs, isolation)
#   test-remediation.sh        phase 1 / task 2 remediation suite (G-1..G-6:
#                              assignment enforcement, token expiry/revocation,
#                              admin logout auth, employee lifecycle, audio
#                              authorization, GPS validation)
#   test-p156-workdir-safety.sh phase 15.6.1 audit fix 1 — the safe
#                              work-directory handling of the phase-15.6
#                              suite (mktemp + validated P156_WORK +
#                              marker-owned cleanup; nothing foreign touched)
#   test-p1561-upgrade.sh       phase 15.6.1 task 5 — dev.8 → current
#                              in-place upgrade preserves settings,
#                              holoo.key, data and the durable incremental
#                              checkpoints (first post-upgrade run uses them)
#   test-holoo-phase17.sh       phase 17 (Task 85) — the GetCustPay root-
#                              cause suite: the 24 mandated scenarios on the
#                              real installed bundle vs the explicit mock
#
# NOTE: test-process-safety.mjs always imports services.mjs from the REPO
# (../services.mjs relative to this folder); the pkgDir argument applies to
# the wizard/realtime suites and to test-v1912.sh / test-functional-core.sh.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
PKG="${1:-}"
RC=0

echo "==== [1/13] process safety ===="
node "$HERE/test-process-safety.mjs" || RC=1
echo "==== [2/13] wizard security ===="
node "$HERE/test-wizard-security.mjs" ${PKG:+"$PKG"} || RC=1
echo "==== [3/13] realtime security ===="
node "$HERE/test-realtime-security.mjs" ${PKG:+"$PKG"} || RC=1
echo "==== [4/13] full v1.9.12 suite ===="
bash "$HERE/test-v1912.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [5/13] functional core (phase 1 / task 1) ===="
bash "$HERE/test-functional-core.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [6/13] remediation (phase 1 / task 2) ===="
bash "$HERE/test-remediation.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [7/13] mission 12 (Nov 2026) ===="
bash "$HERE/test-mission12.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [8/13] customer 360 (phase 1) ===="
bash "$HERE/test-customer360.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [9/13] settings center (phase 4) ===="
bash "$HERE/test-settings-center.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [10/13] p156 workdir safety (phase 15.6.1 audit fix 1) ===="
bash "$HERE/test-p156-workdir-safety.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [11/13] p1561 dev.8→current upgrade preservation (phase 15.6.1 task 5) ===="
bash "$HERE/test-p1561-upgrade.sh" ${PKG:+"$PKG"} || RC=1

echo "==== [12/16] customer search 15.7.1 audit fixes ===="
bash "$HERE/test-customer-search1571.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [13/16] customer search UI in real browser (15.7.1 audit 1.1/1.5; honest SKIP without playwright) ===="
bash "$HERE/test-customer-search-ui-browser.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [14/16] dev.11 backup & restore console (Task 84 rebuild) ===="
bash "$HERE/test-backup-restore.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [15/16] dev.11 customer notes/images G-1 matrix (Task 84 rebuild) ===="
bash "$HERE/test-customer-activity.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [16/16] dev.11 app-side advanced search backend (Task 84 rebuild) ===="
bash "$HERE/test-app-search.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [17/20] phase 17 GetCustPay root-cause (Task 85 / v1.9.16-dev.12) ===="
bash "$HERE/test-holoo-phase17.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [18/20] phase 18 stored norm-column layer + fast/legacy engine (Task 86 / v1.9.16-dev.13) ===="
bash "$HERE/test-customer-search18.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [19/20] phase 18 customer-search UX + standalone results page in a real browser (Task 86) ===="
bash "$HERE/test-customer-search18-browser.sh" ${PKG:+"$PKG"} || RC=1
echo "==== [20/20] phase 19 six-mission battery — mirror search, group planning, photos, plans search, full-name chain (Task 87 / v1.9.16-dev.14) ===="
bash "$HERE/test-dev14.sh" ${PKG:+"$PKG"} || RC=1

echo ""
if [ "$RC" = "0" ]; then echo "ALL-SUITES-PASS"; else echo "SOME-SUITES-FAILED"; fi
exit $RC
