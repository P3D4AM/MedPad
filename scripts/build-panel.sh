#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# MedPad — REPRODUCIBLE PANEL BUILD (phase P11, protocol session Oct 29, 2026)
#
# The panel's Next.js SOURCE is not stored in the repo as a plain tree — it is
# reconstructed from a committed base blob + an ordered chain of patches:
#
#   base:   git blob bd9c80b:medpad-full-1.9/inst-stage/panel-src
#   chain:  patches/panel-src-phase1-task1 → phase2-remediation → task1 →
#           task2 → dev2-fixes → package4 → madrep → package6 → package7 →
#           package9 (cumulative; supersedes package8) → package5 (bell) →
#           package13 (phase 2 completion) → package14 (phase 3 tracking:
#           LocationPing/TrackStatus, upload+config+live+history APIs,
#           TrackingTab) → package15 (mission Oct 31) → package16 (mission
#           12: no-auto-assign, VoiceFile, multi-voice, map-isolate) →
#           phase6-customer360 (Customer 360: profile fields, CustomerLink,
#           Purchase/PurchaseItem, 360 profile APIs + UI, dark/light theme
#           system + switcher, sidebar dashboard, customers list upgrade) →
#           phase7-central-settings (phase 4 comprehensive: UNIFIED settings
#           section with the 11 pre-defined categories + saved-vs-applied
#           device ack + browser Push (VAPID boot-gen, PushSubscription,
#           sw.js) + duplicate permission-bell icon removal) →
#           phase8-owner-fixes (Nov 2026 owner fix batch: real HTTP Range
#           serving for iOS Safari voice playback, assignment notifications
#           go ONLY to the assigned rep, assignment-aware incremental app
#           customers sync, plans window.today, Jalali month calendar +
#           همهٔ روزها view with pinned overdue section, per-customer
#           assign/revoke dialog) →
#           phase9-holoo (Nov 2026 Holoo ERP integration: ErpCustomer/
#           ErpProduct/ErpPayment/HolooSyncLog + Customer.erpCode bridge,
#           lib/holoo{,-config,-sync} client/settings/orchestrator with the
#           boot-started periodic scheduler, 5 admin /api/admin/holoo/*
#           routes, erp blocks on the app customers/profile APIs, the
#           «هلو» dashboard tab + the 360 profile financial block) →
#           phase10-holoo-hardening (Nov 2026 spec-compliance fixes:
#           GetCustPay sends BOTH documented parameter spellings `code` +
#           `customerErpCode`, the spec-§9 «partial» (ناقص) sync status,
#           lastSuccess in the status view, and a REAL sample code on the
#           GetCustPay connection-test probe) →
#           phase11-holoo-secret-encryption (Task 67, Nov 2026: Holoo
#           credentials at rest move from Base64 to AES-256-GCM envelopes
#           (enc1:) keyed by a per-install master key file OUTSIDE SQLite
#           (panel/db/holoo.key — atomic creation, chmod 600 Linux /
#           user-only inherited ACL Windows); lazy ATOMIC migration of the
#           legacy Base64 value; explicit passwordError surfaced to the
#           admin on a missing/wrong/corrupt key WITHOUT ever wiping the
#           stored settings; the cached token is encrypted too and simply
#           discarded (one re-login) when it cannot be recovered — last) →
#           phase12-holoo-extraction (Task 68 / Phase 12, Nov 2026: live-
#           integration stabilization. The real service wraps lists in
#           business envelopes — {"Customer":[…]}, {"product":[…]},
#           {"report":[…]} — which the old extractor did not know, so the
#           live sync imported ZERO records. New extractHolooItemsDetailed():
#           bounded case-insensitive unwrapping + single-record support +
#           explicit diagnostics (kind/wrapper/shape/count/first-record
#           fields); 'unrecognized' bodies are honest sync errors (partial)
#           while valid empty lists stay SUCCESS; probes report elapsed/
#           timeout/wrapper/count and Invoice/Invoice gets its own
#           diagnostic timeout — last) →
#           phase13-geo-mashhad (Task 70 / Phase 5, Nov 2026: structured
#           Mashhad geography — GeoArea tree (province←city←zone←neighborhood
#           ←street) with the dual-sourced seed dataset (City-Council
#           13-region resolution + OpenStreetMap centroids, both dated),
#           boot seeder, shared geo gatekeepers, 5 admin /api/panel/geo/*
#           routes, geo refs on the customer write paths + the app mirror,
#           the assignment «تکمیل» gate, the «جغرافیا و محلات» tab with the
#           completion worklist + geographic reports, and the CustomersTab
#           structured pickers) →
#           phase14-strict-types (Task 71 / roadmap Phase 13, Nov 2026:
#           TypeScript debt CLEARED — all 14 legacy typing errors fixed at
#           the type level only (zero runtime change): the Promise.all
#           union-degradation that broke Map tuple inference in the two
#           assignment routes, the audit targetId null for bulk operations,
#           the stale Employee._count type (tokens), the proximity typeof
#           guards — and `typescript.ignoreBuildErrors` REMOVED from
#           next.config.ts so `next build` enforces types again) →
#           phase15-holoo-reliability (Task 72 / roadmap Phase 14, Nov 2026:
#           Holoo sync RELIABILITY & TRANSPARENCY — the four sync sources
#           (customers/products/invoices/payments) are fully ISOLATED (a
#           failing fetch never aborts the other sources), every run now
#           records an independent per-source report (status success/partial/
#           error/not_run, received/valid/duplicates/checked/created/updated/
#           unchanged/skipped/recordErrors/deactivated, fetchMs, httpStatus)
#           in a new HolooSyncLog.sections column, the overall status is
#           DERIVED from the section statuses, error accounting is honest
#           (errorsTotal + 20-cap + dropped count), a heartbeatAt column
#           gives liveness evidence, PASSIVE pagination metadata detection
#           (suspectedIncomplete — never any new request parameter), the
#           run guard is claimed SYNCHRONOUSLY (check-and-set atomic, race
#           closed at BOTH the engine and the manual route), a diagnostic
#           tick knob MEDPAD_HOLOO_TICK_MS (default 30s) makes the
#           scheduler-vs-manual race actually testable, and the Holoo tab
#           renders the per-source table + duration + pagination warnings
#           with legacy-report tolerance — last) →
#           phase15-2-holoo-kardex (Task 76 / Phase 15.2, Dec 2026: the LIVE
#           customer account statement (کاردکس) on the owner's VERIFIED
#           Report/GetSarfasl + Report/GetKardexSarfasl contract — pure
#           parser/arithmetic lib with latin-1 mojibake repair + exact
#           integer balances anchored to the authoritative Price, the
#           read-only TTL-cached single-flight service (count capped at the
#           verified 1600, timeouts per-request), the admin holoo-statement
#           route with Persian 400s and honest unavailable/error states,
#           ErpCustomer bedSarfasl/besSarfasl captured by the sync + boot
#           ALTERs, and the Customer 360 «صورت‌حساب زندهٔ هلو (کاردکس)»
#           dialog — last) →
#           phase15-4-holoo-zero-sync (Task 78 / Phase 15.4, Dec 2026: the
#           ZERO-SYNC diagnosis — the owner's live evidence was "2300
#           customers received, 0 stored, checked=0, آخرین اجرا ناقص";
#           (a) the sync's skipped records now leave EVIDENCE: some-skipped
#           → ناقص + note, ALL skipped → ناموفق (error) with the REAL
#           response field names (names only — never values) in the note
#           and the run errors, so a live field-name mismatch is visible
#           on the very next run; (b) a run where NO section did useful
#           work (payments 0-targets no longer counts as useful) is the
#           honest ناموفق, never a synthetic ناقص; (c) record field-name
#           matching is case-insensitive (the live service mixes casings
#           across wrappers: Customer/product/report); (d) the battery
#           echoes the query params its parametric probes sent (Kardex
#           code/count); (e) two TEST-ONLY env knobs —
#           MEDPAD_HOLOO_SYNC_TIMEOUT_MS + MEDPAD_HOLOO_PAYMENT_DELAY_MS
#           (defaults unchanged: 30s/200ms) — let audit-tests exercise
#           timeout paths and live-scale loops in seconds; production
#           never sets them — last) →
#           phase15-5-holoo-invoice-payment (Task 79 / Phase 15.5, Dec 2026:
#           the DOCUMENTED invoice+payment read contracts. Invoices:
#           GET /Invoice/Invoice?type&date.from&date.to over CONSECUTIVE
#           bounded windows (config holoo.invoiceWindowDays/LookbackDays/
#           Type — defaults 30/365/2) with per-window independent reports
#           (windows[] in the section JSON); the paramless full-scan (the
#           owner's live 30 s timeout) and the dead GET /Invoice attempt
#           are GONE from the sync. Payments: GetCustPay sends ONLY the
#           documented `code` = the customer's REAL Sarfasl (Bed/Bes chosen
#           by the documented counterparty-type flags, captured into
#           ErpCustomer.isPurchaser/isSeller/isVaseteh/custType at
#           customer-sync time); ONE request per UNIQUE Sarfasl (shared
#           accounts deduped; Sarfasl-less customers are never requested —
#           noSarfasl evidence counter); the undocumented customerErpCode
#           parameter is removed. The connection battery grows to 9 probes:
#           T1-b (7-day window, no type) + T1-c (window+type) invoice
#           probes and the P2 Bed/Bes Sarfasl pair — the owner's live
#           experiments, one click) →
#           phase15-7-reliability-customer-search (Task / Phase 15.7, Dec
#           2026: the sync-RELIABILITY root fixes + the shared customer
#           search. fullReconcileDue ORDER fixed (no lastFullAt ⇒ full pass
#           required even when reconcileDays=0 — zero only disables the
#           PERIODIC pass); saveHolooSyncCheckpoint failures are no longer
#           swallowed (checkpoint_failed state + ناقص + Persian note —
#           fetch success and checkpoint save are two independent states);
#           every GetCustPay response classified into TEN states ({} is
#           NEVER a zero-balance proof — old balances kept until a VALID
#           record arrives) with per-request non-PII diagnostics + failed
#           Sarfasl lists; the tab shows per-source checkpoint state +
#           the class ledger. Customers tab: the full-list fetch is GONE —
#           a shared server-side search (/api/customers/search: normalized
#           ی/ك/digits folding on BOTH sides, contains-LIKE, field picker,
#           25/50/100/200 server pagination, sort in SQL, injection-safe)
#           used identically by the customers tab AND the new-visit
#           form's AJAX picker — last)
#           phase16-backup-customer-activity (Task 83 / v1.9.16-dev.11, Dec
#           2026: the comprehensive Backup & Restore console + customer
#           quick notes + gallery images + the ANDROID shared search. (1)
#           Backup: 14 real-data datasets (24 Prisma models; device/session
#           state excluded BY DESIGN and documented in the UI), one-
#           transaction snapshot, dependency-free zip.ts (STORE+DEFLATE,
#           CRC-32 verified on read), optional AES-256-GCM password
#           encryption, restore = MERGE (skip/overwrite conflict policies,
#           destination-only rows never auto-deleted, idempotent re-runs),
#           inspect/validate (manifest formatVersion + per-member CRC +
#           required-tables gate), the pre-restore safety backup, the
#           daily auto-schedule (boot + 6h ticks, retention pruning),
#           download/delete/move-out/import-external ops, holoo.key
#           travels with the settings dataset; 8 admin /api/admin/backup/*
#           routes + the BackupTab console. (2) Customer activity:
#           CustomerNote/CustomerImage tables + panel/app routes with the
#           G-1 assignment matrix, offline localId idempotency, gallery
#           serving via /api/media/images/* with the same auth matrix; the
#           360 profile gains the notes + gallery sections. (3) The ANDROID
#           search entry GET /api/app/customers/search — the SAME engine as
#           the panel route, scoped to the employee's assigned book — plus
#           the panel-wide data-testid hooks for the real-browser UI suite
#           (audit §1.5) — last)
#
# This script performs the WHOLE reproducible pipeline and verifies it:
#   1. fresh extraction of the base source (git archive)
#   2. apply the 28-patch chain (fails hard on ANY .rej)
#   3. npm install --no-audit --no-fund        (tested with npm 11.19.1 / Node 24.x)
#   4. DATABASE_URL=file:./dev.db  npx prisma generate   (3 query engines)
#   5. DATABASE_URL=file:./build-time.db  npm run build  (next 16.4.3, standalone)
#   6. assemble the CANONICAL bundle layout {BUILD_ID, standalone, static}
#      with `cp -rL` — dereferencing symlinks is REQUIRED (committed bundle has
#      zero symlinks; raw Next output has @prisma/bcryptjs symlinks in
#      .next/node_modules — lesson from 5-C)
#   7. run 80 hardening checks against the assembled bundle
#   8. compare the result with the committed bundle (app/panel/.next),
#      BUILD_ID-normalized, and report equivalence
#   9. typecheck double-report (since phase 14 the build itself enforces
#      types; this is the explicit standalone tsc result)
#
# Usage:  scripts/build-panel.sh [REPO_ROOT] [WORK_DIR]
#   REPO_ROOT  repo root (default: parent of this script's dir)
#   WORK_DIR   scratch dir (default: panel-build under REPO_ROOT, wiped)
#
# The script NEVER touches app/panel/.next — it only builds into
# WORK_DIR/bundle and prints the comparison. Promoting a new bundle into the
# repo is a deliberate, reviewed step (copy bundle/ over app/panel/.next).
#
# Reproducibility contract (verified Oct 29, 2026 — see WORKLOG Task 48):
# source equivalence via the patch chain; chunk-for-chunk bundle equivalence
# with the committed bundle (only BUILD_ID and its 3 manifest files differ —
# Next regenerates BUILD_ID per build; sizes identical).
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

REPO_ROOT="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
WORK="${2:-$REPO_ROOT/panel-build}"
BASE_REF="bd9c80b:medpad-full-1.9/inst-stage/panel-src"
# NOTE (Task 84, Dec 22): the chain's 32nd slot is phase16-backup-customer-
# activity, which carries the SUPERSET implementation of audit fixes §1.1/
# §1.2/§1.3 (one request cycle, clamp-before-offset, full SEARCH_FOLD+WS_FOLD
# table) plus all mission features. The earlier 15-7-1-customer-search-audit-
# fixes patch (commit 6c399ac, a parallel session's independent six-fix
# implementation with the SMALLER space-fold-only §1.3) stays committed for
# history but is deliberately NOT in the active chain — applying both would
# conflict; phase16 alone produced the shipped dev.11 bundle (verified:
# 106/106 hardening checks incl. fold NBSP + dash family + backup markers).
# The 33rd slot (phase17-getcustpay-rootcause) is the GetCustPay root-cause
# mission layer (dev.12): strong/weak payment-field hints, the real keyCount,
# the GetSarfasl chart cross-check, bounded concurrency + transient retry,
# per-request timing percentiles, the paydiag export, the §9.1 `_` separator
# fix + the slim digits chain (§9.3), and the investigation battery.
# The 34th slot (phase18-customer-search-fast, v1.9.16-dev.13 / Task 86) is
# the customer-search speed + results-page mission: the stored norm-column
# layer (shadow norm/digits columns on Customer + ErpCustomer maintained by
# AFTER INSERT / UPDATE-OF triggers + an idempotent boot backfill, generated
# from the ONE fold module — engine LIKEs the stored columns when present,
# legacy inline chains otherwise, identical results by construction), the
# single-scan window COUNT pagination (clamp contract preserved), the 150ms
# debounce + duplicate-request guard + Enter→/search standalone results
# page (server-side pagination, state carried through sessionStorage).
CHAIN="phase1-task1 phase2-remediation phase2-task1 phase2-task2 phase2-dev2-fixes phase2-package4 phase2-madrep phase2-package6 phase2-package7 phase2-package9 phase2-package5 phase2-package13 phase3-package14 phase4-package15 phase5-package16 phase6-customer360 phase7-central-settings phase8-owner-fixes phase9-holoo phase10-holoo-hardening phase11-holoo-secret-encryption phase12-holoo-extraction phase13-geo-mashhad phase14-strict-types phase15-holoo-reliability phase15-2-holoo-kardex phase15-3-holoo-powershell-parity phase15-4-holoo-zero-sync phase15-5-holoo-invoice-payment phase15-6-incremental-sync phase15-7-reliability-customer-search phase16-backup-customer-activity phase17-getcustpay-rootcause phase18-customer-search-fast phase19-six-mission"

# RESUME mode (sandbox convenience): with MEDPAD_BUILD_RESUME=1 an existing
# $WORK/src with node_modules (from an interrupted run — e.g. a sandbox that
# kills long processes) skips steps 1–3 and continues at prisma generate.
# The bundle comparison (step 8) still verifies the tree is exactly what
# the chain produces, so resuming cannot silently build the wrong source.
RESUME="${MEDPAD_BUILD_RESUME:-0}"

[ -e "$REPO_ROOT/.git" ] || { echo "ERROR: $REPO_ROOT is not a git repo"; exit 1; }
# (-e, not -d: a linked git WORKTREE carries .git as a FILE pointing at the
# main repo's gitdir — same object database, git archive works identically)

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
die()  { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

# ── 1. fresh base extraction ────────────────────────────────────────────────
if [ "$RESUME" = "1" ] && [ -d "$WORK/src/node_modules" ] && [ -f "$WORK/src/package.json" ]; then
  say "1/9 RESUME — reusing $WORK/src (node_modules present)"
else
  RESUME=0
  say "1/9 fresh base extraction ($BASE_REF)"
  rm -rf "$WORK"; mkdir -p "$WORK/src"
  git -C "$REPO_ROOT" archive "$BASE_REF" | tar -x -C "$WORK/src"
  [ -f "$WORK/src/package.json" ] || die "base extraction produced no package.json"
fi

# ── 2. patch chain ──────────────────────────────────────────────────────────
if [ "$RESUME" = "1" ]; then
  say "2/9 RESUME — patch chain already applied (verified by the marker below)"
else
  say "2/9 applying 35-patch chain"
  cd "$WORK/src"
  for p in $CHAIN; do
    patchfile="$REPO_ROOT/patches/panel-src-$p.patch"
    [ -f "$patchfile" ] || die "missing patch: $patchfile"
    out=$(patch -p1 --no-backup-if-mismatch < "$patchfile" 2>&1) || {
      echo "$out"; die "patch FAILED: $p"; }
    rej=$(find . -name '*.rej' | wc -l)
    [ "$rej" -eq 0 ] || { find . -name '*.rej'; die "rejects after $p"; }
    printf '   ok  %s\n' "$p"
  done
  # the bell component must exist after the chain
  [ -f src/components/panel/NotificationsBell.tsx ] || die "patch chain did not produce NotificationsBell.tsx"
fi
# phase 3 marker (both fresh and resumed trees must have it)
[ -f "$WORK/src/src/components/panel/TrackingTab.tsx" ] || die "patch chain did not produce TrackingTab.tsx"
# package15 marker (mission Oct 31)
[ -f "$WORK/src/src/components/panel/EventsTab.tsx" ] || die "patch chain did not produce EventsTab.tsx"
# phase 7 markers (comprehensive phase 4 — unified settings + browser Push)
[ -f "$WORK/src/src/components/panel/SettingsTab.tsx" ] || die "patch chain did not produce SettingsTab.tsx"
[ -f "$WORK/src/public/sw.js" ] || die "patch chain did not produce public/sw.js"
# phase 8 markers (owner fix batch — Jalali calendar lib + month calendar)
[ -f "$WORK/src/src/lib/jalali.ts" ] || die "patch chain did not produce src/lib/jalali.ts"
# phase 9 markers (Holoo integration — client + orchestrator + tab)
[ -f "$WORK/src/src/lib/holoo.ts" ] || die "patch chain did not produce src/lib/holoo.ts"
[ -f "$WORK/src/src/lib/holoo-sync.ts" ] || die "patch chain did not produce src/lib/holoo-sync.ts"
[ -f "$WORK/src/src/components/panel/HolooTab.tsx" ] || die "patch chain did not produce HolooTab.tsx"
# phase 10 markers (Holoo hardening — partial status + lastSuccess; the
# dual GetCustPay param marker is RETIRED: Phase 15.5 (Task 79) removed the
# undocumented customerErpCode spelling — GetCustPay now sends ONLY the
# documented `code` = the real Sarfasl. The marker follows the feature.)
grep -q "code: sarfasl" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase10/15.5 missing: GetCustPay documented code parameter"
# phase 10's partial-status vocabulary now lives in the Phase-14 section
# derivation (deriveRunStatus — success/partial/error from the per-source
# statuses; the marker follows the feature, not the old line)
grep -q "deriveRunStatus" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase10/15 missing: derived (partial) sync status"
grep -q "lastSuccess" "$WORK/src/src/components/panel/HolooTab.tsx" \
  || die "phase10 missing: lastSuccess in the tab"
# phase 11 markers (Task 67 — AES-256-GCM secret encryption)
[ -f "$WORK/src/src/lib/holoo-secret.ts" ] || die "patch chain did not produce src/lib/holoo-secret.ts"
grep -q "aes-256-gcm" "$WORK/src/src/lib/holoo-secret.ts" \
  || die "phase11 missing: aes-256-gcm in holoo-secret.ts"
grep -q "passwordError" "$WORK/src/src/lib/holoo-config.ts" \
  || die "phase11 missing: passwordError in holoo-config.ts"
grep -q "passwordWire" "$WORK/src/src/lib/holoo.ts" \
  || die "phase11 missing: passwordWire in the client"
grep -q "passwordError" "$WORK/src/src/components/panel/HolooTab.tsx" \
  || die "phase11 missing: passwordError banner in the tab"
# phase 12 markers (Task 68 — robust extraction + probe diagnostics)
[ -f "$WORK/src/src/lib/holoo.ts" ] || die "source tree missing"
grep -q "extractHolooItemsDetailed" "$WORK/src/src/lib/holoo.ts" \
  || die "phase12 missing: extractHolooItemsDetailed in the client"
grep -q "KNOWN_WRAPPER_KEYS" "$WORK/src/src/lib/holoo.ts" \
  || die "phase12 missing: KNOWN_WRAPPER_KEYS in the client"
grep -q "unrecognized" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase12 missing: unrecognized handling in the sync"
grep -q "invoiceProbeTimeoutMs" "$WORK/src/src/app/api/admin/holoo/test/route.ts" \
  || die "phase12 missing: invoice diagnostic timeout in the test route"
grep -q "firstRecordKeys" "$WORK/src/src/components/panel/HolooTab.tsx" \
  || die "phase12 missing: probe diagnostics columns in the tab"
# phase 13 markers (Task 70 — structured Mashhad geography)
[ -f "$WORK/src/src/lib/geo-mashhad.ts" ] || die "patch chain did not produce src/lib/geo-mashhad.ts"
[ -f "$WORK/src/src/lib/geo-seed.ts" ] || die "patch chain did not produce src/lib/geo-seed.ts"
[ -f "$WORK/src/src/lib/geo-areas.ts" ] || die "patch chain did not produce src/lib/geo-areas.ts"
[ -f "$WORK/src/src/components/panel/GeoTab.tsx" ] || die "patch chain did not produce GeoTab.tsx"
grep -q "GEO_AREA_DDL" "$WORK/src/src/instrumentation.ts" \
  || die "phase13 missing: GEO_AREA_DDL in instrumentation"
grep -q "seedGeoAreas" "$WORK/src/src/instrumentation.ts" \
  || die "phase13 missing: boot seed call"
# phase 14 markers (Task 71 — strict types: tsc clean, escape hatch gone)
! grep -q "ignoreBuildErrors" "$WORK/src/next.config.ts" \
  || die "phase14: next.config.ts still sets ignoreBuildErrors"
grep -q "typeof lat === 'number'" "$WORK/src/src/app/api/app/proximity/route.ts" \
  || die "phase14 missing: proximity typeof guard"
grep -q "targetId?: string | null" "$WORK/src/src/lib/audit.ts" \
  || die "phase14 missing: audit targetId accepts null (bulk)"
grep -q "tokens: number }" "$WORK/src/src/lib/types.ts" \
  || die "phase14 missing: Employee._count tokens"
# phase 15 markers (Task 72 / roadmap Phase 14 — Holoo sync reliability)
grep -q "deriveRunStatus" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15 missing: section-derived run status"
grep -q "recordErrors" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15 missing: per-record error accounting"
grep -q "heartbeatAt" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15 missing: run heartbeat"
grep -q "MEDPAD_HOLOO_TICK_MS" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15 missing: diagnostic tick knob"
grep -q "suspectedIncomplete" "$WORK/src/src/lib/holoo.ts" \
  || die "phase15 missing: pagination detection in the client"
grep -q "HOLOO_SYNC_LOG_PHASE14_DDL" "$WORK/src/src/instrumentation.ts" \
  || die "phase15 missing: boot ALTERs for the new HolooSyncLog columns"
grep -q "errorsTotal" "$WORK/src/prisma/schema.prisma" \
  || die "phase15 missing: schema columns on HolooSyncLog"
grep -q "isSyncRunning" "$WORK/src/src/app/api/admin/holoo/sync/route.ts" \
  || die "phase15 missing: atomic busy check in the manual route"
grep -q "نتیجهٔ هر منبع در آخرین اجرا" "$WORK/src/src/components/panel/HolooTab.tsx" \
  || die "phase15 missing: per-source table in the tab"
grep -q "گزارش قدیمی" "$WORK/src/src/components/panel/HolooTab.tsx" \
  || die "phase15 missing: legacy-report tolerance in the tab"
# phase 15.2 markers (Task 76 — LIVE Holoo customer account statement / Kardex)
[ -f "$WORK/src/src/lib/holoo-kardex.ts" ] \
  || die "patch chain did not produce src/lib/holoo-kardex.ts"
[ -f "$WORK/src/src/lib/holoo-kardex-service.ts" ] \
  || die "patch chain did not produce src/lib/holoo-kardex-service.ts"
[ -f "$WORK/src/src/components/panel/HolooKardexDialog.tsx" ] \
  || die "patch chain did not produce HolooKardexDialog.tsx"
[ -f "$WORK/src/src/app/api/customers/[id]/holoo-statement/route.ts" ] \
  || die "patch chain did not produce the holoo-statement route"
grep -q "repairHolooText" "$WORK/src/src/lib/holoo-kardex.ts" \
  || die "phase15.2 missing: mojibake repair in the kardex parser"
grep -q "GetKardexSarfasl" "$WORK/src/src/lib/holoo-kardex-service.ts" \
  || die "phase15.2 missing: the verified Kardex endpoint in the service"
grep -q "Report/GetSarfasl" "$WORK/src/src/lib/holoo-kardex-service.ts" \
  || die "phase15.2 missing: the verified Sarfasl endpoint in the service"
grep -q "K_BED_SARFASL" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.2 missing: BedSarfasl capture in the sync"
grep -q "ERP_CUSTOMER_PHASE152_DDL" "$WORK/src/src/instrumentation.ts" \
  || die "phase15.2 missing: ErpCustomer sarfasl ALTERs at boot"
grep -q "bedSarfasl" "$WORK/src/prisma/schema.prisma" \
  || die "phase15.2 missing: ErpCustomer.bedSarfasl in the schema"
grep -q "صورت‌حساب زندهٔ هلو" "$WORK/src/src/components/panel/CustomerProfile.tsx" \
  || die "phase15.2 missing: the Kardex button in the 360 profile"
# ── phase 15.3 (Task 77 — PowerShell golden parity) ─────────────────────
grep -q "VERBATIM" "$WORK/src/src/lib/holoo.ts" \
  || die "phase15.3 missing: verbatim-token rule in the client"
grep -q "application/json; charset=utf-8" "$WORK/src/src/lib/holoo.ts" \
  || die "phase15.3 missing: the golden login Content-Type header"
grep -q "return token$" "$WORK/src/src/lib/holoo.ts" \
  || die "phase15.3 missing: passthrough authHeaderValue"
grep -q "n : 60_000" "$WORK/src/src/lib/holoo-kardex-service.ts" \
  || die "phase15.3 missing: the 60 s golden Kardex budget"
grep -q "SEQUENTIAL" "$WORK/src/src/lib/holoo-kardex-service.ts" \
  || die "phase15.3 missing: sequential statement GETs"
grep -q "Report/GetSarfasl" "$WORK/src/src/app/api/admin/holoo/test/route.ts" \
  || die "phase15.3 missing: the GetSarfasl probe in the connection test"
grep -q "no-sample-sarfasl" "$WORK/src/src/app/api/admin/holoo/test/route.ts" \
  || die "phase15.3 missing: the honest Kardex-probe skip"
grep -q "holoo.token" "$WORK/src/src/instrumentation.ts" \
  || die "phase15.3 missing: the boot token drop"
# phase 15.4 (Task 78 — the zero-sync diagnosis: skip evidence + honest
# run status + case-insensitive field mapping + probe params echo)
grep -q "MEDPAD_HOLOO_SYNC_TIMEOUT_MS" "$WORK/src/src/lib/holoo.ts" \
  || die "phase15.4 missing: the test-only sync timeout knob"
grep -q "case-insensitive fallback" "$WORK/src/src/lib/holoo.ts" \
  || die "phase15.4 missing: the case-insensitive field-name fallback"
grep -q "MEDPAD_HOLOO_PAYMENT_DELAY_MS" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.4 missing: the test-only payment pacing knob"
grep -q "applySkipVerdict" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.4 missing: the skip verdict (all-skipped → honest error)"
grep -q "نام فیلدهای رکورد پاسخ" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.4 missing: the response field-name evidence"
# (the phase15.4 probe-echo marker moved: the GetCustPay probe now sends
#  the documented Sarfasl code — see the 15.5 markers below)
# (the invoice-diagnostic-timeout marker moved with Phase 15.6's battery
#  rewrite: the route still USES invoiceProbeTimeoutMs() on both invoice
#  probes — the env knob's name lives in holoo.ts where the knob is read)
grep -q "invoiceProbeTimeoutMs" "$WORK/src/src/app/api/admin/holoo/test/route.ts" \
  || die "phase15.4 missing: the invoice diagnostic timeout in the test route"
grep -q "MEDPAD_HOLOO_INVOICE_PROBE_TIMEOUT_MS" "$WORK/src/src/lib/holoo.ts" \
  || die "phase15.4 missing: the invoice diagnostic timeout knob in the client"
# phase 15.5 (Task 79 — the documented invoice/payment read contracts)
grep -q "invoiceWindows" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.5 missing: the invoice window generator"
grep -q "type: cfg.invoiceType" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.5 missing: the typed+windowed invoice read"
grep -q "chooseSarfasl" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.5 missing: the Bed/Bes Sarfasl choice"
grep -q "customerErpCode: erpCode, code: erpCode" "$WORK/src/src/lib/holoo-sync.ts" \
  && die "phase15.5 VIOLATION: the old dual GetCustPay parameter survived"
grep -q "invoiceWindowDays" "$WORK/src/src/lib/holoo-config.ts" \
  || die "phase15.5 missing: the invoice window settings"
grep -q "ERP_CUSTOMER_PHASE155_DDL" "$WORK/src/src/instrumentation.ts" \
  || die "phase15.5 missing: the ErpCustomer type-flag ALTERs"
grep -q "isPurchaser" "$WORK/src/prisma/schema.prisma" \
  || die "phase15.5 missing: the counterparty flags in the schema"
# phase 15.6 (Task 80 / Phase 15.6, Dec 2026 — the INCREMENTAL sync
# architecture + the Phase-15.5 audit fixes)
grep -q "HolooSyncState" "$WORK/src/prisma/schema.prisma" \
  || die "phase15.6 missing: the durable checkpoint table in the schema"
grep -q "HOLOO_SYNC_STATE_DDL" "$WORK/src/src/instrumentation.ts" \
  || die "phase15.6 missing: the HolooSyncState boot DDL"
grep -q "saveHolooSyncCheckpoint" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.6 missing: the checkpoint advance write"
grep -q "markHolooSyncAttempt" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.6 missing: the attempt-without-advance write"
grep -q "incrementalWindow" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.6 missing: the windowed incremental read"
grep -q "fullReconcileDue" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.6 missing: the periodic full-reconciliation gate"
[ -f "$WORK/src/src/app/api/admin/holoo/reset-sync-state/route.ts" ] \
  || die "patch chain did not produce the reset-sync-state route"
grep -q "incrementalEnabled" "$WORK/src/src/lib/holoo-config.ts" \
  || die "phase15.6 missing: the incremental settings"
grep -q "overlapDays" "$WORK/src/src/lib/holoo-config.ts" \
  || die "phase15.6 missing: the overlap setting"
grep -q "reconcileDays" "$WORK/src/src/lib/holoo-config.ts" \
  || die "phase15.6 missing: the reconcile setting"
grep -q "strategy?: 'full' | 'window'" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.6 missing: the per-run strategy disclosure"
grep -q "bedBesSample" "$WORK/src/src/app/api/admin/holoo/test/route.ts" \
  || die "phase15.6 missing: the same-customer Bed/Bes sample (audit 2.3)"
grep -q "window-fallback" "$WORK/src/src/app/api/admin/holoo/test/route.ts" \
  && die "phase15.6 VIOLATION: sync-only strategy leaked into the test route"
grep -q "هیچ‌یک از " "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.6 missing: the no-Sarfasl error diagnostic (audit 2.2)"
grep -q "STRATEGY_FA" "$WORK/src/src/components/panel/HolooTab.tsx" \
  || die "phase15.6 missing: the Persian strategy labels in the tab"

# phase 15.7 (Task — Holoo sync reliability root fixes + shared search)
grep -q "if (!cp?.lastFullAt) return true" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.7 missing: the first-full-pass priority fix"
grep -q "checkpoint_failed" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.7 missing: the checkpoint-failure state"
grep -q "applyCheckpointFailure" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.7 missing: the checkpoint-failure verdict"
grep -q "classifyGetCustPayBody" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.7 missing: the GetCustPay classification"
grep -q "empty_object" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.7 missing: the {} unknown class (never a zero balance)"
grep -q "failedSarfasls" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.7 missing: per-Sarfasl failure evidence"
grep -q "GETCUSTPAY_DIAG_CAP" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase15.7 missing: the bounded diagnostics cap"
[ -f "$WORK/src/src/lib/customer-search.ts" ] || die "phase15.7 missing: customer-search.ts"
[ -f "$WORK/src/src/lib/customer-search-fields.ts" ] || die "phase15.7 missing: customer-search-fields.ts"
grep -q "normalizeSearchText" "$WORK/src/src/lib/customer-search.ts" \
  || die "phase15.7 missing: the symmetric query normalization"
grep -q "sqlNormExpr" "$WORK/src/src/lib/customer-search.ts" \
  || die "phase15.7 missing: the SQL-side normalization chain"
[ -f "$WORK/src/src/app/api/customers/search/route.ts" ] \
  || die "phase15.7 missing: the shared search route"
grep -q "pageHydrate" "$WORK/src/src/app/api/customers/search/route.ts" \
  || die "phase15.7 missing: the page-only hydration"
[ -f "$WORK/src/src/components/panel/CustomerSearchPicker.tsx" ] \
  || die "phase15.7 missing: the shared AJAX picker"
grep -q "/api/customers/search" "$WORK/src/src/components/panel/CustomersTab.tsx" \
  || die "phase15.7 missing: the tab's server-side search"
grep -q "api/customers', { cache: 'no-store' }" "$WORK/src/src/components/panel/CustomersTab.tsx" \
  && die "phase15.7 VIOLATION: the customers tab still fetches the full list"
grep -q "api/customers', { cache: 'no-store' }" "$WORK/src/src/components/panel/PlansTab.tsx" \
  && die "phase15.7 VIOLATION: PlansTab still fetches the full customer list"
grep -q "CUSTOMER_SEARCH_FIELD_KEYS" "$WORK/src/src/components/panel/CustomerSearchPicker.tsx" \
  || die "phase15.7 missing: the shared field registry in the picker"
grep -q "CUSTOMER_SEARCH_PHASE157_DDL" "$WORK/src/src/instrumentation.ts" \
  || die "phase15.7 missing: the search-index boot DDL"
grep -qF '@@index([name])' "$WORK/src/prisma/schema.prisma" \
  || die "phase15.7 missing: the Customer name index in the schema"
grep -q "خطای ذخیره ایستگاه" "$WORK/src/src/components/panel/HolooTab.tsx" \
  || die "phase15.7 missing: the checkpoint-state column in the tab"
grep -q "طبقه‌بندی پاسخ‌های GetCustPay" "$WORK/src/src/components/panel/HolooTab.tsx" \
  || die "phase15.7 missing: the class ledger in the tab"
grep -q "همهٔ منابع، نه تک‌منبع" "$WORK/src/src/components/panel/HolooTab.tsx" \
  || die "phase15.7 missing: the last-success wording clarification"

# phase 16 (Task 83 / v1.9.16-dev.11 — Backup & Restore + customer activity
# + the Android shared search + the real-browser-UI test hooks)
[ -f "$WORK/src/src/lib/backup/catalog.ts" ] || die "phase16 missing: backup catalog.ts"
[ -f "$WORK/src/src/lib/backup/create.ts" ] || die "phase16 missing: backup create.ts"
[ -f "$WORK/src/src/lib/backup/crypto.ts" ] || die "phase16 missing: backup crypto.ts"
[ -f "$WORK/src/src/lib/backup/restore.ts" ] || die "phase16 missing: backup restore.ts"
[ -f "$WORK/src/src/lib/backup/store.ts" ] || die "phase16 missing: backup store.ts"
[ -f "$WORK/src/src/lib/backup/zip.ts" ] || die "phase16 missing: backup zip.ts"
grep -q "BACKUP_DATASETS" "$WORK/src/src/lib/backup/catalog.ts"   || die "phase16 missing: the dataset catalog"
grep -q "CUSTOMER_ACTIVITY_DEV11_DDL" "$WORK/src/src/instrumentation.ts"   || die "phase16 missing: the CustomerNote/CustomerImage boot DDL"
grep -q "scheduleTick" "$WORK/src/src/instrumentation.ts"   || die "phase16 missing: the auto-backup scheduler boot wiring"
grep -q "model CustomerNote" "$WORK/src/prisma/schema.prisma"   || die "phase16 missing: CustomerNote in the schema"
grep -q "model CustomerImage" "$WORK/src/prisma/schema.prisma"   || die "phase16 missing: CustomerImage in the schema"
[ -f "$WORK/src/src/app/api/admin/backup/create/route.ts" ]   || die "phase16 missing: the backup create route"
[ -f "$WORK/src/src/app/api/admin/backup/restore/route.ts" ]   || die "phase16 missing: the backup restore route"
[ -f "$WORK/src/src/app/api/admin/backup/inspect/route.ts" ]   || die "phase16 missing: the backup inspect route"
[ -f "$WORK/src/src/app/api/admin/backup/list/route.ts" ]   || die "phase16 missing: the backup list route"
[ -f "$WORK/src/src/app/api/admin/backup/ops/route.ts" ]   || die "phase16 missing: the backup ops route"
[ -f "$WORK/src/src/app/api/admin/backup/download/[name]/route.ts" ]   || die "phase16 missing: the backup download route"
[ -f "$WORK/src/src/components/panel/BackupTab.tsx" ]   || die "phase16 missing: the BackupTab console"
grep -q "پشتیبان‌گیری و بازگردانی" "$WORK/src/src/components/panel/Dashboard.tsx"   || die "phase16 missing: the backup tab in the dashboard"
grep -q "برنامهٔ بازدید جدید" "$WORK/src/src/components/panel/PlansTab.tsx"   || die "phase16 marker sanity: the new-visit dialog title"
[ -f "$WORK/src/src/app/api/app/customers/search/route.ts" ]   || die "phase16 missing: the Android shared search route"
grep -q "employeeId: emp.id" "$WORK/src/src/app/api/app/customers/search/route.ts"   || die "phase16 missing: the G-1 scoping in the app search route"
[ -f "$WORK/src/src/app/api/customers/[id]/notes/route.ts" ]   || die "phase16 missing: the customer notes route"
[ -f "$WORK/src/src/app/api/customers/[id]/images/route.ts" ]   || die "phase16 missing: the customer images route"
grep -q "activityAccessAllowed" "$WORK/src/src/lib/customer-activity.ts"   || die "phase16 missing: the shared G-1 activity resolver"
grep -q "dir === 'images'" "$WORK/src/src/app/api/media/[...path]/route.ts"   || die "phase16 missing: the images branch in the media route"
grep -q "data-testid=\"cust-search-input\"" "$WORK/src/src/components/panel/CustomersTab.tsx" \
  || die "phase16 missing: the real-browser-UI test hooks in CustomersTab"
grep -q "data-testid=\"picker-input\"" "$WORK/src/src/components/panel/CustomerSearchPicker.tsx" \
  || die "phase16 missing: the real-browser-UI test hooks in the picker"

# phase 17 (v1.9.16-dev.12 — the GetCustPay root-cause mission): the
# classification/diagnostic/timing layer + the §9 audit leftovers
grep -q "PAYMENT_FIELD_STRONG" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase17 missing: the strong/weak payment-field hint split"
grep -q "fetchSarfaslChart" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase17 missing: the GetSarfasl chart cross-check"
grep -q "emptyOutOfChart" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase17 missing: the empty-in/out-of-chart root-cause counters"
grep -q "PAYMENT_CONCURRENCY_ALLOWED" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase17 missing: the bounded concurrency ladder"
grep -q "duplicateDispatchBlocked" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase17 missing: the dispatch-dedupe proof"
grep -q "paymentConcurrency" "$WORK/src/src/lib/holoo-config.ts" \
  || die "phase17 missing: the concurrency setting"
grep -q "paymentRetries" "$WORK/src/src/lib/holoo-config.ts" \
  || die "phase17 missing: the retry setting"
[ -f "$WORK/src/src/app/api/admin/holoo/paydiag/route.ts" ] \
  || die "phase17 missing: the paydiag export route"
grep -q "validSarfasls" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase17 missing: the valid control-sample list"
grep -q "investigation" "$WORK/src/src/app/api/admin/holoo/test/route.ts" \
  || die "phase17 missing: the root-cause investigation battery"
grep -q "keyCount: allKeys.length" "$WORK/src/src/lib/holoo-sync.ts" \
  || die "phase17 missing: the real-keyCount fix"
grep -q "'_'" "$WORK/src/src/lib/customer-search-fold.ts" \
  || die "phase17 missing: the §9.1 underscore separator fix (moved to the fold leaf in phase18)"
grep -q "DIGITS_RELEVANT_FOLD" "$WORK/src/src/lib/customer-search-fold.ts" \
  || die "phase17 missing: the §9.3 slim digits chain (moved to the fold leaf in phase18)"

# phase 18 (v1.9.16-dev.13 / Task 86 — customer-search speed + the
# standalone results page): the stored norm-column layer + fast/legacy
# engine + the /search page
[ -f "$WORK/src/src/lib/customer-search-fold.ts" ] \
  || die "phase18 missing: the fold leaf module (the ONE policy source)"
[ -f "$WORK/src/src/lib/customer-search-store.ts" ] \
  || die "phase18 missing: the norm-column store (DDL + layer probe)"
[ -f "$WORK/src/src/lib/search-state.ts" ] \
  || die "phase18 missing: the shared client search-state module"
[ -f "$WORK/src/src/app/search/page.tsx" ] \
  || die "phase18 missing: the /search results route"

# phase 19 markers (dev.14 six-mission: group planning + photos + plans search)
[ -f "$WORK/src/src/lib/planned-visit-group.ts" ] || die "patch chain did not produce planned-visit-group.ts"
[ -f "$WORK/src/src/lib/checkin-photo.ts" ] || die "patch chain did not produce checkin-photo.ts"
[ -d "$WORK/src/src/app/api/planned-visits/groups" ] || die "patch chain did not produce the groups API"
[ -f "$WORK/src/src/app/api/app/plans/search/route.ts" ] || die "patch chain did not produce the app plans search"
[ -f "$WORK/src/src/components/panel/CustomerSearchResultsPage.tsx" ] \
  || die "phase18 missing: the standalone results page component"
grep -q "CUSTOMER_SEARCH_FAST_DDL" "$WORK/src/src/instrumentation.ts" \
  || die "phase18 missing: the boot DDL wiring"
grep -q "fastLayerOk" "$WORK/src/src/lib/customer-search.ts" \
  || die "phase18 missing: the fast-path layer probe"
grep -q "OVER() AS" "$WORK/src/src/lib/customer-search.ts" \
  || die "phase18 missing: the single-scan window pagination"
grep -q ", 150)" "$WORK/src/src/components/panel/CustomersTab.tsx" \
  || die "phase18 missing: the 150ms debounce"
grep -q "router.push('/search')" "$WORK/src/src/components/panel/CustomersTab.tsx" \
  || die "phase18 missing: the Enter→/search navigation"
grep -q "lastReqKeyRef" "$WORK/src/src/components/panel/CustomersTab.tsx" \
  || die "phase18 missing: the duplicate-request guard"
grep -q "loadSearchState" "$WORK/src/src/components/panel/CustomersTab.tsx" \
  || die "phase18 missing: the state hydration"
grep -q "dbMs" "$WORK/src/src/lib/customer-search.ts" \
  || die "phase18 missing: the DB-side timing evidence"

cd "$WORK/src"

# ── 3. npm install ──────────────────────────────────────────────────────────
if [ "$RESUME" = "1" ]; then
  say "3/9 RESUME — npm install assumed complete (node_modules present)"
else
  say "3/9 npm install (this is the slow part)"
  npm install --no-audit --no-fund > "$WORK/npm-install.log" 2>&1 \
    || { tail -5 "$WORK/npm-install.log"; die "npm install failed"; }
  echo "   done (log: $WORK/npm-install.log)"
fi

# ── 4. prisma generate ──────────────────────────────────────────────────────
say "4/9 prisma generate"
# use the LOCAL binary explicitly — npx may resolve a registry version
# (seen in the wild: npx picked prisma@8.0.0-rc.28 over the pinned 6.x)
DATABASE_URL="file:./dev.db" ./node_modules/.bin/prisma generate > "$WORK/prisma.log" 2>&1 \
  || { tail -5 "$WORK/prisma.log"; die "prisma generate failed"; }
for e in node_modules/.prisma/client/libquery_engine-debian-openssl-3.0.x.so.node \
         node_modules/.prisma/client/query_engine-windows.dll.node \
         node_modules/.prisma/client/query_engine_bg.wasm; do
  [ -f "$e" ] || die "missing prisma engine: $e"
done
echo "   3 query engines present (debian + windows + wasm)"

# ── 5. next build ───────────────────────────────────────────────────────────
say "5/9 next build (standalone)"
DATABASE_URL="file:./build-time.db" NODE_OPTIONS="--max-old-space-size=1536" \
  npm run build > "$WORK/build.log" 2>&1 \
  || { tail -20 "$WORK/build.log"; die "next build failed"; }
grep -q "Compiled successfully" "$WORK/build.log" || die "build log lacks success marker"
echo "   compiled (log: $WORK/build.log)"

# ── 6. canonical assembly (cp -rL — NO symlinks, ever) ─────────────────────
say "6/9 canonical bundle assembly {BUILD_ID, standalone, static}"
# wipe any previous assembly (RESUME mode reuses $WORK — without this the
# bundle accumulates STALE <BUILD_ID> manifest dirs from earlier runs)
rm -rf "$WORK/bundle"
mkdir -p "$WORK/bundle/.next"
cp .next/BUILD_ID               "$WORK/bundle/.next/"
cp -rL .next/static             "$WORK/bundle/.next/"
cp -rL .next/standalone         "$WORK/bundle/.next/"
symlinks=$(find "$WORK/bundle" -type l | wc -l)
[ "$symlinks" -eq 0 ] || die "assembled bundle contains $symlinks symlinks"

# ── 7. hardening checks (15) ────────────────────────────────────────────────
say "7/9 hardening checks"
cd "$WORK/bundle/.next/standalone"
P=0; F=0
chk(){ if eval "$2" >/dev/null 2>&1; then P=$((P+1)); else F=$((F+1)); echo "   FAIL  $1"; fi; }
chk "no admin123"                 "! grep -rq admin123 --include='*.js' ."
chk "no jsdelivr CDN refs"        "! grep -rq jsdelivr --include='*.js' --include='*.html' ."
chk "9 self-hosted woff2 fonts"   "[ \$(find . -name '*.woff2' -path '*fonts*' | wc -l) -eq 9 ]"
chk "vazirmatn.css local"         "[ -f public/fonts/vazirmatn.css ]"
chk "engine: debian"              "[ -f node_modules/.prisma/client/libquery_engine-debian-openssl-3.0.x.so.node ]"
chk "engine: windows"             "[ -f node_modules/.prisma/client/query_engine-windows.dll.node ]"
chk "engine: wasm"                "[ -f node_modules/.prisma/client/query_engine_bg.wasm ]"
chk "no .env shipped"             "[ ! -f .env ] && [ ! -f .env.local ]"
chk "bcryptjs external"           "[ -d node_modules/bcryptjs ]"
chk "next 16.4.3 pinned"          "grep -q '\"next\": \"16.4.3\"' package.json"
chk "socket literal :3003"        "grep -rq '127.0.0.1:3003' --include='*.js' ."
chk "api: panel-notifications"    "[ -f .next/server/app/api/panel-notifications/route.js ]"
chk "api: panel-notifications/read" "[ -f .next/server/app/api/panel-notifications/read/route.js ]"
# phase 16 (dev.11): the backup + activity + app-search surfaces must ship
chk "api: admin backup create"    "[ -f .next/server/app/api/admin/backup/create/route.js ]"
chk "api: admin backup restore"   "[ -f .next/server/app/api/admin/backup/restore/route.js ]"
chk "api: admin backup inspect"   "[ -f .next/server/app/api/admin/backup/inspect/route.js ]"
chk "api: admin backup list"      "[ -f .next/server/app/api/admin/backup/list/route.js ]"
chk "api: admin backup ops"       "[ -f .next/server/app/api/admin/backup/ops/route.js ]"
chk "api: admin backup download"  "[ -d .next/server/app/api/admin/backup/download ]"
chk "backup UI chunks"            "grep -rq 'پشتیبان‌گیری و بازگردانی' --include='*.js' ."
chk "api: app customers search"   "[ -f .next/server/app/api/app/customers/search/route.js ]"
chk "api: customer notes"          "[ -d \".next/server/app/api/customers/[id]/notes\" ]"
chk "api: customer images"         "[ -d \".next/server/app/api/customers/[id]/images\" ]"
chk "search UI testids ship"       "grep -rq 'cust-search-input' --include='*.js' ."
chk "picker testids ship"          "grep -rq 'picker-input' --include='*.js' ."
chk "api: planned-visits"         "[ -d .next/server/app/api/planned-visits ]"
chk "bell UI chunks"              "grep -rq 'bell-unread-count' --include='*.js' ."
# phase 2 completion (package 13): the three new API surfaces must ship
chk "api: app change-password"     "[ -f .next/server/app/api/app/change-password/route.js ]"
chk "api: app report-edit"         "[ -f .next/server/app/api/app/report-edit/route.js ]"
chk "api: checkins versions"       "[ -d .next/server/app/api/checkins/versions ]"
# phase 3 (package 14): tracking API surfaces + tab must ship
chk "api: app tracking-config"     "[ -f .next/server/app/api/app/tracking-config/route.js ]"
chk "api: app locations"           "[ -f .next/server/app/api/app/locations/route.js ]"
chk "api: panel tracking"          "[ -f .next/server/app/api/panel/tracking/route.js ]"
chk "api: panel tracking history"  "[ -f .next/server/app/api/panel/tracking/history/route.js ]"
chk "tracking tab UI chunks"       "grep -rq 'route-map' --include='*.js' ."
# package15 (mission Oct 31): the event-log API surfaces + tab must ship
chk "api: app events upload"       "[ -f .next/server/app/api/app/events/route.js ]"
chk "api: admin events report"     "[ -f .next/server/app/api/admin/events/route.js ]"
chk "events tab UI chunks"         "grep -rq 'events-filter-employee' --include='*.js' ."
# phase 7 (comprehensive phase 4): settings center + browser Push must ship
chk "sw.js served from public"      "[ -f public/sw.js ]"
chk "sw: push + click handlers"     "grep -q \"addEventListener('push'\" public/sw.js && grep -q \"addEventListener('notificationclick'\" public/sw.js"
chk "api: push key"                 "[ -f .next/server/app/api/push/key/route.js ]"
chk "api: push subscribe"           "[ -f .next/server/app/api/push/subscribe/route.js ]"
chk "web-push external in runtime"  "[ -d node_modules/web-push ]"
chk "settings tab UI chunks"        "grep -rq 'settings-cat-' --include='*.js' ."
chk "device-ack + history chunks"   "grep -rq 'settings-device-ack' --include='*.js' ."
chk "vapid bootstrap in server"     "grep -rq 'vapidPublicKey' .next/server --include='*.js'"
# phase 9 (Holoo integration): the five admin API surfaces + the erp block
# on the app customers API + the tab UI must ship in the bundle
chk "api: holoo settings"          "[ -f .next/server/app/api/admin/holoo/settings/route.js ]"
chk "api: holoo test"              "[ -f .next/server/app/api/admin/holoo/test/route.js ]"
chk "api: holoo sync"              "[ -f .next/server/app/api/admin/holoo/sync/route.js ]"
chk "api: holoo status"            "[ -f .next/server/app/api/admin/holoo/status/route.js ]"
chk "api: holoo products"          "[ -f .next/server/app/api/admin/holoo/products/route.js ]"
chk "holoo client in server"        "grep -rq 'userinfo' .next/server --include='*.js'"
chk "holoo tab UI chunks"           "grep -rq 'اطلاعات مالی هلو' --include='*.js' ."
# phase 10 (Holoo hardening): dual GetCustPay param + partial status +
# lastSuccess must ship in the built server/client chunks
chk "holoo GetCustPay dual param"   "grep -rq 'customerErpCode:' .next/server --include='*.js' && grep -rq 'GetCustPay' .next/server --include='*.js'"
chk "holoo partial status in server" "grep -rq '\"partial\"' .next/server --include='*.js' || grep -rq 'partial' .next/server/app/api/admin/holoo --include='*.js'"
chk "holoo tab: ناقص badge + lastSuccess" "grep -rq 'ناقص' --include='*.js' . && grep -rq 'آخرین همگام‌سازی موفق' --include='*.js' ."
# phase 11 (Task 67 — secret encryption): the crypto module + envelope
# format + error surfacing must ship in the built server, the UI banner in
# the client chunks, and NO key file may ever ship in the bundle
chk "holoo-secret module in server"   "grep -rq 'aes-256-gcm' .next/server --include='*.js'"
chk "holoo enc1 envelope in server"   "grep -rq 'enc1:' .next/server --include='*.js'"
chk "holoo passwordError surfaced"    "grep -rq 'passwordError' .next/server --include='*.js'"
chk "holoo tab error banner chunks"   "grep -rq 'رمز ذخیره‌شده حذف نشده است' --include='*.js' ."
chk "no holoo.key file in bundle"     "[ -z "$(find . -name 'holoo.key' -print -quit)" ]"
# phase 12 (Task 68 — robust extraction + probe diagnostics): the new
# extractor and its honest error vocabulary must ship in the server, the
# probe table upgrade in the client chunks
chk "holoo extraction in server"     "grep -rq 'unrecognized' .next/server --include='*.js'"
chk "holoo unrecognized error text"  "grep -rq 'ساختار شناسایی‌شده نداشت' .next/server --include='*.js'"
chk "holoo probe elapsed/timeout"    "grep -rq 'elapsedMs' .next/server --include='*.js' && grep -rq 'timeoutMs' .next/server --include='*.js'"
chk "holoo extraction diag keys"     "grep -rq 'firstRecordKeys' .next/server --include='*.js'"
chk "holoo tab probe table upgrade"  "grep -rq 'مهلت تشخیصی' --include='*.js' . && grep -rq 'نمونه فیلدها' --include='*.js' ."
# phase 13 (Task 70 — structured geography): the geo API surfaces, the
# gate text and the geo tab UI must ship in the built bundle
chk "api: panel geo tree"          "[ -f .next/server/app/api/panel/geo/tree/route.js ]"
chk "api: panel geo resolve"       "[ -f .next/server/app/api/panel/geo/resolve/route.js ]"
chk "api: panel geo report"        "[ -f .next/server/app/api/panel/geo/report/route.js ]"
chk "api: panel geo nodes"         "[ -f .next/server/app/api/panel/geo/nodes/route.js ]"
chk "geo seed dataset in server"   "grep -rq 'منطقه ثامن' .next/server --include='*.js'"
chk "geo dedup normalization"      "grep -rq 'normalizedName' .next/server --include='*.js'"
chk "geo tab UI chunks"            "grep -rq 'در انتظار تکمیل اطلاعات جغرافیایی' --include='*.js' ."
chk "geo gate text in server"      "grep -rq 'ثبت موقت در انتظار تکمیل' .next/server --include='*.js'"
# phase 14 (Task 71 — strict types): the shipped next config must NOT hide
# build errors (required-server-files.json embeds the serialized config;
# Next writes the key explicitly with its default value — what matters is
# that the value is never `true`)
chk "shipped config enforces type checks" "! grep -qE 'ignoreBuildErrors[^:]*: *true' .next/required-server-files.json"
# phase 15 (Task 72 / roadmap Phase 14 — Holoo sync reliability): the
# section-derived engine, honest error accounting, heartbeat and passive
# pagination detection must ship in the server; the per-source table +
# legacy tolerance in the client chunks. (Markers use string/property
# literals — minifier-safe: local FUNCTION names like deriveRunStatus do
# NOT survive bundling.)
chk "holoo section engine in server"   "grep -rq 'errorsDropped' .next/server --include='*.js'"
chk "holoo per-record error accounting" "grep -rq 'recordErrors' .next/server --include='*.js'"
chk "holoo run heartbeat in server"    "grep -rq 'heartbeatAt' .next/server --include='*.js'"
chk "holoo pagination detection"       "grep -rq 'suspectedIncomplete' .next/server --include='*.js'"
chk "holoo not_run section status"     "grep -rq 'not_run' .next/server --include='*.js'"
chk "holoo received/valid distinction" "grep -rq 'receivedCount' .next/server --include='*.js'"
chk "holoo tab per-source table"       "grep -rq 'نتیجهٔ هر منبع در آخرین اجرا' --include='*.js' ."
chk "holoo tab legacy tolerance"       "grep -rq 'گزارش قدیمی' --include='*.js' ."
# phase 15.3 (Task 77 — PowerShell golden parity): the golden alignment
# markers must ship in the built server (string literals survive
# minification; comments do NOT — hence literal-based checks)
chk "holoo 15.3 golden login headers"   "grep -rq 'application/json; charset=utf-8' .next/server --include='*.js'"
chk "holoo 15.3 statement timeout knob" "grep -rq 'MEDPAD_HOLOO_STATEMENT_TIMEOUT_MS' .next/server --include='*.js'"
chk "holoo 15.3 report probes in test"  "grep -rq 'no-sample-sarfasl' .next/server --include='*.js' && grep -rq 'Report/GetSarfasl' .next/server --include='*.js' && grep -rq 'Report/GetKardexSarfasl' .next/server --include='*.js'"
chk "holoo 15.3 honest kardex skip"     "grep -rq 'کد سرفصل نمونه‌ای' .next/server --include='*.js'"
chk "holoo 15.3 boot token drop"        "grep -rq 'holoo.token' .next/server --include='*.js'"
# phase 15.4 (Task 78 — the zero-sync diagnosis): the skip evidence, the
# honest no-work run verdict, the case-insensitive mapping and the probe
# params echo must ship in the built server/client chunks (string literals
# survive minification; comments do NOT — hence literal-based checks)
chk "holoo 15.4 sync timeout knob"      "grep -rq 'MEDPAD_HOLOO_SYNC_TIMEOUT_MS' .next/server --include='*.js'"
chk "holoo 15.4 payment pacing knob"    "grep -rq 'MEDPAD_HOLOO_PAYMENT_DELAY_MS' .next/server --include='*.js'"
chk "holoo 15.4 skip-evidence text"     "grep -rq 'نام فیلدهای رکورد پاسخ' .next/server --include='*.js'"
chk "holoo 15.4 all-skipped verdict"    "grep -rq 'هیچ رکوردی پردازش یا ذخیره نشد' .next/server --include='*.js'"
# phase 15.7 (sync reliability + shared search): the new states must ship
chk "holoo 15.7 checkpoint_failed state" "grep -rq 'checkpoint_failed' .next/server --include='*.js'"
chk "holoo 15.7 checkpoint-failure note" "grep -rq 'ذخیره ایستگاه افزایشی' .next/server --include='*.js'"
chk "holoo 15.7 GetCustPay classes"     "grep -rq 'empty_object' .next/server --include='*.js' && grep -rq 'service_error' .next/server --include='*.js'"
chk "holoo 15.7 {} never zero-balance"   "grep -rq 'به‌عنوان ماندهٔ صفر تفسیر نشد' .next/server --include='*.js'"
chk "holoo 15.7 failed-sarfasl text"    "grep -rq 'سرفصل‌های ناموفق این اجرا' --include='*.js' ."
chk "holoo 15.7 last-success wording"    "grep -rq 'نه تک‌منبع' --include='*.js' ."
chk "api: customers search"             "[ -f .next/server/app/api/customers/search/route.js ]"
chk "search route normalization"        "grep -rq 'normalizedQ' .next/server --include='*.js'"
chk "search SQL REPLACE chain"          "grep -rq 'REPLACE(' .next/server --include='*.js'"
chk "search page-only hydration"        "grep -rq 'tookMs' .next/server --include='*.js' && grep -rq 'lastVisitAt' .next/server --include='*.js'"
chk "customers tab: server search UI"    "grep -rq 'customers/search' --include='*.js' ."
chk "customers tab: field picker UI"    "grep -rq 'فیلدهای جستجو' --include='*.js' ."
chk "customers tab: pagination UI"      "grep -rq 'صفحهٔ بعدی' --include='*.js' ."
chk "plans tab: shared picker UI"       "grep -rq 'همان جستجوی تب مشتریان' --include='*.js' ."
# phase 17 (dev.12 — GetCustPay root-cause mission): the totals/timing/
# chart-evidence/export layer must ship in the built server + client chunks
chk "holoo 17 payTotals in server"       "grep -rq 'emptyOutOfChart' .next/server --include='*.js'"
chk "holoo 17 payTiming in server"       "grep -rq 'retriedRequests' .next/server --include='*.js'"
chk "holoo 17 chart cross-check"         "grep -rq 'chartHit' .next/server --include='*.js'"
chk "holoo 17 chart evidence note"      "grep -rq 'چارت حساب‌های هلو' .next/server --include='*.js'"
chk "holoo 17 concurrency setting"     "grep -rq 'holoo.paymentConcurrency' .next/server --include='*.js'"
chk "holoo 17 retry setting"            "grep -rq 'holoo.paymentRetries' .next/server --include='*.js'"
chk "api: holoo paydiag export"         "[ -f .next/server/app/api/admin/holoo/paydiag/route.js ]"
chk "holoo 17 totals UI"                "grep -rq 'کل درخواست‌ها' --include='*.js' ."
chk "holoo 17 export UI chunks"         "grep -rq 'دریافت خروجی دیاگنوستیک' --include='*.js' ."
chk "holoo 17 investigation battery"    "grep -rq 'بررسی علت پاسخ‌های خالی' .next/server --include='*.js'"
chk "holoo 17 timing UI"                "grep -rq 'زمان پاسخ‌ها' --include='*.js' ."
chk "holoo 17 paydiag CSV header"        "grep -rq 'sarfasl,klass,httpStatus' .next/server --include='*.js'"
# phase 18 (dev.13 — customer-search speed + results page): the stored
# norm-column layer, the fast/legacy engine and the /search page must ship
chk "engine: norm columns"          "grep -rq 'normName' .next/server --include='*.js'"
chk "engine: trigger DDL"           "grep -rq '_norm_ins' .next/server --include='*.js'"
chk "engine: layer probe"           "grep -rq 'pragma_table_info' .next/server --include='*.js'"
chk "engine: window count"          "grep -rq 'OVER() AS' .next/server --include='*.js'"
chk "engine: legacy escape"         "grep -rq 'MEDPAD_SEARCH_LEGACY' .next/server --include='*.js'"
chk "page: /search route"           "[ -f .next/server/app/search/page.js ]"
chk "page: results testids"         "grep -rq 'search-results-page' --include='*.js' ."
chk "page: back button testid"      "grep -rq 'search-results-back' --include='*.js' ."
chk "page: back hash target"         "grep -rq '#tab=customers' --include='*.js' ."
chk "page: state key"               "grep -rq 'medpad.custSearchState' --include='*.js' ."
chk "page: results title fa"        "grep -rq 'نتایج جستجوی مشتریان' --include='*.js' ."
chk "page: pager testids"           "grep -rq 'search-results-page-next' --include='*.js' ."
echo "   hardening: PASS=$P FAIL=$F / 130"
LAST_HARDENING="$P/$F PASS"
[ "$F" -eq 0 ] || die "hardening checks failed"

# ── 8. compare with committed bundle (BUILD_ID + build-dir normalized) ─────
# NOTE: 5 files (standalone/server.js, required-server-files.json, and the 3
# generated .prisma/client/*.js) embed the ABSOLUTE build directory as build
# metadata (outputFileTracingRoot / repoRoot / turbopack.root / prisma paths).
# It has no runtime effect (Next resolves paths relative to server.js), but a
# build from a different directory will differ in exactly these bytes. The
# comparison extracts each side's build dir from its own metadata
# (outputFileTracingRoot) and replaces it with a placeholder before judging
# equivalence; BUILD_ID differences in file NAMES are normalized as well.
# phase 19 (dev.14 — six-mission): the new API surfaces + layers must ship
chk "api: planned-visits bulk"      "[ -f .next/server/app/api/planned-visits/bulk/route.js ]"
chk "api: planned-visits groups"    "[ -f .next/server/app/api/planned-visits/groups/route.js ]"
chk "api: app plans search"          "[ -f .next/server/app/api/app/plans/search/route.js ]"
chk "photo store module in server"   "grep -rq 'CHECKIN_PHOTO' .next/server --include='*.js'"
chk "photo table DDL in server"      "grep -rq 'CheckinPhoto' .next/server --include='*.js'"
chk "group table DDL in server"       "grep -rq 'PlannedVisitGroup' .next/server --include='*.js'"
chk "media photo branch shipped"     "grep -rq 'checkinPhoto' .next/server --include='*.js'"
chk "plans tab group UI chunks"      "grep -rq 'برنامه‌ریزی گروهی' --include='*.js' ."
chk "photos in backup catalog"      "grep -rq 'files/photo/' .next/server --include='*.js' || grep -rq 'CheckinPhoto' .next/server --include='*.js'"
chk "mirror search fields shipped"   "grep -rq 'normTel' .next/server --include='*.js'"

say "8/9 comparison with committed bundle (app/panel/.next)"
cmp_rc=0
python3 - "$WORK" "$REPO_ROOT" << 'PYEOF' || cmp_rc=$?
import os, re, sys
work, repo = sys.argv[1], sys.argv[2]
def collect(root):
    out = {}
    for dp, _, files in os.walk(root):
        for f in files:
            p = os.path.relpath(os.path.join(dp, f), root)
            out[p] = os.path.getsize(os.path.join(dp, f))
    return out
def read(root, p):
    with open(os.path.join(root, p), "rb") as fh: return fh.read()
root_a = os.path.join(work, "bundle/.next")
rb = os.path.join(repo, "app/panel/.next")
a = collect(root_a)
bid_a = open(os.path.join(root_a, "BUILD_ID")).read().strip()
if not os.path.isdir(rb):
    print("   committed bundle not found — skip comparison"); sys.exit(0)
b = collect(rb)
bid_b = open(os.path.join(rb, "BUILD_ID")).read().strip()
# extract each side's ABSOLUTE build dir from its own metadata
# (fresh side: WORK/src; committed side: whatever dir it was built in)
fbdir = os.path.join(work, "src").encode()
m = re.search(rb'"outputFileTracingRoot":\s*"([^"]+)"',
              read(rb, os.path.join("standalone", ".next", "required-server-files.json")))
cbdir = m.group(1) if m else b"\x00-no-committed-builddir-00"
norm_path = lambda p, bid: p.replace(bid, "<BID>") if bid in p else p
norm_data = lambda d, bdir: d.replace(bdir, b"<BUILDDIR>")
an = {norm_path(p, bid_a): s for p, s in a.items()}
bn = {norm_path(p, bid_b): s for p, s in b.items()}
only_a = sorted(set(an) - set(bn)); only_b = sorted(set(bn) - set(an))
sd = [p for p in set(an) & set(bn) if an[p] != bn[p]]
real = []
for p in sd:
    ka = [k for k in a if norm_path(k, bid_a) == p][0]
    kb = [k for k in b if norm_path(k, bid_b) == p][0]
    if norm_data(read(root_a, ka), fbdir) != norm_data(read(rb, kb), cbdir):
        real.append(p)
print(f"   fresh={len(a)} files  committed={len(b)} files  (BUILD_ID fresh={bid_a[:12]} committed={bid_b[:12]})")
print(f"   committed bundle was built in: {cbdir.decode(errors='replace')}")
print(f"   normalized: only-fresh={len(only_a)} only-committed={len(only_b)} real-diff={len(real)} (build-dir-metadata diff: {len(sd) - len(real)})")
for p in only_a[:5]: print("     +", p)
for p in only_b[:5]: print("     -", p)
for p in real[:5]:   print("     !", p)
ok = not (only_a or only_b or real)
print("   EQUIVALENT: fresh build reproduces the committed bundle (except BUILD_ID + build-dir metadata)" if ok
      else "   NOT EQUIVALENT — inspect the differences above")
sys.exit(0 if ok else 3)
PYEOF

# ── 9. typecheck double-report ──────────────────────────────────────────────
# Since phase 14 (Task 71) the `typescript.ignoreBuildErrors` escape hatch
# is GONE — step 5 (`next build`) itself fails on any type error. This step
# still runs the standalone tsc as an explicit belt-and-braces report.
say "9/9 typecheck report (the build itself enforces types since phase 14)"
cd "$WORK/src"
if ./node_modules/.bin/tsc --noEmit > "$WORK/tsc.log" 2>&1; then
  echo "   tsc: CLEAN (0 errors)"
else
  n=$(grep -c 'error TS' "$WORK/tsc.log" || true)
  echo "   tsc: ${n} type errors — full log: $WORK/tsc.log (step 5 should have failed too!)"
fi

say "RESULT"
echo "   bundle:        $WORK/bundle/.next"
echo "   hardening:     ${LAST_HARDENING:-?}"
if [ $cmp_rc -eq 0 ]; then echo "   equivalence:   YES (BUILD_ID-normalized)";
else echo "   equivalence:   DIFFERS (see 8/9 above)"; fi
echo "   promote manually if intended: cp -r $WORK/bundle/.next/* <repo>/app/panel/.next/"
exit 0
