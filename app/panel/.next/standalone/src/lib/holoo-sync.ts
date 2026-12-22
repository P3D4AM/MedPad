import { db } from '@/lib/db'
import { IRAN_CITIES, normalizeFa } from './iran-cities'
import { toGregorian } from './jalali'
import {
  type HolooConfig,
  getHolooConfig,
  isConfigured,
} from './holoo-config'
import {
  HolooClient,
  HolooError,
  type HolooListResult,
  type HolooPaginationInfo,
  fStr,
  fNum,
  fBool,
  holooContentHash,
  holooSafeError,
  extractItems,
  isPlainObject,
} from './holoo'

/**
 * Holoo integration — the sync orchestrator + scheduler.
 *
 * MODE (per the phase-0 risk decision, sanctioned by the owner's
 * instruction): PERIODIC COMPARISON with contentHash. Every run pulls
 * the Customer / Product lists and upserts idempotently by the stable
 * external key (ErpCode). The API's date.from/date.to filters are NOT
 * trusted for change detection (they may filter by document date, not
 * last-modified) — change detection stays contentHash-based.
 * Phase 15.5 — the invoice read is DATE-WINDOWED on the wire
 * (GET /Invoice/Invoice?type&date.from&date.to over consecutive windows):
 * the windowing bounds the REQUEST (the paramless call is a full-table
 * report that times out — live evidence), NOT the comparison.
 * Phase 15.6 (Task 80) — INCREMENTAL SYNC with durable per-source
 * checkpoints (HolooSyncState): a scheduled run whose source has a
 * checkpoint reads only a BOUNDED WINDOW (checkpoint edge − overlap →
 * now) instead of the whole book; manual/initial runs and the periodic
 * full reconciliation (default every 7 days) still fetch everything. The
 * Customer/Product change-date filters are DOCUMENTED but NOT live-verified
 * — that is disclosed honestly in every windowed section report (strategy
 * 'window') and bounded by the periodic full pass. NOTHING is claimed as
 * native incremental until the live service proves its filters (the
 * live-test guide settles it); the wire evidence per run (received counts)
 * makes filter behavior visible. Payments read per-Sarfasl with the
 * documented `code` parameter (Phase 15.5); a changed-accounts incremental
 * run re-reads only the accounts whose invoices changed this run, and the
 * periodic full reconciliation re-reads every unique Sarfasl.
 *
 * OWNERSHIP: only the Erp* tables (Holoo-owned accounting data) and the
 * bridging fields (Customer.erpCode on link/create, Purchase/PurchaseItem
 * rows with source='holoo') are ever written. No operational MedPad field
 * (assignments, visits, notes, active, …) is touched by the sync.
 *
 * NO-DELETE: absence from a response is NEVER a delete. `active=false` is
 * only recorded when the API explicitly reports an inactive/blacklist flag.
 * (Phase 15.6: Holoo provides NO reliable deletion evidence on any
 * endpoint in the repo's documentation — so incremental responses never
 * delete, and full passes only deactivate with an explicit flag.)
 *
 * CONCURRENCY (Phase 14 / Task 72): the run guard is claimed
 * SYNCHRONOUSLY at function entry — no `await` between the check and the
 * claim, so two concurrent triggers can never both start a run. Every
 * failure path after the claim releases the guard via `finally`. The
 * single-run guard also serializes every checkpoint write — concurrent
 * syncs can never corrupt checkpoints.
 *
 * SECTION ISOLATION (Phase 14 / Task 72): the four sections (customers,
 * products, invoices, payments) each produce an INDEPENDENT report with
 * its own status; a failing source never blocks the others and never
 * advances THEIR checkpoints (Phase 15.6).
 */

// ── tolerant field-name candidates (documented ASSUMPTIONs; the /test
//    probe's sampleKeys shows what the REAL service returns) ──────────
const K_ERP = ['ErpCode', 'erpCode', 'Erpcode', 'ERPCODE', 'erp_code']
const K_CODE = ['Code', 'code', 'c_Code', 'C_Code', 'fac_Code']
const K_NAME = ['Name', 'name', 'c_Name', 'C_Name', 'FullName', 'fullName']
const K_MANDEH = ['Mandeh', 'mandeh', 'Mande', 'Balance', 'balance']
const K_CREDIT = ['Credit', 'credit', 'Credite', 'credite']
const K_NATIONAL = ['NationalId', 'nationalid', 'NationalID', 'nationalId', 'NationalCode', 'nationalCode']
const K_ECONOMIC = ['EconomicId', 'economicId', 'economic_Code', 'EconomicCode', 'economiccode']
const K_TEL = ['Tel', 'tel', 'c_Tel', 'C_Tel', 'Phone', 'phone']
const K_MOBILE = ['Mobile', 'mobile', 'c_Mobile', 'C_Mobile', 'Mob', 'mob']
const K_CITY = ['City', 'city', 'CityName', 'cityName']
const K_OSTAN = ['Ostan', 'ostan', 'State', 'Province', 'province']
const K_MANTAGHEH = ['Mantagheh', 'mantagheh', 'Region', 'Area', 'region']
const K_ZIP = ['ZipCode', 'zipCode', 'Zip', 'PostalCode', 'postalCode']
const K_ADDRESS = ['Address', 'address', 'c_Address', 'C_Address', 'cBillingAddress']
const K_JOB = ['Job', 'job', 'JobName', 'jobName']
const K_EMAIL = ['Email', 'email', 'EMail', 'eMail']
const K_ACTIVE = ['IsActive', 'isActive', 'Active', 'active']
const K_BLACKLIST = ['IsBlackList', 'isblacklist', 'IsBlacklist', 'BlackList']
// Phase 15.2 (Task 76) — the accounting Sarfasl codes from the /Customer
// response. BedSarfasl is the VERIFIED field name (Task 75 discovery: the
// GetCustPay `code` parameter takes this value — the live Kardex contract
// of Phase 15.2 consumes the same account code). Additional casings are
// documented ASSUMPTIONs like every other K_ list; the /test probe's
// firstRecordKeys shows what the real service returns.
const K_BED_SARFASL = ['BedSarfasl', 'bedSarfasl', 'Bed_Sarfasl', 'bed_sarfasl', 'BedSarfaslCode', 'bedSarfaslCode']
const K_BES_SARFASL = ['BesSarfasl', 'besSarfasl', 'Bes_Sarfasl', 'bes_sarfasl', 'BesSarfaslCode', 'besSarfaslCode']
// ── Phase 15.5 (Task 79) — the counterparty-type flags of the /Customer
// response (all documented in the official PDF §Customer): they drive the
// Bed/Bes Sarfasl choice for GetCustPay. CustType is captured as evidence
// only — its 0/1 semantics are NOT documented (the PDF names it «نوع
// بدهکاری/بستانکاری» without saying which value is which), so it NEVER
// decides the selection; only the explicitly-documented flags do.
const K_IS_PURCHASER = ['IsPurchaser', 'isPurchaser', 'Purchaser', 'purchaser']
const K_IS_SELLER = ['IsSeller', 'isSeller', 'Seller', 'seller']
const K_IS_VASETEH = ['IsVaseteh', 'isVaseteh', 'Vaseteh', 'vaseteh']
const K_CUST_TYPE = ['CustType', 'custType', 'cust_type']

const P_ERP = ['ErpCode', 'erpCode', 'Erpcode']
const P_CODE = ['Code', 'code', 'a_Code']
const P_NAME = ['Name', 'name', 'a_Name', 'ProductName']
const P_FEW = ['Few', 'few', 'Unit', 'unit', 'uniterpcode']
const P_BUY = ['BuyPrice', 'buyprice', 'buyPrice']
const P_SELL = ['SellPrice', 'sellprice', 'sellPrice', 'sel_Price', 'SelPrice']
const P_GROUP = ['m_groupname', 'MainGroupName', 'mainGroupName', 'GroupName', 'groupName', 's_groupname']

const I_ERP = ['ErpCode', 'erpCode', 'Erpcode']
const I_CODE = ['Code', 'code', 'fac_Code', 'InvoiceNo', 'invoiceNo']
const I_CUST_ERP = ['CustomerErpCode', 'customerErpCode', 'C_ErpCode', 'ErpCode_C', 'CustErpCode', 'custErpCode']
const I_DATE = ['Date', 'date', 'FacDate', 'InvDate', 'invDate']
const I_TOTAL = ['SumPrice', 'sumPrice', 'Sum', 'Total', 'total', 'Price']
const I_DISCOUNT = ['SumDiscount', 'sumDiscount', 'Scot', 'scot', 'Discount', 'discount']
const I_TYPE = ['Type', 'type', 'fac_Type']

const PAY_CODE = ['Code', 'code', 'SanadCode', 'sanadCode', 'DocCode']
const PAY_NAME = ['Name', 'name', 'Comment', 'comment', 'Description']
const PAY_PRICE = ['Price', 'price', 'Amount', 'amount']
const PAY_DATE = ['Date', 'date', 'DocDate', 'docDate']
const PAY_MANDEH = ['Mandeh', 'mandeh', 'Mande', 'Balance']

/** Payment requests are PER-CUSTOMER — be polite between them. */
const PAYMENT_DELAY_MS = 200
/** Per-customer payment pacing (default 200 ms — unchanged). The env knob
 *  MEDPAD_HOLOO_PAYMENT_DELAY_MS exists ONLY so the audit suite can run a
 *  live-scale (2,300-customer) payments loop without crawling; production
 *  NEVER sets it. Pacing itself is unchanged on every real deployment. */
function paymentDelayMs(): number {
  const n = Number(process.env.MEDPAD_HOLOO_PAYMENT_DELAY_MS)
  return Number.isFinite(n) && n >= 0 ? n : PAYMENT_DELAY_MS
}
/** Hard cap of per-customer payment fetches in ONE run (initial sync of a
 *  very large book must not hammer the service for hours). */
const PAYMENT_MAX_CUSTOMERS = 5000
/** Heartbeat cadence inside the payments loop (liveness evidence). */
const HEARTBEAT_EVERY = 20

// ── Phase 15.5 (Task 79) — invoice date windows ─────────────────────
// The DOCUMENTED read contract (official PDF «لیست فاکتورها» + the kiarad
// read contract on the newer route): GET /Invoice/Invoice with `type` +
// `date.from` + `date.to`. A paramless call makes the service build the
// report over EVERY invoice of EVERY year — the exact cause of the owner's
// live 30 s timeout. The sync therefore ALWAYS sends a bounded window;
// the windows are CONSECUTIVE (no gap, no overlap: window i's `to` is the
// day before window i+1's `from`, both inclusive on the wire).
const DAY_MS = 86_400_000

/** YYYY-MM-DD (UTC) — the wire date format the kiarad production script
 *  sends for `date.from`/`date.to`. */
function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** Consecutive invoice windows over [today − lookback, today]: every
 *  window covers `windowDays` days, the LAST one is clamped to today. The
 *  oldest window comes FIRST (chronological processing). A window's
 *  `from` is ALWAYS the day after the previous window's `to` — overlap and
 *  gaps are structurally impossible. Exported for unit-style assertions in
 *  the audit suites (window arithmetic never drifts). */
export function invoiceWindows(
  today: Date,
  lookbackDays: number,
  windowDays: number,
): Array<{ from: string; to: string }> {
  const startOfToday = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())
  const first = startOfToday - (lookbackDays - 1) * DAY_MS // inclusive oldest day
  return windowsBetween(new Date(first), new Date(startOfToday), windowDays)
}

/** Phase 15.6 — consecutive bounded windows over an ARBITRARY inclusive
 *  [fromDay, toDay] range (the same no-gap/no-overlap arithmetic the full
 *  lookback battery uses, now also driving the INCREMENTAL invoice reads:
 *  [checkpoint − overlap + 1 … today]). Exported for the audit suites. */
export function windowsBetween(
  fromDay: Date,
  toDay: Date,
  windowDays: number,
): Array<{ from: string; to: string }> {
  const from = Date.UTC(fromDay.getUTCFullYear(), fromDay.getUTCMonth(), fromDay.getUTCDate())
  const to = Date.UTC(toDay.getUTCFullYear(), toDay.getUTCMonth(), toDay.getUTCDate())
  const out: Array<{ from: string; to: string }> = []
  if (to < from || windowDays < 1) return out
  for (let wFrom = from; wFrom <= to; wFrom += windowDays * DAY_MS) {
    const wTo = Math.min(wFrom + (windowDays - 1) * DAY_MS, to)
    out.push({ from: isoDay(new Date(wFrom)), to: isoDay(new Date(wTo)) })
    if (wTo === to) break // clamped — the battery is complete
  }
  return out
}

// ── Phase 15.6 (Task 80) — durable per-source checkpoints ────────────
// HolooSyncState: one row per source ('customers' | 'products' |
// 'invoices' | 'payments'). The JSON `checkpoint` carries the source's
// window edges + last-full timestamps. RULES (the phase's mandate):
//   * a checkpoint advances ONLY after that source's batch was processed
//     and committed (lastSuccessAt) — never past a failed/incomplete batch;
//   * a failed source leaves its own row untouched and never touches the
//     other sources' rows (per-source isolation);
//   * boot migrations never reset anything; the reset is an explicit
//     authorized admin action (reset-sync-state route);
//   * writes are serialized behind the single-run guard (in-process), and
//     each advance is a single-row upsert — safe on retry, idempotent in
//     effect (re-running a window re-covers the overlap and dedups).
export type HolooSourceKey = 'customers' | 'products' | 'invoices' | 'payments'

/** The persisted checkpoint JSON (v1). Defensive parsing everywhere — a
 *  corrupt/legacy value degrades to 'no checkpoint' → a full fetch, never
 *  a crash and never a silently-missed window. */
export interface HolooSourceCheckpoint {
  v: 1
  /** ISO day (YYYY-MM-DD) of the last successfully processed window's
   *  INCLUSIVE end — the resume edge for the windowed sources. */
  windowTo?: string
  /** ISO timestamp of the last successful FULL fetch of this source. */
  lastFullAt?: string
  /** ISO timestamp of the last successful (possibly windowed) fetch. */
  lastWindowAt?: string
  /** bookkeeping: last successful pass's received count (diagnostics). */
  lastReceived?: number
}

function parseCheckpointJson(s: string | null | undefined): HolooSourceCheckpoint | null {
  if (!s) return null
  try {
    const v = JSON.parse(s) as Partial<HolooSourceCheckpoint> & { v?: unknown }
    if (!v || typeof v !== 'object' || v.v !== 1) return null
    const cp: HolooSourceCheckpoint = { v: 1 }
    if (typeof v.windowTo === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.windowTo)) cp.windowTo = v.windowTo
    if (typeof v.lastFullAt === 'string') cp.lastFullAt = v.lastFullAt
    if (typeof v.lastWindowAt === 'string') cp.lastWindowAt = v.lastWindowAt
    if (typeof v.lastReceived === 'number' && Number.isFinite(v.lastReceived)) cp.lastReceived = v.lastReceived
    return cp
  } catch {
    return null
  }
}

/** Read a source's checkpoint (null = none yet → full fetch). */
export async function getHolooSyncCheckpoint(source: HolooSourceKey): Promise<HolooSourceCheckpoint | null> {
  try {
    const row = await db.holooSyncState.findUnique({ where: { source } })
    return parseCheckpointJson(row?.checkpoint)
  } catch {
    return null // table not there yet / row unreadable → full fetch (safe)
  }
}

/** Persist a checkpoint + stamp lastSuccessAt. Called ONLY after the
 *  source's data batch was processed and committed.
 *  Phase 15.7 (Task 2.2) — a checkpoint write is NO LONGER silently
 *  swallowed: on failure the function returns the SAFE error message
 *  (null = saved) and the caller marks the section `checkpoint_failed`
 *  (its own visible state, distinct from the fetch/processing state) and
 *  demotes the section to at most 'partial' so a run with an unsaved
 *  checkpoint is never reported as a complete success. Data safety is
 *  unchanged: the data rows were already committed BEFORE this call, so
 *  nothing is lost — only the resume edge failed to advance, and the next
 *  run re-covers the same window idempotently (upserts by the stable key,
 *  never duplicates). */
async function saveHolooSyncCheckpoint(source: HolooSourceKey, cp: HolooSourceCheckpoint): Promise<string | null> {
  const now = new Date()
  try {
    await db.holooSyncState.upsert({
      where: { source },
      update: { checkpoint: JSON.stringify(cp), lastSuccessAt: now, lastAttemptAt: now, updatedAt: now },
      create: { source, checkpoint: JSON.stringify(cp), lastSuccessAt: now, lastAttemptAt: now, updatedAt: now },
    })
    return null
  } catch (e) {
    // honesty over silence: the SAFE (credential-free) message is returned
    // to the caller — surfaced in the section report + run errors, never
    // swallowed, and never fatal for the data already saved.
    return holooSafeError(e)
  }
}

/** Apply the Phase 15.7 checkpoint-failure verdict to a section: the
 *  section keeps its fetch/processing counters but its state degrades to
 *  'partial' (a run with an unsaved checkpoint is NOT a complete success)
 *  and a distinct `checkpoint: 'checkpoint_failed'` marker + Persian note
 *  + run error make the cause visible. Returns true when applied. */
function applyCheckpointFailure(
  sec: HolooSectionReport,
  sourceFa: string,
  safeErr: string | null,
  addError: (e: unknown) => void,
): boolean {
  sec.checkpoint = 'checkpoint_failed'
  const why = safeErr ? ` (${safeErr})` : ''
  const msg = `ذخیره ایستگاه افزایشی منبع «${sourceFa}» ناموفق بود${why} — داده‌های همین اجرا ذخیره شده اما ایستگاه جلو نرفت؛ اجرای بعدی همان بازه را دوباره پوشش می‌دهد (بدون رکورد تکراری)`
  sec.note = sec.note ? `${sec.note}؛ ${msg}` : msg
  if (sec.status === 'success') sec.status = 'partial'
  addError(msg)
  return true
}

/** Record an attempt WITHOUT advancing the window (a failed/incomplete
 *  source leaves its checkpoint edge exactly where it was). */
async function markHolooSyncAttempt(source: HolooSourceKey): Promise<void> {
  const now = new Date()
  try {
    await db.holooSyncState.upsert({
      where: { source },
      update: { lastAttemptAt: now, updatedAt: now },
      create: { source, lastAttemptAt: now, updatedAt: now },
    })
  } catch {
    /* best-effort liveness evidence only */
  }
}

/** The authorized checkpoint reset (admin route only). Returns the number
 *  of rows removed. NEVER called by the sync itself or by boot. */
export async function resetHolooSyncState(source?: HolooSourceKey): Promise<number> {
  try {
    if (source) {
      const r = await db.holooSyncState.deleteMany({ where: { source } })
      return r.count
    }
    const r = await db.holooSyncState.deleteMany({})
    return r.count
  } catch {
    return 0
  }
}

/** The per-source state as exposed to the status view (sanitized). */
export interface HolooSourceStateView {
  source: HolooSourceKey
  lastSuccessAt: string | null
  lastAttemptAt: string | null
  checkpoint: HolooSourceCheckpoint | null
}

export async function holooSourceStates(): Promise<HolooSourceStateView[]> {
  try {
    const rows = await db.holooSyncState.findMany()
    return rows.map((r) => ({
      source: r.source as HolooSourceKey,
      lastSuccessAt: r.lastSuccessAt ? r.lastSuccessAt.toISOString() : null,
      lastAttemptAt: r.lastAttemptAt ? r.lastAttemptAt.toISOString() : null,
      checkpoint: parseCheckpointJson(r.checkpoint),
    }))
  } catch {
    return []
  }
}

/** Is a periodic FULL reconciliation due for this source?
 *  Phase 15.7 (Task 2.1) — the order of these two checks is the FIX:
 *  a MISSING lastFullAt (no successful full pass EVER — first run after
 *  install/upgrade) is ALWAYS due, even when reconcileDays = 0. The zero
 *  value only disables the PERIODIC pass AFTER a successful full pass.
 *  Pre-15.7 the `reconcileDays <= 0` check came first, so a fresh install
 *  with reconcileDays=0 skipped its FIRST full pass and jumped straight
 *  to windowed reads over a book it had never read — banned. Semantics:
 *    No successful full pass (no lastFullAt) => full pass REQUIRED;
 *    successful full pass + reconcileDays = 0 => no periodic full pass.
 *  lastFullAt itself is stamped ONLY by a genuinely-COMPLETED full pass
 *  (a failed/partial one leaves it unset — the next run retries), and an
 *  incremental/window pass NEVER stamps it (see the section code below). */
function fullReconcileDue(cp: HolooSourceCheckpoint | null, reconcileDays: number): boolean {
  if (!cp?.lastFullAt) return true // never had a successful full pass → due NOW
  if (reconcileDays <= 0) return false // zero disables only the PERIODIC pass
  const last = Date.parse(cp.lastFullAt)
  if (!Number.isFinite(last)) return true // corrupt timestamp → honestly due
  return Date.now() - last > reconcileDays * DAY_MS
}

/** The incremental window for a windowed source:
 *  [windowTo − (overlap − 1) days … today] (inclusive both ends — the
 *  overlap re-covers the edge; dedup by the stable key makes it safe).
 *  Returns null when there is no checkpoint (a full fetch is needed). */
function incrementalWindow(
  cp: HolooSourceCheckpoint | null,
  overlapDays: number,
  today: Date,
): { from: string; to: string } | null {
  if (!cp?.windowTo) return null
  const startOfToday = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())
  const cpDay = Date.parse(cp.windowTo)
  if (!Number.isFinite(cpDay)) return null
  const cpEdge = Math.min(Math.floor(cpDay / DAY_MS) * DAY_MS, startOfToday) // never in the future
  const from = cpEdge - Math.max(0, overlapDays - 1) * DAY_MS
  if (from > startOfToday) return null // nothing new to cover yet
  return { from: isoDay(new Date(from)), to: isoDay(new Date(startOfToday)) }
}

// ── Phase 15.5 (Task 79) — the Sarfasl choice for GetCustPay ─────────
// The documented GetCustPay parameter is `code` = کد سرفصل (official PDF:
// `?code=1030003`) — NEVER the customer ErpCode. The counterparty's real
// Sarfasl codes arrive in the /Customer response itself (BedSarfasl =
// سرفصل بدهکاری, BesSarfasl = سرفصل بستانکاری). Which side is THE account
// of a given counterparty depends on its type (documented flags):
//   purchaser (خریدار) → debit account first (Bed) — the customer-as-debtor
//   relationship, MedPad's normal case (fall back to Bes when Bed is empty)
//   seller/provider (فروشنده) → credit account first (Bes), Bed fallback
//   vaseteh / unknown / both flags → Bed first (the customer-360 semantics
//     mirror RECEIVABLES), Bes fallback
// CustType is deliberately NOT a selector (its 0/1 mapping is undocumented).
// The choice + counters are echoed in the section report (evidence, not
// guesswork hidden in code); the live battery's P2 probes (Bed side + Bes
// side) settle the real-service behavior on the owner's deployment.
export interface SarfaslChoice {
  sarfasl: string | null
  side: 'bed' | 'bes' | null
}
export function chooseSarfasl(
  bedSarfasl: string | null,
  besSarfasl: string | null,
  isPurchaser: boolean,
  isSeller: boolean,
): SarfaslChoice {
  const bed = bedSarfasl?.trim() || null
  const bes = besSarfasl?.trim() || null
  const bedFirst = isPurchaser || !isSeller // purchaser OR vaseteh/unknown → debit-side first
  if (bedFirst) {
    if (bed) return { sarfasl: bed, side: 'bed' }
    if (bes) return { sarfasl: bes, side: 'bes' }
  } else {
    if (bes) return { sarfasl: bes, side: 'bes' }
    if (bed) return { sarfasl: bed, side: 'bed' }
  }
  return { sarfasl: null, side: null }
}

// ── Phase 15.7 (Task 2.3) — the precise GetCustPay response classification
//
// The owner's live evidence (Phase 15.5): 2,298 requests answered HTTP 200
// with the body `{}` — the old code counted that as "unrecognized" at best
// or nothing at all, with no per-request evidence of WHAT came back. The
// sync now classifies EVERY per-Sarfasl response into EXACTLY one of TEN
// states before any processing decision, and publishes the class of each
// request (counters + per-request diagnostics for the failed/unknown ones
// only — no credentials, no PII, no response VALUES are ever logged).
export type GetCustPayClass =
  | 'valid_records'      // 200 + recognized business list with ≥1 payment record
  | 'valid_no_records'   // 200 + recognized list, but NO record carries payment fields
  | 'valid_empty_list'   // 200 + recognized EMPTY business list (e.g. {"CustPay":[]})
  | 'empty_object'       // 200 + `{}` — UNKNOWN (NOT proof of a zero balance!)
  | 'null_body'          // 200 + literal null
  | 'string_body'        // 200 + a string body (no known contract)
  | 'unknown_structure'  // 200 + an object we cannot map to any known contract
  | 'service_error'      // 200 + a service error envelope (State/ErrorCode/…)
  | 'http_error'         // non-2xx HTTP status (fetch threw)
  | 'timeout'            // network timeout (fetch threw)

export const GETCUSTPAY_CLASSES: readonly GetCustPayClass[] = [
  'valid_records', 'valid_no_records', 'valid_empty_list', 'empty_object',
  'null_body', 'string_body', 'unknown_structure', 'service_error',
  'http_error', 'timeout',
]

export const GETCUSTPAY_CLASSES_FA: Record<GetCustPayClass, string> = {
  valid_records: 'پاسخ معتبر دارای رکورد پرداخت',
  valid_no_records: 'پاسخ معتبر بدون رکورد پرداخت',
  valid_empty_list: 'پاسخ معتبر خالی',
  empty_object: 'پاسخ خالی {} (ناشناخته)',
  null_body: 'پاسخ null',
  string_body: 'پاسخ رشته‌ای',
  unknown_structure: 'ساختار ناشناخته',
  service_error: 'خطای سرویس',
  http_error: 'خطای HTTP',
  timeout: 'مهلت پاسخ (Timeout)',
}

/** The service-error envelope keys (case-insensitive; a 200 body whose
 *  keys are a subset of these and carry no business wrapper). */
const SERVICE_ERROR_KEYS = new Set(['state', 'errorcode', 'error', 'message', 'err', 'errormessage'])
/** STRONG payment-record field hints (case-insensitive). A record counts
 *  as a PAYMENT record only when it carries one of these amount/balance-
 *  bearing fields — the documented GetCustPay record is exactly
 *  {Code, Name, Price, Date, Mandeh} (official PDF §9), so `price` and
 *  `mandeh` are THE strong hints; the rest are documented Holoo money
 *  fields observed on sibling endpoints (Kardex Bed/Bes, Customer
 *  Mandeh/Credit). Mission §4.4: an identity-only field (name/code/date/
 *  comment/description) is NOT proof of a valid payment record. */
const PAYMENT_FIELD_STRONG = new Set([
  'price', 'mandeh', 'mande', 'amount', 'balance', 'bed', 'bes',
  'credit', 'debit', 'bedehkari', 'bestankari',
])
/** WEAK identity fields — recognized but never sufficient alone (they
 *  exist on almost every Holoo record of every kind). Kept as an explicit
 *  list so the policy is auditable, not implicit. */
const PAYMENT_FIELD_WEAK = new Set([
  'code', 'name', 'date', 'docdate', 'sanadcode', 'doccode',
  'comment', 'description',
])
/** (Phase 17 — the pre-17 single flat list mixed strong and weak hints:
 *  a bare {name/code} record was counted as a payment record. Fixed.) */

/** Classify ONE GetCustPay response body + extraction result.
 *  Pure (no IO) — exported for unit tests. The HTTP-status dimension is
 *  folded in by the caller (http_error/timeout only arrive as throws). */
export function classifyGetCustPayBody(
  raw: unknown,
  extraction: { kind: string; count: number },
): GetCustPayClass {
  if (raw === null) return 'null_body'
  if (typeof raw === 'string') return 'string_body'
  if (Array.isArray(raw)) {
    // a direct array IS the documented business list
    if (raw.length === 0) return 'valid_empty_list'
    const objItems = raw.filter(isPlainObject)
    return objItems.length > 0 && hasPaymentRecords(objItems) ? 'valid_records' : 'valid_no_records'
  }
  if (typeof raw !== 'object') return 'unknown_structure' // number/boolean/…
  const keys = Object.keys(raw as Record<string, unknown>)
  if (keys.length === 0) return 'empty_object' // `{}` — NEVER a zero-balance proof
  const lower = keys.map((k) => k.toLowerCase())
  // service-error envelope: all keys are error-ish and no business wrapper
  const allService = lower.every((k) => SERVICE_ERROR_KEYS.has(k))
  if (allService) return 'service_error'
  // recognized extraction paths (array/wrapped/single) → the business list
  if (extraction.kind === 'array' || extraction.kind === 'wrapped' || extraction.kind === 'single') {
    if (extraction.count === 0) return 'valid_empty_list'
    const items = extractItems(raw)
    return hasPaymentRecords(items) ? 'valid_records' : 'valid_no_records'
  }
  return 'unknown_structure'
}

function hasPaymentRecords(items: Record<string, unknown>[]): boolean {
  // Phase 17 — a STRONG hint (price/mandeh/balance-bearing field) is
  // required; weak identity fields (name/code/date/comment…) alone no
  // longer certify a payment record (mission §4.4). Record-level payment
  // validity and Mandeh-level balance usability stay SEPARATE decisions
  // (mission §4.5): a valid_records class never implies a valid Mandeh.
  return items.some((rec) =>
    Object.keys(rec).some((k) => PAYMENT_FIELD_STRONG.has(k.toLowerCase())))
}

/** One FAILED/UNKNOWN per-Sarfasl request's structured diagnostic — the
 *  11 evidence items of the Phase 15.7 Task 2.3 contract (Phase 17 adds
 *  five more), all non-sensitive (field NAMES and counts only — never
 *  values, never the Authorization header, never the response body). */
export interface GetCustPayDiag {
  /** the requested Sarfasl account code (an accounting code, not PII) */
  sarfasl: string
  /** HTTP status (null = request threw before a response) */
  httpStatus: number | null
  /** JS type of the parsed body: object/array/string/null/number/… */
  bodyType: string
  /** top-level key NAMES (≤8 — DISPLAY slice only) */
  keys: string[]
  /** top-level key count — THE REAL TOTAL, independent of the ≤8 display
   *  slice (Phase 17 mission §5.3: the pre-17 code derived keyCount from
   *  the sliced array, so >8-key bodies reported keyCount=8 — fixed) */
  keyCount: number
  /** records present in the response as received (null = unknowable) */
  received: number | null
  /** extracted (valid, plain-object) record count */
  extracted: number
  /** approximate body length (JSON.stringify length — size evidence) */
  bodyLen: number
  /** the assigned classification */
  klass: GetCustPayClass
  /** why nothing was applied (short Persian reason) */
  reason: string
  /** how many customers share this Sarfasl (affected scope) */
  customers: number
  /** ── Phase 17 additions (mission §5.5 — full metadata per sample) ── */
  /** which account side this Sarfasl was chosen from (bed/bes evidence) */
  side: 'bed' | 'bes'
  /** total wall time of the request INCLUDING retries+backoff (ms) */
  elapsedMs: number
  /** pure HTTP round-trip of the LAST attempt (ms; -1 = never answered) */
  httpMs: number
  /** request attempts actually made (1 = no retry; >1 = retried) */
  attempts: number
  /** chart cross-check: does this Sarfasl exist in the live GetSarfasl
   *  chart? (null = chart unavailable this run) — the root-cause
   *  discriminator for `{}` responses (mission §2) */
  chartHit: 'in' | 'out' | null
  /** how the chart membership matched: exact string | numeric (leading-
   *  zero-insensitive) form | null (no chart / no hit) */
  chartForm: 'exact' | 'numeric' | null
}

export const GETCUSTPAY_DIAG_CAP = 40

// ── Phase 17 (mission §5.2/§6) — the payment-section aggregates ──────
/** EXPLICIT totals — kept SEPARATE from the ≤40 stored samples so the UI
 *  and the report can never mistake "samples shown" for "total events"
 *  (mission §5.2: the total of failed/unknown answers must be visible
 *  independently of the stored-sample count). */
export interface GetCustPayTotals {
  /** total GetCustPay requests dispatched in this run */
  requests: number
  /** requests answered a VALID class (records/empty-list/no-records) */
  valid: number
  /** requests answered an UNKNOWN/ERROR class */
  unknown: number
  /** requests answered literally `{}` (the owner's live signature) */
  emptyObject: number
  /** diagnostics actually STORED (≤ GETCUSTPAY_DIAG_CAP) */
  samples: number
  /** diagnostics NOT stored because the cap was reached */
  dropped: number
  /** requests that answered `{}` for a Sarfasl ABSENT from the live
   *  GetSarfasl chart (evidence: the code does not exist as an account —
   *  the same signature the pre-15.5 ErpCode requests produced) */
  emptyOutOfChart: number
  /** requests that answered `{}` for a Sarfasl PRESENT in the chart
   *  (evidence: the account EXISTS — `{}` here is no-payment-data) */
  emptyInChart: number
  /** requests whose Sarfasl was absent from the chart (any class) */
  outOfChart: number
  /** the live chart fetch itself: 'fetched' | 'failed' (evidence-only) */
  chart: 'fetched' | 'failed'
}

/** Per-run payment timing statistics (mission §6.1–§6.3) — measured, not
 *  modeled: per-request HTTP elapsed, pacing delay, processing, retries. */
export interface GetCustPayTiming {
  count: number
  /** per-request HTTP elapsed (final attempt) — milliseconds */
  httpMs: {
    mean: number; median: number; p90: number; p95: number; p99: number
    min: number; max: number
  }
  /** sum of ALL pacing sleeps (the fixed-delay cost of the run) */
  totalDelayMs: number
  /** sum of ALL HTTP round-trips (final attempts) */
  totalHttpMs: number
  /** sum of response processing + DB writes */
  totalProcMs: number
  /** concurrency actually used (1 = sequential, the default) */
  concurrency: number
  /** configured transient retry budget (0 = off) */
  retries: number
  /** requests that needed ≥1 retry to answer */
  retriedRequests: number
  /** dispatch-dedupe proof: requests actually sent per unique Sarfasl */
  duplicateDispatchBlocked: number
}

/** percentiles over the sorted array (nearest-rank); count=0 → all zeros */
function timingStats(a: number[]): { mean: number; median: number; p90: number; p95: number; p99: number; min: number; max: number } {
  if (!a.length) return { mean: 0, median: 0, p90: 0, p95: 0, p99: 0, min: 0, max: 0 }
  const s = [...a].sort((x, y) => x - y)
  const at = (q: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]
  const mean = Math.round(a.reduce((x, y) => x + y, 0) / a.length)
  return { mean, median: at(0.5), p90: at(0.9), p95: at(0.95), p99: at(0.99), min: s[0], max: s[s.length - 1] }
}

// ── Phase 17 (mission §2) — the Sarfasl chart cross-check ────────────
/** The live chart of accounts, fetched ONCE per payments section via the
 *  DOCUMENTED paramless `GET /Report/GetSarfasl` (the owner's own battery
 *  has already verified it live: HTTP 200, the full account list). It is
 *  EVIDENCE ONLY — it never writes anything and never gates the sync: a
 *  failed chart fetch just disables the cross-check for this run. */
interface SarfaslChart {
  ok: boolean
  count: number
  exact: Set<string>
  numeric: Set<string>
  error?: string
}

async function fetchSarfaslChart(client: HolooClient): Promise<SarfaslChart> {
  try {
    const res = await client.get('Report/GetSarfasl', {})
    const exact = new Set<string>()
    const numeric = new Set<string>()
    for (const item of res.items) {
      const c = item && typeof item === 'object' ? String((item as Record<string, unknown>)['Code'] ?? (item as Record<string, unknown>)['code'] ?? '') : ''
      const t = c.trim()
      if (!t) continue
      exact.add(t)
      const n = t.replace(/[^0-9]/g, '').replace(/^0+/, '')
      if (n) numeric.add(n)
    }
    return { ok: exact.size > 0, count: exact.size, exact, numeric }
  } catch (e) {
    return { ok: false, count: 0, exact: new Set<string>(), numeric: new Set<string>(), error: holooSafeError(e) }
  }
}

/** membership test: 'exact' | 'numeric' (leading-zero-insensitive) | 'out' */
function chartMembership(chart: SarfaslChart | null, sarfasl: string): { hit: 'in' | 'out'; form: 'exact' | 'numeric' | null } {
  if (!chart || !chart.ok) return { hit: 'out', form: null }
  const t = sarfasl.trim()
  if (chart.exact.has(t)) return { hit: 'in', form: 'exact' }
  const n = t.replace(/[^0-9]/g, '').replace(/^0+/, '')
  if (n && chart.numeric.has(n)) return { hit: 'in', form: 'numeric' }
  return { hit: 'out', form: null }
}

// ── Phase 17 (mission §6.5–§6.8) — bounded concurrency + retry knobs ──
/** Allowed concurrency values — deliberately conservative (1/2/4); the
 *  default 1 is byte-compatible with the pre-17 sequential behavior. The
 *  owner opts in ONLY after evaluating their own service capacity. */
export const PAYMENT_CONCURRENCY_ALLOWED: readonly number[] = [1, 2, 4]
/** Retry budget bounds (transient timeout/network only; default 0 = off —
 *  the pre-17 behavior). `{}`/unknown/HTTP classes are NEVER retried
 *  (they are answers, not transient faults). */
export const PAYMENT_RETRIES_MAX = 2

/** The Persian reason for a classification outcome (why nothing/only
 *  partial evidence was applied to the balance). */
export function getGetCustPayReasonFa(k: GetCustPayClass): string {
  switch (k) {
    case 'valid_records': return 'رکوردها استخراج و ذخیره شد'
    case 'valid_no_records': return 'ساختار معتبر بود اما رکوردی با فیلد پرداخت نداشت — ماندهٔ قبلی دست نخورد'
    case 'valid_empty_list': return 'لیست خالی معتبر — ماندهٔ قبلی دست نخورد (خالی به‌عنوان صفر تعبیر نشد)'
    case 'empty_object': return 'پاسخ {} ناشناخته است — به‌عنوان ماندهٔ صفر تفسیر نشد و دادهٔ قبلی حفظ شد'
    case 'null_body': return 'پاسخ null — دادهٔ قبلی حفظ شد'
    case 'string_body': return 'پاسخ رشته‌ای بدون قرارداد — دادهٔ قبلی حفظ شد'
    case 'unknown_structure': return 'ساختار پاسخ شناسایی نشد — دادهٔ قبلی حفظ شد'
    case 'service_error': return 'سرویس خطا گزارش کرد — دادهٔ قبلی حفظ شد'
    case 'http_error': return 'درخواست با خطای HTTP ناموفق بود — دادهٔ قبلی حفظ شد'
    case 'timeout': return 'درخواست در مهلت زمانی جواب نگرفت — دادهٔ قبلی حفظ شد'
  }
}

export function parseHolooDate(v: unknown, fallback: Date): Date {
  if (v === null || v === undefined) return fallback
  if (typeof v === 'number' && Number.isFinite(v)) {
    return new Date(v > 1e12 ? v : v * 1000) // ms vs s
  }
  const s = String(v).trim()
  if (!s) return fallback
  const m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
  if (m) {
    const y = Number(m[1])
    const mo = Number(m[2])
    const d = Number(m[3])
    if (y > 1500) {
      const t = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z')
      return Number.isNaN(t) ? new Date(Date.UTC(y, mo - 1, d)) : new Date(t)
    }
    if (y >= 1200 && y <= 1500) {
      // Jalali string like 1403/08/15 → Gregorian (existing lib/jalali)
      try {
        const [gy, gm, gd] = toGregorian(y, mo, d)
        return new Date(Date.UTC(gy, gm - 1, gd))
      } catch {
        return fallback
      }
    }
  }
  const t = Date.parse(s)
  return Number.isNaN(t) ? fallback : new Date(t)
}

/** Persian-aware name normalization for the one-time link heuristic. */
function normalizeName(s: string): string {
  return s
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/أ/g, 'ا')
    .replace(/إ/g, 'ا')
    .replace(/آ/g, 'ا')
    .replace(/ة/g, 'ه')
    .toLowerCase()
}

// ── run state (single process — the Next.js standalone server) ───────
interface HolooRunGuard {
  __medpadHolooRunning?: boolean
  __medpadHolooTimer?: ReturnType<typeof setInterval>
}
const guard = globalThis as unknown as HolooRunGuard

export function isSyncRunning(): boolean {
  return guard.__medpadHolooRunning === true
}

// ── Phase 14 (Task 72) — the per-section report ────────────────────────
//
// One report per source (customers / products / invoices / payments).
// Counters have EXACT, disjoint meanings — a record is counted in ONE
// category per section:
//   received     records present in the response (raw array length;
//                null = unknown — the structure was unrecognizable)
//   valid        plain-object records the extractor could read
//   duplicates   records whose business key was already seen IN THIS SAME
//                response (processed too — last occurrence wins; the DB
//                never gains duplicate rows because upserts are keyed)
//   checked      records with a USABLE business key that entered the
//                compare/upsert path (checked = created + updated +
//                unchanged + deactivated is NOT guaranteed when a record
//                errors after being counted — checked counts entries)
//   created      new rows inserted
//   updated      existing rows changed (contentHash differs)
//   unchanged    existing rows byte-identical (only lastSyncedAt touched)
//   deactivated  rows whose explicit Holoo inactivity flag turned them
//                inactive (ONLY with an explicit report — never absence)
//   skipped      valid records WITHOUT a usable key (no ErpCode / no
//                invoice identity) — a data-quality skip, not an error
//   recordErrors records whose processing THREW (or an invoice with no
//                linkable MedPad customer) — never silently swallowed
export interface HolooSectionReport {
  status: 'success' | 'partial' | 'error' | 'not_run'
  /** safe Persian note (why not_run / which invoice path answered / …) */
  note?: string
  startedAt: string
  finishedAt: string | null
  /** duration of the service fetch itself (null = not attempted/unknown) */
  fetchMs: number | null
  /** HTTP status of the fetch when available */
  httpStatus: number | null
  /** ── Phase 15.6 — which retrieval strategy THIS run used (honest
   *  disclosure: a windowed read is a bounded incremental REQUEST, a full
   *  fetch re-reads everything on the network). Persian labels in the UI. */
  strategy?: 'full' | 'window' | 'window-fallback' | 'full-lookback' | 'incremental-windows' | 'full-accounts' | 'changed-accounts'
  received: number | null
  valid: number | null
  duplicates: number
  checked: number
  created: number
  updated: number
  unchanged: number
  skipped: number
  recordErrors: number
  deactivated: number
  /** passive pagination evidence (Phase 14 stage 3) */
  pagination?: HolooPaginationInfo
  /** payments-only: per-customer report targets attempted */
  customers?: number
  /** payments-only: per-customer report fetches that failed */
  fetchErrors?: number
  /** ── Phase 15.5 — the invoice window battery. One entry per consecutive
   *  date window actually queried (bounded: ≤ 60 entries — the note carries
   *  the total when more). Each window's result is INDEPENDENT: a failed
   *  window never touches already-stored rows. Only present for the
   *  invoices section. */
  windows?: HolooInvoiceWindowReport[]
  /** ── Phase 15.5 — payments-only evidence counters: how the Sarfasl
   *  targets were chosen ( Bed-first vs Bes-first per the documented
   *  counterparty-type rule) and how many ErpCustomer rows could NOT be
   *  queried at all (no usable Sarfasl — an honest skip, never a request). */
  sarfaslBed?: number
  sarfaslBes?: number
  noSarfasl?: number
  /** ── Phase 15.7 (Task 2.2) — the checkpoint write's OWN state, reported
   *  independently of the fetch/process status above:
   *  'saved'          the resume edge + lastFullAt advanced durably;
   *  'checkpoint_failed' the data batch was processed but the checkpoint
   *                   write failed (see note + errors — next run re-covers
   *                   the window idempotently). Absent = no checkpoint
   *  semantics for this section/pass (not_run / changed-accounts passes). */
  checkpoint?: 'saved' | 'checkpoint_failed'
  /** ── Phase 15.7 (Task 2.3) — payments-only: the GetCustPay response
   *  classification counters (10 classes; see GETCUSTPAY_CLASSES_FA) and
   *  per-request diagnostics for the FAILED/UNKNOWN requests only (bounded,
   *  credential/PII-free: sarfasl code, http status, shape, keys, counts). */
  payClasses?: Record<string, number>
  payDiag?: GetCustPayDiag[]
  /** ── Phase 15.7 (Task 2.4) — payments-only: the Sarfasl codes whose
   *  request failed (bounded ≤ 40) — per-sarfasl errors are individually
   *  visible and retryable on the next pass, and they never affect the
   *  other Sarfasls' stored results. */
  failedSarfasls?: string[]
  /** ── Phase 17 (mission §5.2) — payments-only: the EXPLICIT totals,
   *  kept separate from the ≤40 stored payDiag samples (requests, valid,
   *  unknown, real-{} count, samples stored, samples dropped, and the
   *  chart cross-check evidence for the `{}` root-cause discriminator). */
  payTotals?: GetCustPayTotals
  /** ── Phase 17 (mission §6.1–§6.3) — payments-only: measured timing —
   *  per-request HTTP percentiles (mean/median/P90/P95/P99), the total
   *  pacing-delay cost, processing cost, concurrency used, retries. */
  payTiming?: GetCustPayTiming
  /** ── Phase 17 — payments-only: the live chart of accounts evidence
   *  (count + fetch state) for the GetSarfasl cross-check. */
  chartCount?: number
  /** ── Phase 17 (mission §3) — payments-only: a bounded sample (≤10) of
   *  Sarfasl codes that answered valid_records in THIS run — the CONTROL
   *  group for the connection-test investigation battery (one click
   *  compares an empty-`{}` code against a known-valid code). */
  validSarfasls?: string[]
}

/** Phase 15.5 — one invoice date window's independent result. */
export interface HolooInvoiceWindowReport {
  from: string
  to: string
  status: 'success' | 'error'
  httpStatus: number | null
  received: number | null
  valid: number
  fetchMs: number
  /** safe classified error kind ('timeout' | 'http' | …) when failed */
  errorKind?: string
}

type Sections = Record<'customers' | 'products' | 'invoices' | 'payments', HolooSectionReport>

function z(): HolooSectionReport {
  return {
    status: 'success',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    fetchMs: null,
    httpStatus: null,
    received: null,
    valid: null,
    duplicates: 0,
    checked: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    recordErrors: 0,
    deactivated: 0,
  }
}

// ── Phase 15.4 — skip evidence (the zero-sync blind spot) ──────────────
// A record that was RECEIVED but carried no usable business key is counted
// in `skipped` — and pre-15.4 that was the END of the story: a section
// could report «موفق» (success) while storing NOTHING, with no reason
// anywhere on the screen. The owner's live evidence (2300 customers
// received, 0 stored, checked=0) is exactly that state. Now:
//   SOME records skipped → the section is honestly «ناقص» (partial) and the
//     note says how many and WHICH key was missing;
//   ALL received records skipped → the section did nothing useful with a
//     NON-empty response → «ناموفق» (error) and the note carries the REAL
//     field names of the response's first record (names only, never values)
//     so the live mapping mismatch is visible on the very next run.
function skipEvidenceNote(
  sourceFa: string,
  keyFa: string,
  skipped: number,
  firstRecordKeys: string[],
): string {
  const fields = firstRecordKeys.length
    ? ` — نام فیلدهای رکورد پاسخ: ${firstRecordKeys.join('، ')}`
    : ''
  return `${skipped} رکورد ${sourceFa} کلید یکتای ${keyFa} نداشت و نادیده گرفته شد${fields}`
}

/** Apply the Phase-15.4 skip verdict to a section AFTER its record loop.
 *  Returns true when the verdict turned the section 'error' (ALL received
 *  records skipped — the section did nothing useful with a NON-empty
 *  response; the note + error carry the REAL response field names so a
 *  live mapping mismatch is visible on the very next run). SOME records
 *  skipped → the Phase-14 decision STANDS (a data-quality skip is not an
 *  error — H12a) but the note now records WHAT was skipped and the
 *  response's field names (names only — never values). Never touches a
 *  section whose fetch or extraction already failed. */
function applySkipVerdict(
  sec: HolooSectionReport,
  sourceFa: string,
  keyFa: string,
  firstRecordKeys: string[],
  addError: (e: unknown) => void,
): boolean {
  if (sec.skipped <= 0) return false
  if ((sec.valid ?? 0) > 0 && sec.checked === 0 && sec.skipped >= (sec.valid ?? 0)) {
    const msg = `هیچ‌یک از ${sec.valid} رکورد ${sourceFa} کلید یکتای ${keyFa} نداشت — هیچ رکوردی پردازش یا ذخیره نشد${
      firstRecordKeys.length ? ` — نام فیلدهای رکورد پاسخ: ${firstRecordKeys.join('، ')}` : ''
    }`
    sec.status = 'error'
    sec.note = msg
    addError(msg)
    return true
  }
  sec.note = sec.note ?? skipEvidenceNote(sourceFa, keyFa, sec.skipped, firstRecordKeys)
  return false
}

/** Derive the OVERALL run status from the section statuses:
 *  every expected section success → success; ≥1 failed section AND ≥1
 *  useful section → partial; NO useful work at all → error.
 *  Phase 15.4 — «useful» requires the section to have actually DONE
 *  something: a payments section with ZERO targets (0 ErpCustomer rows in
 *  the DB — nothing was even attempted) is NOT useful work. Pre-15.4 that
 *  empty success counted as useful, so a run where customers/products/
 *  invoices all failed AND payments had no targets was reported «ناقص»
 *  (partial) while NOTHING was processed or stored — a synthetic success
 *  flavor the Phase 15.4 instruction bans («از گزارش موفقیت ساختگی یا
 *  ثبت صفر برای عملیات انجام‌نشده خودداری کن»). Such a run is now the
 *  honest «ناموفق» (error). */
function deriveRunStatus(sections: Sections): 'success' | 'partial' | 'error' {
  const useful = Object.entries(sections).some(
    ([k, s]) =>
      (s.status === 'success' || s.status === 'partial') &&
      (k === 'payments' ? (s.customers ?? 0) > 0 : true),
  )
  const failed = Object.values(sections).some((s) => s.status === 'error' || s.status === 'not_run')
  if (!useful && failed) return 'error'
  if (failed || Object.values(sections).some((s) => s.status === 'partial')) return 'partial'
  return 'success'
}

export interface HolooSyncSummary {
  ok: boolean
  skipped?: 'busy' | 'not-configured' | 'disabled'
  logId?: string
  checked?: number
  created?: number
  updated?: number
  unchanged?: number
  deactivated?: number
  errors?: string[]
  detail?: Record<string, { checked: number; created: number; updated: number; unchanged: number; deactivated: number; skipped: number }>
  sections?: Sections
}

/** The sync itself. Never throws — failures land in the HolooSyncLog row. */
export async function runHolooSync(kind: 'initial' | 'incremental' | 'manual'): Promise<HolooSyncSummary> {
  // ── Phase 14: claim the guard SYNCHRONOUSLY, before ANY await. In
  // Node's single thread this check-and-set is atomic — the old gap (an
  // `await getHolooConfig()` between check and claim) is gone, so two
  // concurrent triggers (manual+manual, manual+scheduled) can never both
  // enter. The second caller transparently receives `busy`.
  if (guard.__medpadHolooRunning === true) return { ok: false, skipped: 'busy' }
  guard.__medpadHolooRunning = true
  try {
    const cfg = await getHolooConfig()
    // manual runs work even when the scheduler switch is OFF (first-time
    // setup: test → save → «سینک دستی» without enabling the timer);
    // scheduled runs require enabled=1 — enforced by the caller (tick).
    if (!isConfigured(cfg)) return { ok: false, skipped: 'not-configured' }

    let logId: string
    try {
      const log = await db.holooSyncLog.create({
        data: { kind, status: 'running', startedAt: new Date() },
      })
      logId = log.id
    } catch (e) {
      // cannot even open a log row — honest failure; the guard is still
      // released by the outer finally (no leaked lock, ever)
      return { ok: false, errors: [holooSafeError(e)] }
    }

    const sections: Sections = { customers: z(), products: z(), invoices: z(), payments: z() }
    const errors: string[] = []
    let errorsTotal = 0
    const addError = (e: unknown) => {
      errorsTotal++ // every error is COUNTED, cap or no cap
      if (errors.length < 20) errors.push(holooSafeError(e))
    }
    const heartbeat = async () => {
      try {
        await db.holooSyncLog.update({ where: { id: logId }, data: { heartbeatAt: new Date() } })
      } catch {
        /* heartbeat is best-effort liveness evidence, never fatal */
      }
    }
    const startedAt = Date.now()

    try {
      await doSync(cfg, kind, sections, addError, heartbeat)
      const runStatus = deriveRunStatus(sections)
      const checked = sumSec(sections, 'checked')
      const created = sumSec(sections, 'created')
      const updated = sumSec(sections, 'updated')
      const unchanged = sumSec(sections, 'unchanged')
      const deactivated = sumSec(sections, 'deactivated')
      for (const s of Object.values(sections)) s.finishedAt = new Date().toISOString()
      await db.holooSyncLog.update({
        where: { id: logId },
        data: {
          status: runStatus,
          finishedAt: new Date(),
          checked, created, updated, unchanged, deactivated,
          errors: errors.length ? JSON.stringify(errors) : null,
          errorsTotal,
          sections: JSON.stringify(sections),
          checkpoint: JSON.stringify({
            // v2 (Phase 14): honest error accounting + duration. The
            // per-section reports live in the dedicated `sections` column.
            v: 2,
            completedAt: new Date().toISOString(),
            durationMs: Date.now() - startedAt,
            detail: legacyDetail(sections),
            errorsTotal,
            errorsDropped: Math.max(0, errorsTotal - errors.length),
          }),
        },
      })
      return {
        ok: true, logId, checked, created, updated, unchanged, deactivated,
        errors, detail: legacyDetail(sections), sections,
      }
    } catch (e) {
      addError(e)
      for (const s of Object.values(sections)) s.finishedAt = new Date().toISOString()
      await db.holooSyncLog
        .update({
          where: { id: logId },
          data: {
            status: 'error',
            finishedAt: new Date(),
            checked: sumSec(sections, 'checked'),
            created: sumSec(sections, 'created'),
            updated: sumSec(sections, 'updated'),
            unchanged: sumSec(sections, 'unchanged'),
            deactivated: sumSec(sections, 'deactivated'),
            errors: JSON.stringify(errors.length ? errors : [holooSafeError(e)]),
            errorsTotal: Math.max(errorsTotal, 1),
            sections: JSON.stringify(sections),
            checkpoint: JSON.stringify({
              v: 2,
              failedAt: new Date().toISOString(),
              durationMs: Date.now() - startedAt,
              detail: legacyDetail(sections),
              errorsTotal: Math.max(errorsTotal, 1),
              errorsDropped: Math.max(0, Math.max(errorsTotal, 1) - errors.length),
            }),
          },
        })
        .catch(() => {})
      return { ok: false, logId, errors, detail: legacyDetail(sections), sections }
    }
  } finally {
    // Phase 14: EVERY exit path (not-configured, log-create failure,
    // sync error, sync success) releases the guard — no leaked lock.
    guard.__medpadHolooRunning = false
  }
}

function legacyDetail(sections: Sections) {
  const pick = (s: HolooSectionReport) => ({
    checked: s.checked, created: s.created, updated: s.updated,
    unchanged: s.unchanged, deactivated: s.deactivated, skipped: s.skipped,
  })
  return {
    customers: pick(sections.customers),
    products: pick(sections.products),
    invoices: pick(sections.invoices),
    payments: pick(sections.payments),
  }
}

function sumSec(sections: Sections, k: 'checked' | 'created' | 'updated' | 'unchanged' | 'deactivated'): number {
  return Object.values(sections).reduce((a, v) => a + v[k], 0)
}

/** Task 12.1: an UNEXTRACTABLE response is an honest error (run = partial) —
 *  a VALID EMPTY list (e.g. {"Customer":[]}) is not. Reports response KEY
 *  NAMES only, never values (no credentials/customer data in logs). */
function unrecognizedResponseError(section: string, r: HolooListResult): string {
  const keys = r.extraction.responseKeys.length
    ? ` — کلیدهای پاسخ: ${r.extraction.responseKeys.join('، ')}`
    : ''
  return `پاسخ هلو برای ${section} ساختار شناسایی‌شده نداشت (شکل: ${r.extraction.shape}${keys}) — هیچ رکوردی استخراج نشد`
}

// ── the actual work ───────────────────────────────────────────────────

async function doSync(
  cfg: HolooConfig,
  kind: 'initial' | 'incremental' | 'manual',
  sections: Sections,
  addError: (e: unknown) => void,
  heartbeat: () => Promise<void>,
): Promise<void> {
  const client = new HolooClient(cfg)

  // shared bridge state (customers → invoices)
  const customerErpToMedpadId = new Map<string, string>()
  // invoices → incremental payments (the change set)
  const customersWithInvoiceChange = new Set<string>()

  // 1) CUSTOMERS (طرف‌حساب) — idempotent upsert by ErpCode.
  //    Phase 14: a fetch failure here is SECTION-scoped — products,
  //    invoices and payments still run (their customer links resolve from
  //    the durable DB bridge, not from this response).
  //    Phase 15.6 (Task 80) — INCREMENTAL: a scheduled run with a live
  //    checkpoint reads ONLY [checkpoint − overlap + 1 … today] with the
  //    DOCUMENTED change-date filters (date.from/date.to, PDF §Customer) —
  //    ⚠ DOCUMENTED but NOT live-verified on the installed service, so the
  //    periodic full reconciliation (reconcileDays, default 7) re-reads
  //    everything and bounds any filter misbehavior; a window request that
  //    FAILS falls back to a full fetch in the same run (correctness over
  //    efficiency — the window error is never silent). Manual/initial
  //    runs and the periodic reconciliation fetch the FULL list (the
  //    verified paramless read).
  {
    const sec = sections.customers
    const t0 = Date.now()
    const cp = await getHolooSyncCheckpoint('customers')
    const wantWindow =
      kind === 'incremental' && cfg.incrementalEnabled && !fullReconcileDue(cp, cfg.reconcileDays)
    const win = wantWindow ? incrementalWindow(cp, cfg.overlapDays, new Date()) : null
    let customersRaw: HolooListResult | null = null
    // narrowed copy for the later note (TS cannot infer customersRaw ≠ null
    // ⇒ win ≠ null across the try boundary)
    let windowEdges: { from: string; to: string } | null = null
    if (win) {
      windowEdges = { ...win }
      // the DOCUMENTED change-date window read (never paramless-full in
      // this branch; the full book is read by the fallback below or the
      // periodic reconciliation)
      await markHolooSyncAttempt('customers')
      try {
        customersRaw = await client.get('Customer', { 'date.from': win.from, 'date.to': win.to })
      } catch {
        /* fall through to the full fetch below — the fallback is disclosed
           IMMEDIATELY (strategy 'window-fallback' stays even if the full
           fetch ALSO fails: the run history must show the window was tried
           and a fallback ran — never a silent window error) */
        sec.strategy = 'window-fallback'
        customersRaw = null
      }
    }
    try {
      if (!customersRaw) {
        customersRaw = await client.get('Customer')
        if (win) {
          // the window request failed → the FULL fallback ran INSTEAD
          sec.strategy = 'window-fallback'
          sec.note = 'دریافت افزایشی (پنجرهٔ تاریخ تغییر) ناموفق بود — در همان اجرا به دریافت کامل برگشتیم'
        } else {
          sec.strategy = 'full'
        }
      } else {
        sec.strategy = 'window'
        sec.note = `دریافت افزایشی از ${windowEdges?.from} تا ${windowEdges?.to} با فیلتر تاریخ تغییر (مستند — هنوز روی سرویس نصب‌شده تأیید زنده نشده) — آشتی‌سازی کامل هر ${cfg.reconcileDays} روز`
      }
      sec.fetchMs = Date.now() - t0
      sec.httpStatus = customersRaw.status
      sec.received = customersRaw.extraction.receivedCount
      sec.valid = customersRaw.extraction.count
      sec.pagination = customersRaw.extraction.pagination
      if (customersRaw.extraction.kind === 'unrecognized') {
        sec.status = 'error'
        sec.note = 'ساختار پاسخ شناسایی نشد'
        addError(unrecognizedResponseError('Customer', customersRaw))
      }
    } catch (e) {
      sec.fetchMs = Date.now() - t0
      sec.status = 'error'
      sec.note =
        sec.strategy === 'window-fallback'
          ? 'دریافت افزایشی (پنجرهٔ تاریخ تغییر) و سپس دریافت کاملِ پشتیبان هر دو ناموفق بودند'
          : 'دریافت لیست مشتریان از سرویس هلو ناموفق بود'
      const he = e instanceof HolooError ? e : null
      sec.httpStatus = he?.status ?? null
      addError(e)
    }
    const unlinkedMedpad = await db.customer.findMany({
      where: { erpCode: null },
      select: { id: true, name: true },
    })
    const byNormName = new Map<string, string[]>()
    for (const c of unlinkedMedpad) {
      const n = normalizeName(c.name)
      const arr = byNormName.get(n) ?? []
      arr.push(c.id)
      byNormName.set(n, arr)
    }
    if (customersRaw) {
      const seenKeys = new Set<string>()
      // Phase 15.6 — unchanged records are NOT rewritten one-by-one: their
      // lastSyncedAt touch is BATCHED into ONE updateMany per run (≤ 500
      // keys per statement) — 2,300 unchanged rows cost ONE write instead
      // of 2,300 (the old per-row write was the phase's 'unnecessary write').
      const unchangedKeys: string[] = []
      for (const rec of customersRaw.items) {
        try {
          const erpCode = fStr(rec, K_ERP)
          if (!erpCode) {
            sec.skipped++
            continue
          }
          if (seenKeys.has(erpCode)) sec.duplicates++
          seenKeys.add(erpCode)
          sec.checked++
          const hash = holooContentHash(rec)
          const existing = await db.erpCustomer.findUnique({ where: { erpCode } })
          const now = new Date()
          // explicit inactivity only (no-delete policy)
          const reportedActive = (() => {
            const act = fBool(rec, K_ACTIVE, true)
            const black = fBool(rec, K_BLACKLIST, false)
            return act && !black
          })()
          const mandeh = fNum(rec, K_MANDEH) ?? 0
          const credit = fNum(rec, K_CREDIT) ?? 0
          // ── Phase 15.5 — the documented counterparty-type flags + CustType
          // evidence (drive the GetCustPay Bed/Bes choice; captured at
          // customer-sync time so the payments section can select WITHOUT
          // another /Customer pass).
          const isPurchaser = fBool(rec, K_IS_PURCHASER, false)
          const isSeller = fBool(rec, K_IS_SELLER, false)
          const isVaseteh = fBool(rec, K_IS_VASETEH, false)
          const custType = fStr(rec, K_CUST_TYPE)
          const data = {
            erpCode,
            code: fStr(rec, K_CODE),
            name: fStr(rec, K_NAME) ?? erpCode,
            mandeh,
            credit,
            bedSarfasl: fStr(rec, K_BED_SARFASL),
            besSarfasl: fStr(rec, K_BES_SARFASL),
            isPurchaser,
            isSeller,
            isVaseteh,
            custType,
            nationalId: fStr(rec, K_NATIONAL),
            economicId: fStr(rec, K_ECONOMIC),
            tel: fStr(rec, K_TEL),
            mobile: fStr(rec, K_MOBILE),
            city: fStr(rec, K_CITY),
            ostan: fStr(rec, K_OSTAN),
            mantagheh: fStr(rec, K_MANTAGHEH),
            zipCode: fStr(rec, K_ZIP),
            address: fStr(rec, K_ADDRESS),
            job: fStr(rec, K_JOB),
            email: fStr(rec, K_EMAIL),
            active: reportedActive,
            contentHash: hash,
            lastSyncedAt: now,
          }
          if (!existing) {
            await db.erpCustomer.create({ data })
            sec.created++
          } else if (existing.contentHash !== hash) {
            await db.erpCustomer.update({ where: { erpCode }, data })
            sec.updated++
            if (existing.active && !reportedActive) sec.deactivated++
          } else {
            // Phase 15.6 — NO per-row write: collected and batch-touched
            // below (one updateMany for the whole section run)
            unchangedKeys.push(erpCode)
            sec.unchanged++
          }

          // ── MedPad bridge: link by erpCode, else by UNIQUE normalized name,
          //    else create an UNASSIGNED MedPad customer (no auto-assignment).
          let medpadId = customerErpToMedpadId.get(erpCode) ?? null
          if (!medpadId) {
            const linked = await db.customer.findFirst({ where: { erpCode }, select: { id: true } })
            if (linked) {
              medpadId = linked.id
            } else if (existing === null || existing.contentHash !== hash || kind !== 'incremental') {
              // name-match only for NEW records / non-incremental runs (stable,
              // cheap; avoids re-matching the whole book every 3 minutes)
              const norm = normalizeName(data.name)
              const candidates = byNormName.get(norm)
              if (candidates && candidates.length === 1) {
                await db.customer.update({ where: { id: candidates[0] }, data: { erpCode } })
                medpadId = candidates[0]
              } else {
                const created = await createMedpadCustomerFromErp(erpCode, data)
                medpadId = created
              }
            }
          }
          if (medpadId) customerErpToMedpadId.set(erpCode, medpadId)
        } catch (e) {
          addError(e)
          sec.recordErrors++
        }
      }
      if (sec.status !== 'error') {
        // Phase 15.4 — skip evidence FIRST (all-skipped → honest error with
        // the real response field names; some-skipped → partial + note)
        const allSkipped = applySkipVerdict(
          sec,
          'مشتریان',
          'ErpCode',
          customersRaw?.extraction.firstRecordKeys ?? [],
          addError,
        )
        if (!allSkipped && sec.recordErrors > 0) sec.status = 'partial'
      }
      // Phase 15.6 — the batched lastSyncedAt touch for ALL unchanged rows
      // of this run (ONE statement per ≤500 rows; a failure is non-fatal —
      // the data itself is already committed, only the freshness stamp is
      // cosmetic). Never executed when the section errored.
      if (unchangedKeys.length && sec.status !== 'error') {
        const stamp = new Date()
        try {
          for (let i = 0; i < unchangedKeys.length; i += 500) {
            await db.erpCustomer.updateMany({
              where: { erpCode: { in: unchangedKeys.slice(i, i + 500) } },
              data: { lastSyncedAt: stamp },
            })
          }
        } catch {
          /* cosmetic stamp only — never fails the section */
        }
      }
      // Phase 15.6 — checkpoint discipline: the window edge advances ONLY
      // on a CLEAN section (a failed/incomplete batch leaves the previous
      // edge in place — the next run re-covers it via the overlap). A full
      // (or fallback-full) clean pass also stamps lastFullAt (the periodic
      // reconciliation clock); a windowed pass only moves the edge.
      if (sec.status === 'success' && customersRaw?.extraction.kind !== 'unrecognized') {
        const todayDay = isoDay(new Date())
        const next: HolooSourceCheckpoint = {
          ...cp,
          v: 1,
          windowTo: todayDay,
          lastWindowAt: new Date().toISOString(),
          lastReceived: customersRaw.extraction.receivedCount ?? 0,
        }
        if (sec.strategy === 'full' || sec.strategy === 'window-fallback') {
          next.lastFullAt = new Date().toISOString()
        }
        // Phase 15.7 (Task 2.2) — a failed checkpoint write is VISIBLE
        const saveErr = await saveHolooSyncCheckpoint('customers', next)
        if (saveErr) applyCheckpointFailure(sec, 'مشتریان', saveErr, addError)
        else sec.checkpoint = 'saved'
      } else {
        await markHolooSyncAttempt('customers')
      }
    }
    await heartbeat()
  }

  // 2) PRODUCTS (کالا) — idempotent upsert by ErpCode.
  //    Phase 14: section-scoped failure; never blocks the other sources.
  //    Phase 15.6 (Task 80) — the SAME incremental discipline as the
  //    customers section: a scheduled run with a checkpoint reads only
  //    [checkpoint − overlap + 1 … today] with the DOCUMENTED change-date
  //    filters (PDF §Product — note the PDF's own date.from/date.to typo;
  //    the Comment column clarifies both bounds); the same honest fallback
  //    + periodic full reconciliation applies.
  {
    const sec = sections.products
    const t0 = Date.now()
    const cp = await getHolooSyncCheckpoint('products')
    const wantWindow =
      kind === 'incremental' && cfg.incrementalEnabled && !fullReconcileDue(cp, cfg.reconcileDays)
    const win = wantWindow ? incrementalWindow(cp, cfg.overlapDays, new Date()) : null
    let productsRaw: HolooListResult | null = null
    // narrowed copy for the later note (same TS-narrowing reason as the
    // customers section)
    let windowEdges: { from: string; to: string } | null = null
    if (win) {
      windowEdges = { ...win }
      await markHolooSyncAttempt('products')
      try {
        productsRaw = await client.get('Product', { 'date.from': win.from, 'date.to': win.to })
      } catch {
        /* honest fallback to the full fetch below — disclosed immediately
           (the strategy stays 'window-fallback' even if the full fetch ALSO
           fails — never a silent window error) */
        sec.strategy = 'window-fallback'
        productsRaw = null
      }
    }
    try {
      if (!productsRaw) {
        productsRaw = await client.get('Product')
        if (win) {
          sec.strategy = 'window-fallback'
          sec.note = 'دریافت افزایشی کالاها (پنجرهٔ تاریخ تغییر) ناموفق بود — در همان اجرا به دریافت کامل برگشتیم'
        } else {
          sec.strategy = 'full'
        }
      } else {
        sec.strategy = 'window'
        sec.note = `دریافت افزایشی کالاها از ${windowEdges?.from} تا ${windowEdges?.to} با فیلتر تاریخ تغییر (مستند — هنوز روی سرویس نصب‌شده تأیید زنده نشده) — آشتی‌سازی کامل هر ${cfg.reconcileDays} روز`
      }
      sec.fetchMs = Date.now() - t0
      sec.httpStatus = productsRaw.status
      sec.received = productsRaw.extraction.receivedCount
      sec.valid = productsRaw.extraction.count
      sec.pagination = productsRaw.extraction.pagination
      if (productsRaw.extraction.kind === 'unrecognized') {
        sec.status = 'error'
        sec.note = 'ساختار پاسخ شناسایی نشد'
        addError(unrecognizedResponseError('Product', productsRaw))
      }
    } catch (e) {
      sec.fetchMs = Date.now() - t0
      sec.status = 'error'
      sec.note =
        sec.strategy === 'window-fallback'
          ? 'دریافت افزایشی کالاها (پنجرهٔ تاریخ تغییر) و سپس دریافت کاملِ پشتیبان هر دو ناموفق بودند'
          : 'دریافت لیست کالاها از سرویس هلو ناموفق بود'
      const he = e instanceof HolooError ? e : null
      sec.httpStatus = he?.status ?? null
      addError(e)
    }
    if (productsRaw) {
      const seenKeys = new Set<string>()
      // Phase 15.6 — batched unchanged touch (same discipline as customers)
      const unchangedKeys: string[] = []
      for (const rec of productsRaw.items) {
        try {
          const erpCode = fStr(rec, P_ERP)
          if (!erpCode) {
            sec.skipped++
            continue
          }
          if (seenKeys.has(erpCode)) sec.duplicates++
          seenKeys.add(erpCode)
          sec.checked++
          const hash = holooContentHash(rec)
          const existing = await db.erpProduct.findUnique({ where: { erpCode } })
          const reportedActive = fBool(rec, K_ACTIVE, true) && !fBool(rec, K_BLACKLIST, false)
          const data = {
            erpCode,
            code: fStr(rec, P_CODE),
            name: fStr(rec, P_NAME) ?? erpCode,
            few: fStr(rec, P_FEW),
            buyPrice: fNum(rec, P_BUY),
            sellPrice: fNum(rec, P_SELL),
            group: fStr(rec, P_GROUP),
            active: reportedActive,
            contentHash: hash,
            lastSyncedAt: new Date(),
          }
          if (!existing) {
            await db.erpProduct.create({ data })
            sec.created++
          } else if (existing.contentHash !== hash) {
            await db.erpProduct.update({ where: { erpCode }, data })
            sec.updated++
            if (existing.active && !reportedActive) sec.deactivated++
          } else {
            // Phase 15.6 — batched touch below (no per-row write)
            unchangedKeys.push(erpCode)
            sec.unchanged++
          }
        } catch (e) {
          addError(e)
          sec.recordErrors++
        }
      }
      if (sec.status !== 'error') {
        // Phase 15.4 — skip evidence (same verdict as customers)
        const allSkipped = applySkipVerdict(
          sec,
          'کالاها',
          'ErpCode',
          productsRaw?.extraction.firstRecordKeys ?? [],
          addError,
        )
        if (!allSkipped && sec.recordErrors > 0) sec.status = 'partial'
      }
      // Phase 15.6 — batched unchanged touch (same as the customers section)
      if (unchangedKeys.length && sec.status !== 'error') {
        const stamp = new Date()
        try {
          for (let i = 0; i < unchangedKeys.length; i += 500) {
            await db.erpProduct.updateMany({
              where: { erpCode: { in: unchangedKeys.slice(i, i + 500) } },
              data: { lastSyncedAt: stamp },
            })
          }
        } catch {
          /* cosmetic stamp only — never fails the section */
        }
      }
      // Phase 15.6 — same checkpoint discipline as the customers section
      if (sec.status === 'success' && productsRaw?.extraction.kind !== 'unrecognized') {
        const next: HolooSourceCheckpoint = {
          ...cp,
          v: 1,
          windowTo: isoDay(new Date()),
          lastWindowAt: new Date().toISOString(),
          lastReceived: productsRaw.extraction.receivedCount ?? 0,
        }
        if (sec.strategy === 'full' || sec.strategy === 'window-fallback') {
          next.lastFullAt = new Date().toISOString()
        }
        // Phase 15.7 (Task 2.2) — a failed checkpoint write is VISIBLE
        const saveErr = await saveHolooSyncCheckpoint('products', next)
        if (saveErr) applyCheckpointFailure(sec, 'کالاها', saveErr, addError)
        else sec.checkpoint = 'saved'
      } else {
        await markHolooSyncAttempt('products')
      }
    }
    await heartbeat()
  }

  // 3) INVOICES (فاکتور) → Purchase(source='holoo') + one total line in
  //    PurchaseItem + holooJson provenance (the documented Customer-360
  //    adapter contract). Line items are NOT claimed until a per-item
  //    endpoint is proven on the real service (see /test probe).
  //    ── Phase 15.5 (Task 79): the DOCUMENTED read contract —
  //    GET /Invoice/Invoice?type={T}&date.from=…&date.to=… over CONSECUTIVE
  //    bounded windows (config: windowDays/lookbackDays/type — see
  //    holoo-config). The paramless full-scan request — the exact cause of
  //    the owner's live ~30 s invoice timeout (the service builds the
  //    report over EVERY invoice of EVERY year) — is GONE from the sync,
  //    and so is the dead `GET /Invoice` first attempt (route-level 404 on
  //    this deployment: conclusive live evidence; calling it every run was
  //    an unnecessary request).
  //    Every window's result is recorded INDEPENDENTLY (sec.windows); a
  //    failed window NEVER touches already-stored rows (this section only
  //    ever upserts — no delete path exists), and re-fetching the same
  //    invoice (idempotent externalId + per-run seenKeys) never duplicates.
  //    Phase 14 (kept): section-scoped failure; a failed invoice section
  //    makes the INCREMENTAL payments section not_run.
  {
    const sec = sections.invoices
    const t0 = Date.now()
    // ── Phase 15.6 (Task 80) — the checkpointed invoice battery. A
    // scheduled run with a live checkpoint reads ONLY
    // [windowTo − overlap + 1 … today] (consecutive bounded windows — the
    // same no-gap/no-overlap arithmetic); the FULL lookback battery runs
    // (a) manually, (b) when no checkpoint exists, (c) when the periodic
    // full reconciliation (reconcileDays, default 7) is due — the honest
    // limitation: invoice DATE filters ≠ modification dates, so a
    // corrected/modified OLD invoice outside the window is only caught by
    // that periodic full re-scan (documented; not detectable with the
    // documented API surface).
    const cp = await getHolooSyncCheckpoint('invoices')
    const wantWindowed =
      kind === 'incremental' && cfg.incrementalEnabled && !fullReconcileDue(cp, cfg.reconcileDays)
    const incWin = wantWindowed ? incrementalWindow(cp, cfg.overlapDays, new Date()) : null
    let windows: Array<{ from: string; to: string }>
    if (incWin) {
      sec.strategy = 'incremental-windows'
      await markHolooSyncAttempt('invoices')
      windows = windowsBetween(
        new Date(incWin.from + 'T00:00:00Z'),
        new Date(incWin.to + 'T00:00:00Z'),
        cfg.invoiceWindowDays,
      )
    } else {
      sec.strategy = 'full-lookback'
      windows = invoiceWindows(new Date(), cfg.invoiceLookbackDays, cfg.invoiceWindowDays)
    }
    const isIncrementalBattery = !!incWin
    const windowsReport: HolooInvoiceWindowReport[] = []
    // one shared key set across ALL windows: an invoice surfacing in two
    // windows (an edge-date overlap on the service side) is ONE upsert —
    // counted once as duplicate, never stored twice
    const seenKeys = new Set<string>()
    // Phase 15.6 — unchanged Purchase rows are NOT rewritten one-by-one:
    // the syncedAt touch is BATCHED after the loop (one updateMany per run)
    const unchangedPurchaseIds: string[] = []
    let anyWindowOk = false
    let failedWindows = 0
    let firstRecordKeys: string[] = []

    const processInvoiceRecords = async (items: Record<string, unknown>[]): Promise<void> => {
      const fallbackDate = new Date()
      for (const rec of items) {
        try {
          const erpCode = fStr(rec, I_ERP)
          const invoiceNo = fStr(rec, I_CODE)
          if (!erpCode && !invoiceNo) {
            sec.skipped++
            continue
          }
          const externalId = erpCode ?? `holoo-no-${invoiceNo}`
          if (seenKeys.has(externalId)) sec.duplicates++
          seenKeys.add(externalId)
          const custErp = fStr(rec, I_CUST_ERP)
          let medpadId = custErp ? customerErpToMedpadId.get(custErp) : null
          if (!medpadId && custErp) {
            // the link is DURABLE (Customer.erpCode survives the no-delete
            // policy) — a Holoo customer that left the active list still has
            // its MedPad row; its invoices must keep attaching to it
            const linked = await db.customer.findFirst({ where: { erpCode: custErp }, select: { id: true } })
            if (linked) {
              medpadId = linked.id
              customerErpToMedpadId.set(custErp, medpadId)
            }
          }
          if (!medpadId) {
            // a linkable MedPad customer is required (source='holoo' rows
            // must attach to one) — this is a RECORD-LEVEL failure, counted
            // once in recordErrors (never also in skipped: the record HAS a
            // usable identity, it just cannot be attached)
            sec.recordErrors++
            addError(`فاکتور ${invoiceNo ?? externalId} مشتری مرتبط در MedPad ندارد — نادیده گرفته شد`)
            continue
          }
          sec.checked++
          const holooJson = JSON.stringify(rec)
          const date = parseHolooDate(fStr(rec, I_DATE) ?? rec['Date'], fallbackDate)
          const discount = fNum(rec, I_DISCOUNT)
          const total = fNum(rec, I_TOTAL) ?? 0
          const existing = await db.purchase.findUnique({ where: { externalId } })
          if (
            existing &&
            existing.source === 'holoo' &&
            existing.holooJson === holooJson &&
            existing.invoiceNo === (invoiceNo ?? null) &&
            existing.discount === discount
          ) {
            // Phase 15.6 — NO per-row write: collected and batch-touched
            // after the loop (one updateMany for the whole run)
            unchangedPurchaseIds.push(existing.id)
            sec.unchanged++
            continue
          }
          const upsert = {
            customerId: medpadId,
            source: 'holoo' as const,
            externalId,
            invoiceNo,
            date,
            paymentStatus: null, // unknown until Holoo provides a derivable status — never fabricated
            discount,
            notes: null,
            syncedAt: new Date(),
            holooJson,
          }
          let purchaseId: string
          if (existing) {
            await db.purchase.update({ where: { id: existing.id }, data: upsert })
            purchaseId = existing.id
            sec.updated++
          } else {
            const created = await db.purchase.create({ data: upsert })
            purchaseId = created.id
            sec.created++
          }
          // one TOTAL line (per the documented adapter contract)
          const items = await db.purchaseItem.findMany({ where: { purchaseId } })
          const totalItem = {
            purchaseId,
            productId: null,
            productName: 'جمع کل فاکتور هلو',
            productCode: null,
            brand: null,
            qty: 1,
            unitPrice: total,
            total,
            discount: null,
          }
          if (items.length === 1) {
            await db.purchaseItem.update({ where: { id: items[0].id }, data: totalItem })
          } else if (items.length === 0) {
            await db.purchaseItem.create({ data: totalItem })
          } else {
            // legacy manual items on a holoo-source row should not exist;
            // replace with the single total line (source='holoo' rows are
            // fully owned by the adapter)
            await db.purchaseItem.deleteMany({ where: { purchaseId } })
            await db.purchaseItem.create({ data: totalItem })
          }
          if (custErp) customersWithInvoiceChange.add(custErp)
        } catch (e) {
          addError(e)
          sec.recordErrors++
        }
      }
    }

    for (const w of windows) {
      const wt0 = Date.now()
      let wRaw: HolooListResult | null = null
      let wErr: HolooError | null = null
      try {
        // the DOCUMENTED filtered read: type + a bounded date window.
        // Never paramless — an unfiltered request is a full-table report
        // (the live timeout) and is banned from the normal sync.
        wRaw = await client.get('Invoice/Invoice', {
          type: cfg.invoiceType,
          'date.from': w.from,
          'date.to': w.to,
        })
      } catch (e) {
        wErr = e instanceof HolooError ? e : null
        addError(e)
      }
      const wrep: HolooInvoiceWindowReport = {
        from: w.from,
        to: w.to,
        status: 'error',
        httpStatus: wRaw ? wRaw.status : (wErr?.status ?? null),
        received: wRaw ? wRaw.extraction.receivedCount : null,
        valid: wRaw ? wRaw.extraction.count : 0,
        fetchMs: Date.now() - wt0,
        errorKind: wErr ? wErr.kind : undefined,
      }
      if (wRaw) {
        sec.received = (sec.received ?? 0) + (wRaw.extraction.receivedCount ?? 0)
        sec.valid = (sec.valid ?? 0) + wRaw.extraction.count
        if (!firstRecordKeys.length) firstRecordKeys = wRaw.extraction.firstRecordKeys
        if (wRaw.extraction.pagination?.detected && !sec.pagination?.detected) {
          sec.pagination = wRaw.extraction.pagination
        }
        if (wRaw.extraction.kind === 'unrecognized') {
          // an unextractable window is an honest per-window error (keys only)
          addError(unrecognizedResponseError(`Invoice/Invoice بازهٔ ${w.from}..${w.to}`, wRaw))
          wrep.errorKind = 'invalid-response'
        } else {
          wrep.status = 'success'
          anyWindowOk = true
          await processInvoiceRecords(wRaw.items)
        }
      }
      if (wrep.status === 'error') failedWindows++
      windowsReport.push(wrep)
    }

    sec.fetchMs = Date.now() - t0
    sec.httpStatus = windowsReport.find((x) => x.httpStatus !== null)?.httpStatus ?? null
    sec.windows = windowsReport.slice(0, 60)
    const windowsTotal = windowsReport.length

    if (windowsTotal === 0) {
      // unreachable with validated settings (lookback ≥ 7) — still honest
      sec.status = 'success'
      sec.note = 'بازه‌ای برای دریافت فاکتور ساخته نشد'
    } else if (!anyWindowOk) {
      sec.status = 'error'
      sec.note = `دریافت فاکتورها در هر ${windowsTotal} بازهٔ ${windowsReport[0]?.from}..${windowsReport[windowsTotal - 1]?.to} ناموفق بود (type=${cfg.invoiceType})`
    } else if (failedWindows > 0) {
      sec.status = 'partial'
      sec.note = `${failedWindows} از ${windowsTotal} بازهٔ فاکتور ناموفق بود — دادهٔ بازه‌های موفق و رکوردهای پیشین حفظ شد`
      if (sec.recordErrors > 0) sec.note = `${sec.note}؛ ${sec.recordErrors} خطای رکورد`
    } else {
      // all windows fetched cleanly — the Phase 15.4 skip verdict still
      // applies over the AGGREGATE section counters
      const allSkipped = applySkipVerdict(
        sec,
        'فاکتورها',
        'ErpCode/Code',
        firstRecordKeys,
        addError,
      )
      if (!allSkipped && sec.recordErrors > 0) sec.status = 'partial'
      if (sec.status !== 'error') {
        sec.note = sec.note ?? `${windowsTotal} بازهٔ متوالی ${windowsReport[0]?.from}..${windowsReport[windowsTotal - 1]?.to} با type=${cfg.invoiceType} دریافت شد`
      }
    }
    // Phase 15.6 — batched syncedAt touch for ALL unchanged Purchase rows
    // of this run (never executed when the section errored)
    if (unchangedPurchaseIds.length && sec.status !== 'error') {
      const stamp = new Date()
      try {
        for (let i = 0; i < unchangedPurchaseIds.length; i += 500) {
          await db.purchase.updateMany({
            where: { id: { in: unchangedPurchaseIds.slice(i, i + 500) } },
            data: { syncedAt: stamp },
          })
        }
      } catch {
        /* cosmetic stamp only — never fails the section */
      }
    }
    // Phase 15.6 — checkpoint discipline: the invoice window edge advances
    // ONLY on a CLEAN battery (all windows fetched; a partial battery
    // keeps the PREVIOUS edge — the retry re-covers the overlap and the
    // per-run seenKeys make re-processing idempotent). A full clean
    // lookback also stamps lastFullAt (the periodic reconciliation clock).
    if (sec.status === 'success' && windowsTotal > 0) {
      const next: HolooSourceCheckpoint = {
        ...cp,
        v: 1,
        windowTo: windowsReport[windowsTotal - 1]?.to ?? isoDay(new Date()),
        lastWindowAt: new Date().toISOString(),
        lastReceived: sec.received ?? 0,
      }
      if (!isIncrementalBattery) {
        next.lastFullAt = new Date().toISOString()
      }
      // Phase 15.7 (Task 2.2) — a failed checkpoint write is VISIBLE
      const saveErr = await saveHolooSyncCheckpoint('invoices', next)
      if (saveErr) applyCheckpointFailure(sec, 'فاکتورها', saveErr, addError)
      else sec.checkpoint = 'saved'
    } else {
      await markHolooSyncAttempt('invoices')
    }
    await heartbeat()
  }

  // 4) PAYMENTS (Report/GetCustPay — the documented per-SARFASL report) +
  //    balance refresh.
  //    ── Phase 15.5 (Task 79): the DOCUMENTED contract — the ONLY wire
  //    parameter is `code` = کد سرفصل (official PDF: `?code=1030003`).
  //    The pre-15.5 sync sent the customer's ErpCode (a Base64-like row id)
  //    in BOTH `code` and the UNDOCUMENTED `customerErpCode` — every one of
  //    the owner's 2,298 live requests answered 200 + `{}` (no such
  //    Sarfasl) and the run burned ~729 s pacing requests that could never
  //    match. The Sarfasl is the counterparty's ACCOUNT code and arrives in
  //    the /Customer response itself (BedSarfasl/BesSarfasl — captured by
  //    the customers section since Phase 15.2); the side choice follows the
  //    documented counterparty-type flags (chooseSarfasl above).
  //    Requests: ONE per UNIQUE Sarfasl (two customers sharing an account
  //    are ONE request — duplicate requests are removed by construction),
  //    and NONE for customers with no usable Sarfasl (a guaranteed-empty
  //    request is an unnecessary request — counted honestly in noSarfasl
  //    instead of being fired).
  //    Incremental: only customers whose invoices changed in THIS run —
  //    when the INVOICE SECTION FAILED the change set is unknowable, so
  //    this section is honestly `not_run` (never a fake success).
  //    ── Phase 15.6 (Task 80): (a) the audit fix — a payments section with
  //    customers in the DB but ZERO usable Sarfasl accounts is NEVER a
  //    success (an explicit ERROR with the Persian diagnostic; 'no
  //    customers at all' is an honest not_run — five distinct states are
  //    distinguished below); (b) incremental discipline — a scheduled run
  //    re-reads ONLY the accounts whose invoices changed this run, plus a
  //    periodic FULL re-read of every unique Sarfasl (reconcileDays,
  //    default 7) so payment activity without a new invoice is re-checked
  //    periodically (GetCustPay has NO documented date filter — the
  //    request is per-account, disclosed as such).
  {
    const sec = sections.payments
    if (kind === 'incremental' && sections.invoices.status === 'error') {
      sec.status = 'not_run'
      sec.note = 'بخش فاکتورها در این اجرا ناموفق بود — مجموعهٔ تغییرات برای پرداخت‌های افزایشی قابل تعیین نبود'
      sec.finishedAt = new Date().toISOString()
      return
    }
    const t0 = Date.now()
    let capped = false
    const payCp = await getHolooSyncCheckpoint('payments')
    const fullPass =
      kind !== 'incremental' ||
      !cfg.incrementalEnabled ||
      fullReconcileDue(payCp, cfg.reconcileDays)
    // target rows (Sarfasl codes + type flags come from the customers
    // mirror — captured at customer-sync time; no extra /Customer pass)
    let rows: Array<{
      erpCode: string
      bedSarfasl: string | null
      besSarfasl: string | null
      isPurchaser: boolean | null
      isSeller: boolean | null
    }>
    if (!fullPass) {
      sec.strategy = 'changed-accounts'
      await markHolooSyncAttempt('payments')
      const changed = [...customersWithInvoiceChange]
      rows = changed.length
        ? await db.erpCustomer.findMany({
            where: { erpCode: { in: changed } },
            select: { erpCode: true, bedSarfasl: true, besSarfasl: true, isPurchaser: true, isSeller: true },
          })
        : []
      if (rows.length === 0) sec.note = 'در این اجرای افزایشی فاکتور تغییری نکرد — پرداختی برای همگام‌سازی نبود'
    } else {
      sec.strategy = 'full-accounts'
      await markHolooSyncAttempt('payments')
      const [all, totalCustomers] = await Promise.all([
        db.erpCustomer.findMany({
          select: { erpCode: true, bedSarfasl: true, besSarfasl: true, isPurchaser: true, isSeller: true },
          orderBy: { createdAt: 'asc' },
          take: PAYMENT_MAX_CUSTOMERS,
        }),
        db.erpCustomer.count(),
      ])
      rows = all
      if (totalCustomers > rows.length) {
        capped = true
        sec.note = `سقف ${PAYMENT_MAX_CUSTOMERS} مشتری برای پرداخت‌های هر اجرا — ${totalCustomers - rows.length} مشتری در این اجرا بررسی نشد`
      }
    }
    // ── resolve the Sarfasl per customer + dedupe the request set
    const sarfaslToCustomers = new Map<string, string[]>()
    // Phase 17 — the side (bed/bes) each requested code was chosen from
    const sarfaslSide = new Map<string, 'bed' | 'bes'>()
    for (const row of rows) {
      // nullable columns (legacy rows) → the documented default is FALSE
      // (a counterparty is not assumed to be a purchaser/seller)
      const choice = chooseSarfasl(
        row.bedSarfasl,
        row.besSarfasl,
        row.isPurchaser ?? false,
        row.isSeller ?? false,
      )
      if (!choice.sarfasl || !choice.side) {
        sec.noSarfasl = (sec.noSarfasl ?? 0) + 1
        continue
      }
      if (choice.side === 'bed') sec.sarfaslBed = (sec.sarfaslBed ?? 0) + 1
      else sec.sarfaslBes = (sec.sarfaslBes ?? 0) + 1
      const arr = sarfaslToCustomers.get(choice.sarfasl) ?? []
      arr.push(row.erpCode)
      sarfaslToCustomers.set(choice.sarfasl, arr)
      // Phase 17 — remember which SIDE produced each requested code (the
      // per-request diagnostics carry it as Bed/Bes evidence, mission §2)
      if (!sarfaslSide.has(choice.sarfasl)) sarfaslSide.set(choice.sarfasl, choice.side)
    }
    const uniqueSarfasls = [...sarfaslToCustomers.keys()]
    // sec.customers = customers whose payment report was ACTUALLY attempted
    // (the Phase-15.4 rule stays honest: customers>0 ⟺ real work happened)
    sec.customers = [...sarfaslToCustomers.values()].reduce((a, v) => a + v.length, 0)
    if ((sec.noSarfasl ?? 0) > 0) {
      sec.note = sec.note ?? `${sec.noSarfasl} مشتری بدون کد سرفصل (BedSarfasl/BesSarfasl) قابل گزارش نبود — برای آن‌ها درخواستی ارسال نشد`
    }
    // ── Phase 15.6 — the audit-fix state matrix (five DISTINCT states,
    //  never a blanket 'success' for a no-request section):
    //   1. NO customers at all in the mirror          → not_run (honest —
    //      nothing was even selectable)
    //   2. customers exist, NONE with usable Sarfasl  → ERROR (the
    //      pre-15.6 code reported this as success — banned)
    //   3. valid Sarfasl accounts, reports retrieved   → success/partial
    //      per the fetch results (below)
    //   4. SOME Sarfasl requests fail                  → partial (below)
    //   5. unrecognized/empty-object responses         → per-target
    //      unrecognized counting (below)
    if (rows.length === 0) {
      // distinguish 'no customers in the mirror' from 'no CHANGED
      // customers in an incremental run' (the latter keeps the documented
      // 0-target success — there was legitimately nothing to do)
      const totalMirror = await db.erpCustomer.count()
      if (totalMirror === 0) {
        sec.status = 'not_run'
        sec.note = 'هیچ طرف‌حسابی از هلو در آینهٔ داخلی ذخیره نشده است — گزارش پرداختی قابل درخواست نبود'
        sec.finishedAt = new Date().toISOString()
        await markHolooSyncAttempt('payments')
        await heartbeat()
        return
      }
      // 0 targets in an incremental run → the note (already set above)
      // explains it; fall through to the zero-request verdict below which
      // keeps the honest 0-target success
    } else if (uniqueSarfasls.length === 0) {
      // customers exist but NONE has a usable Sarfasl — NEVER success
      sec.status = 'error'
      sec.note = `هیچ‌یک از ${rows.length} مشتری هلو کد سرفصل قابل استفاده (BedSarfasl/BesSarfasl) نداشت — هیچ گزارش پرداختی قابل درخواست نبود و همگام‌سازی پرداخت انجام نشد`
      addError(sec.note)
      sec.finishedAt = new Date().toISOString()
      await markHolooSyncAttempt('payments')
      await heartbeat()
      return
    }
    let unrecognizedPay = 0 // unextractable per-Sarfasl reports (Task 12.1)
    let processed = 0
    // Phase 15.6 — batched unchanged touch for ErpPayment rows (the
    // per-row lastSyncedAt write is replaced by ONE updateMany per run)
    const unchangedPaymentIds: string[] = []
    // Phase 15.7 (Task 2.3/2.4) — the per-request classification ledger:
    // EVERY request is counted into exactly one of the 10 classes; the
    // failed/unknown ones additionally leave the 11-item structured
    // diagnostic (no PII, no response values). The shared-Sarfasl rule
    // stays: ONE request per UNIQUE account code, applied to EVERY
    // customer sharing it; a failing Sarfasl never blocks the others and
    // is individually listed (failedSarfasls — visible + retryable next
    // pass).
    const payClasses: Record<string, number> = {}
    const payDiag: GetCustPayDiag[] = []
    const failedSarfasls: string[] = []
    // Phase 17 (mission §3) — the bounded valid-sample list (control group)
    const validSarfasls: string[] = []
    // Phase 15.7 — requests with NO usable response (thrown OR answered
    // an unknown/error class). Counted ONCE per request — never double
    // counted through both the catch and the class ledger.
    let unusableRequests = 0
    const UNUSABLE_CLASSES: ReadonlySet<string> = new Set([
      'empty_object', 'null_body', 'string_body', 'unknown_structure', 'service_error',
    ])
    // ── Phase 17 (mission §2) — the chart of accounts cross-check: ONE
    //    documented, owner-verified, read-only request. It never gates
    //    the sync; a failed fetch only disables the cross-check evidence
    //    (and says so in the note).
    const chart = uniqueSarfasls.length > 0 ? await fetchSarfaslChart(client) : null
    if (chart && chart.ok) sec.chartCount = chart.count
    // ── Phase 17 (mission §5/§6) — the timing/retry/concurrency state ──
    let diagEligible = 0 // failed/unknown answers TOTAL (cap-independent)
    let emptyInChart = 0
    let emptyOutOfChart = 0
    let outOfChart = 0
    const httpElapsed: number[] = []
    let totalDelayMs = 0
    let totalProcMs = 0
    let retriedRequests = 0
    let duplicateDispatchBlocked = 0
    const dispatched = new Set<string>()
    const PACING = paymentDelayMs()
    const CONCURRENCY = PAYMENT_CONCURRENCY_ALLOWED.includes(cfg.paymentConcurrency)
      ? cfg.paymentConcurrency : 1
    const RETRIES = Math.max(0, Math.min(PAYMENT_RETRIES_MAX, cfg.paymentRetries ?? 0))
    /** transient-error retry budget: timeout/network ONLY (an ANSWER —
     *  `{}`, unknown schema, HTTP status — is never retried: it is not a
     *  transient fault; it stays eligible for the NEXT run, never
     *  negative-cached). Backoff = 400ms × 2^attempt with ±25% jitter. */
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
    const retryBackoffMs = (attempt: number) =>
      Math.round(400 * Math.pow(2, attempt - 1) * (0.75 + Math.random() * 0.5))
    const classDiag = (
      klass: GetCustPayClass,
      reason: string | null,
      pay: HolooListResult | null,
      he: HolooError | null,
      sarfasl: string,
      meta: { side: 'bed' | 'bes'; elapsedMs: number; httpMs: number; attempts: number },
    ) => {
      payClasses[klass] = (payClasses[klass] ?? 0) + 1
      const keepDiag = klass !== 'valid_records' && klass !== 'valid_no_records' && klass !== 'valid_empty_list'
      if (keepDiag) diagEligible++
      // the root-cause discriminator: is this code a live account at all?
      // Computed for EVERY request — these are TOTALS, deliberately cap-
      // independent (mission §5.2: total ≠ sample; the pre-fix version
      // counted them inside the ≤40 sample-storage branch, so a run with
      // 1,162 `{}` answers would have stopped discriminating after the
      // 40th stored sample — exactly the misleading note the mission
      // forbids). The per-sample chartHit/chartForm fields still ride ONLY
      // the stored diagnostics below.
      const membership = chartMembership(chart, sarfasl)
      if (chart && chart.ok) {
        if (klass === 'empty_object') {
          if (membership.hit === 'in') emptyInChart++
          else emptyOutOfChart++
        }
        if (membership.hit === 'out') outOfChart++
      }
      if (keepDiag && payDiag.length < GETCUSTPAY_DIAG_CAP) {
        const raw = pay?.raw
        const allKeys = isPlainObject(raw) ? Object.keys(raw) : []
        const keys = allKeys.slice(0, 8) // DISPLAY slice (≤8) — keyCount below is the REAL total
        const bodyLen = (() => {
          try {
            return raw === undefined ? 0 : JSON.stringify(raw)?.length ?? 0
          } catch {
            return -1
          }
        })()
        payDiag.push({
          sarfasl,
          httpStatus: he?.status ?? pay?.status ?? null,
          bodyType: Array.isArray(raw) ? 'array' : raw === null ? 'null' : typeof raw,
          keys,
          keyCount: allKeys.length,
          received: pay?.extraction.receivedCount ?? null,
          extracted: pay?.extraction.count ?? 0,
          bodyLen,
          klass,
          reason: reason ?? getGetCustPayReasonFa(klass),
          customers: sarfaslToCustomers.get(sarfasl)?.length ?? 0,
          side: meta.side,
          elapsedMs: meta.elapsedMs,
          httpMs: meta.httpMs,
          attempts: meta.attempts,
          chartHit: chart && chart.ok ? membership.hit : null,
          chartForm: chart && chart.ok ? membership.form : null,
        })
      }
      if (keepDiag && failedSarfasls.length < 40 && !failedSarfasls.includes(sarfasl)) failedSarfasls.push(sarfasl)
    }
    /** ONE Sarfasl's full lifecycle: request (with bounded transient retry),
     *  classify, process, pace. Isolated by construction — a failure here
     *  never blocks the other Sarfasls (mission §7). */
    const processOne = async (sarfasl: string): Promise<void> => {
      if (dispatched.has(sarfasl)) { duplicateDispatchBlocked++; return }
      dispatched.add(sarfasl)
      const side = sarfaslSide.get(sarfasl) ?? 'bed'
      const tReq = Date.now()
      let pay: HolooListResult | null = null
      let he: HolooError | null = null
      let finalErr: unknown = null
      let attempts = 0
      let lastHttpMs = -1
      // the DOCUMENTED request: ONLY `code` = the Sarfasl account code.
      // `customerErpCode` (undocumented, pre-15.5) is GONE — a
      // non-contract parameter is not sent on a guess.
      while (true) {
        attempts++
        const tHttp = Date.now()
        try {
          pay = await client.get('Report/GetCustPay', { code: sarfasl })
          lastHttpMs = Date.now() - tHttp
          break
        } catch (e) {
          lastHttpMs = Date.now() - tHttp
          finalErr = e
          he = e instanceof HolooError ? e : null
          const transient = !!he && (he.kind === 'timeout' || he.kind === 'network')
          if (transient && attempts <= RETRIES) {
            retriedRequests++
            await sleep(retryBackoffMs(attempts))
            continue
          }
          break // final failure (or a non-transient error)
        }
      }
      const elapsedMs = Date.now() - tReq
      httpElapsed.push(Math.max(0, lastHttpMs))
      const tProc = Date.now()
      try {
        if (!pay) throw finalErr ?? new Error('request failed without an error object')
        if (pay.extraction.kind === 'unrecognized') unrecognizedPay++
        if (sec.httpStatus === null) sec.httpStatus = pay.status
        sec.received = (sec.received ?? 0) + (pay.extraction.receivedCount ?? 0)
        sec.valid = (sec.valid ?? 0) + pay.extraction.count
        if (pay.extraction.pagination?.detected && !sec.pagination?.detected) {
          sec.pagination = pay.extraction.pagination
        }
        // ── Phase 15.7 classification of THIS response (before any data
        //    decision — the ledger is filled even when nothing is stored)
        const klass = classifyGetCustPayBody(pay.raw, pay.extraction)
        classDiag(klass, null, pay, null, sarfasl, { side, elapsedMs, httpMs: lastHttpMs, attempts })
        if (UNUSABLE_CLASSES.has(klass)) unusableRequests++
        if (klass === 'valid_records' && validSarfasls.length < 10 && !validSarfasls.includes(sarfasl)) {
          validSarfasls.push(sarfasl)
        }
        // the report belongs to EVERY customer sharing this Sarfasl
        for (const erpCode of sarfaslToCustomers.get(sarfasl) ?? []) {
          const fallbackDate = new Date()
          let latestMandeh: number | null = null
          const seenKeys = new Set<string>()
          for (const rec of pay.items) {
            const code =
              fStr(rec, PAY_CODE) ??
              `pay-${holooContentHash({ c: erpCode, r: rec }).slice(0, 16)}`
            if (seenKeys.has(code)) sec.duplicates++
            seenKeys.add(code)
            sec.checked++
            const hash = holooContentHash(rec)
            const price = fNum(rec, PAY_PRICE) ?? 0
            const date = parseHolooDate(fStr(rec, PAY_DATE) ?? rec['Date'], fallbackDate)
            const mandeh = fNum(rec, PAY_MANDEH)
            if (mandeh !== null) latestMandeh = mandeh
            const data = {
              customerErpCode: erpCode,
              code,
              name: fStr(rec, PAY_NAME),
              price,
              date,
              mandeh,
              contentHash: hash,
              lastSyncedAt: new Date(),
            }
            const existing = await db.erpPayment.findUnique({
              where: { customerErpCode_code: { customerErpCode: erpCode, code } },
            })
            if (!existing) {
              await db.erpPayment.create({ data })
              sec.created++
            } else if (existing.contentHash !== hash) {
              await db.erpPayment.update({ where: { id: existing.id }, data })
              sec.updated++
            } else {
              // Phase 15.6 — batched touch below (no per-row write)
              unchangedPaymentIds.push(existing.id)
              sec.unchanged++
            }
          }
          // refresh the customer's balance from the report — ONLY when the
          // classified response carried actual payment records with a Mandeh
          // field (Phase 15.7: unknown/empty/error classes NEVER overwrite
          // a previously verified balance — `{}` in particular is NOT a
          // zero-balance proof; old balances are kept until a VALID record
          // arrives). Phase 17 §4.5: valid_records proves payment RECORDS
          // (a STRONG field) — the balance still moves ONLY on a valid
          // Mandeh field, the two decisions stay separate.
          if (klass === 'valid_records' && latestMandeh !== null) {
            await db.erpCustomer.update({
              where: { erpCode },
              data: { mandeh: latestMandeh, lastSyncedAt: new Date() },
            })
          }
        }
      } catch (e) {
        addError(e)
        sec.fetchErrors = (sec.fetchErrors ?? 0) + 1
        he = e instanceof HolooError ? e : null
        unusableRequests++
        // Phase 15.7 — the thrown dimension folds into the classification
        // ledger (http_error / timeout / network → per-request diag)
        const klass: GetCustPayClass = he
          ? he.kind === 'timeout'
            ? 'timeout'
            : he.kind === 'http' || he.kind === 'auth'
              ? 'http_error'
              : 'unknown_structure'
          : 'unknown_structure'
        classDiag(klass, he ? `[${he.kind}] ${he.message.slice(0, 80)}` : null, null, he, sarfasl, { side, elapsedMs, httpMs: lastHttpMs, attempts })
      }
      totalProcMs += Date.now() - tProc
      processed++
      if (processed % HEARTBEAT_EVERY === 0) await heartbeat()
      // pacing: sequential = the EXACT pre-17 fixed delay (byte-compatible
      // semantics); concurrent = the same base × ±10% jitter so C workers
      // do not synchronize into bursts (mission §6.8 — jitter)
      const tDelay = Date.now()
      const pace = CONCURRENCY > 1 ? Math.round(PACING * (0.9 + Math.random() * 0.2)) : PACING
      await sleep(pace)
      totalDelayMs += Date.now() - tDelay
    }
    // ── the executor: default sequential (1) = today's behavior exactly;
    //    2/4 = a bounded worker pool over the SAME unique-Sarfasl list —
    //    no extra requests, just less idle waiting (the owner opts in
    //    after evaluating their own service capacity; mission §6.5–§6.6).
    if (CONCURRENCY <= 1) {
      for (const sarfasl of uniqueSarfasls) await processOne(sarfasl)
    } else {
      let next = 0
      const worker = async (): Promise<void> => {
        while (true) {
          const i = next++ // JS single-threaded — the take is atomic
          if (i >= uniqueSarfasls.length) return
          await processOne(uniqueSarfasls[i])
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, uniqueSarfasls.length) }, () => worker()),
      )
    }
    // Phase 15.7 — publish the ledger on the section (counters ALWAYS; the
    // ≤40 failed/unknown diags + ≤40 failed Sarfasls as bounded evidence)
    sec.payClasses = payClasses
    sec.payDiag = payDiag
    sec.failedSarfasls = failedSarfasls
    sec.validSarfasls = validSarfasls
    sec.fetchMs = Date.now() - t0
    // ── Phase 17 (mission §5.2/§6) — the EXPLICIT totals, kept separate
    //    from the ≤40 stored samples, + the measured timing statistics.
    const unknownClasses = (payClasses['empty_object'] ?? 0) + (payClasses['null_body'] ?? 0) +
      (payClasses['string_body'] ?? 0) + (payClasses['unknown_structure'] ?? 0) +
      (payClasses['service_error'] ?? 0) + (payClasses['http_error'] ?? 0) + (payClasses['timeout'] ?? 0)
    const validClasses = (payClasses['valid_records'] ?? 0) + (payClasses['valid_no_records'] ?? 0) +
      (payClasses['valid_empty_list'] ?? 0)
    sec.payTotals = {
      requests: dispatched.size,
      valid: validClasses,
      unknown: unknownClasses,
      emptyObject: payClasses['empty_object'] ?? 0,
      samples: payDiag.length,
      dropped: Math.max(0, diagEligible - payDiag.length),
      emptyOutOfChart,
      emptyInChart,
      outOfChart,
      chart: chart && chart.ok ? 'fetched' : uniqueSarfasls.length > 0 ? 'failed' : 'fetched',
    }
    sec.payTiming = {
      count: httpElapsed.length,
      httpMs: timingStats(httpElapsed),
      totalDelayMs,
      totalHttpMs: httpElapsed.reduce((a, b) => a + b, 0),
      totalProcMs,
      concurrency: CONCURRENCY,
      retries: RETRIES,
      retriedRequests,
      duplicateDispatchBlocked,
    }
    // Task 12.1 — unextractable per-Sarfasl reports are ONE honest summary
    // error (per-report spam would drown the 20-error cap)
    if (unrecognizedPay > 0) {
      addError(`پاسخ ${unrecognizedPay} گزارش GetCustPay ساختار شناسایی‌شده نداشت — پرداخت/مانده آن حساب‌ها این بار استخراج نشد`)
    }
    // Phase 15.6 — batched lastSyncedAt touch for ALL unchanged ErpPayment
    // rows of this run (one updateMany per ≤500 rows; cosmetic stamp only)
    if (unchangedPaymentIds.length && sec.status !== 'error') {
      const stamp = new Date()
      try {
        for (let i = 0; i < unchangedPaymentIds.length; i += 500) {
          await db.erpPayment.updateMany({
            where: { id: { in: unchangedPaymentIds.slice(i, i + 500) } },
            data: { lastSyncedAt: stamp },
          })
        }
      } catch {
        /* cosmetic stamp only — never fails the section */
      }
    }
    // Phase 14/15.5 — payments section status: EVERY requested report
    // failing means the section did NOTHING useful (error); SOME failing =
    // partial. Customers without a Sarfasl never became requests — they are
    // honest noSarfasl evidence, not failures, not successes.
    // Phase 15.7 — `unusableRequests` is the exact per-request failure
    // count (thrown requests + answered-but-unusable bodies: {} / null /
    // string / unknown structure / service error) — never double counted.
    // (unknownClasses computed above with the Phase 17 totals.)
    const failedFetches = unusableRequests
    if (uniqueSarfasls.length > 0 && failedFetches >= uniqueSarfasls.length) {
      sec.status = 'error'
      sec.note = `گزارش پرداخت هیچ‌یک از ${uniqueSarfasls.length} سرفصل این اجرا قابل استفاده نبود`
    } else {
      sec.status = failedFetches > 0 ? 'partial' : 'success'
    }
    if (unknownClasses > 0 && sec.status !== 'error') {
      sec.note = sec.note
        ? `${sec.note}؛ ${unknownClasses} پاسخ GetCustPay قابل تفسیر نبود (ماندهٔ قبلی حفظ شد)`
        : `${unknownClasses} پاسخ GetCustPay قابل تفسیر نبود (ماندهٔ قبلی حفظ شد)`
    }
    // ── Phase 17 (mission §2 — the ROOT-CAUSE evidence notes) ─────────
    if (chart && chart.ok && (payClasses['empty_object'] ?? 0) > 0) {
      // the decisive discriminator, computed from THIS deployment's live
      // data: a `{}` for a code ABSENT from the chart of accounts is the
      // same signature the pre-15.5 ErpCode requests produced (a code that
      // does not exist as a Sarfasl); a `{}` for a code PRESENT in the
      // chart means the account exists and GetCustPay simply has no
      // payment data for it. EVIDENCE — not a final verdict on the
      // service's internal semantics; the connection-test investigation
      // battery (§3) settles the rest per-account.
      const parts: string[] = []
      if (emptyOutOfChart > 0) parts.push(`${emptyOutOfChart} پاسخ {} مربوط به سرفصل‌هایی بود که در چارت حساب‌های هلو (GetSarfasl: ${chart.count} حساب) نیامده‌اند — شواهد: کد به‌عنوان سرفصل وجود ندارد`)
      if (emptyInChart > 0) parts.push(`${emptyInChart} پاسخ {} مربوط به سرفصل‌های موجود در چارت بود — حساب موجود؛ دادهٔ پرداخت در این گزارش نداشت`)
      if (parts.length) {
        sec.note = sec.note ? `${sec.note}؛ ${parts.join('؛ ')}` : parts.join('؛ ')
      }
    }
    if (chart && !chart.ok && uniqueSarfasls.length > 0) {
      sec.note = sec.note
        ? `${sec.note}؛ چارت سرفصل‌ها (GetSarfasl) در این اجرا قابل دریافت نبود — بررسی تقاطعی انجام نشد`
        : 'چارت سرفصل‌ها (GetSarfasl) در این اجرا قابل دریافت نبود — بررسی تقاطعی انجام نشد'
    }
    if (capped) sec.note = sec.note ?? `سقف ${PAYMENT_MAX_CUSTOMERS} مشتری`
    // Phase 15.6 — checkpoint: ONLY a CLEAN FULL reconciliation advances
    // lastFullAt (a partial/incomplete pass retries the full read next
    // time — never past a failed batch; a changed-accounts pass has no
    // checkpoint semantics to advance: the change set is recomputed from
    // the invoices of each run).
    // Phase 15.7 (Task 2.2) — the save itself is now tracked: a failed
    // checkpoint write marks the section 'checkpoint_failed' + 'partial'
    // (never a complete success without the durable edge) — the DATA of
    // this run is already committed and is never rolled back.
    if (fullPass && sec.status === 'success' && uniqueSarfasls.length > 0) {
      const saveErr = await saveHolooSyncCheckpoint('payments', {
        v: 1,
        ...payCp,
        lastFullAt: new Date().toISOString(),
        lastReceived: sec.received ?? 0,
      })
      if (saveErr) applyCheckpointFailure(sec, 'پرداخت‌ها', saveErr, addError)
      else sec.checkpoint = 'saved'
    } else if (fullPass) {
      await markHolooSyncAttempt('payments')
    }
    await heartbeat()
  }
}

/** City lookup for Holoo-imported customers: the (province, city) pair
 *  is the dataset's unique key, but Holoo's province may be absent — fall
 *  back to a UNIQUE city-name match (several names repeat across provinces
 *  by design; an ambiguous name matches NOTHING, the fields stay null). */
function matchIranCity(
  city: string | null,
  ostan: string | null,
): { province: string; city: string; lat: number; lng: number } | null {
  if (!city) return null
  if (ostan) {
    const pair = IRAN_CITIES.find(
      (c) => normalizeFa(c.province) === normalizeFa(ostan) && normalizeFa(c.city) === normalizeFa(city),
    )
    if (pair) return pair
  }
  const byName = IRAN_CITIES.filter((c) => normalizeFa(c.city) === normalizeFa(city))
  return byName.length === 1 ? byName[0] : null
}

/** Create an UNASSIGNED MedPad customer bridged to a Holoo record.
 *  Only bridging/identity fields are pre-filled; city is set ONLY when it
 *  matches the offline Iran dataset (same validation as every other
 *  customer write); coordinates default to the matched city center or
 *  0/0 (the schema requires values — 0/0 means «unknown», rendered as
 *  such everywhere). Operational fields stay untouched for the admin. */
async function createMedpadCustomerFromErp(
  erpCode: string,
  data: { name: string; mobile: string | null; tel: string | null; city: string | null; ostan: string | null },
): Promise<string> {
  const hit = matchIranCity(data.city, data.ostan)
  const created = await db.customer.create({
    data: {
      name: data.name,
      type: 'other', // honest default — the admin re-classifies (doctor/pharmacy/clinic)
      phone: data.mobile ?? data.tel,
      province: hit?.province ?? null,
      city: hit?.city ?? null,
      lat: hit?.lat ?? 0,
      lng: hit?.lng ?? 0,
      erpCode,
    },
    select: { id: true },
  })
  return created.id
}

// ── the scheduler (no new infrastructure — a timer in this process) ──

/** Scheduler tick cadence. Default 30 s (unchanged behavior); the env
 *  knob exists for the concurrency AUDIT TESTS (a 2 s tick lets the test
 *  genuinely race the scheduler against a manual run) — production never
 *  sets it. */
export function holooTickMs(): number {
  const n = Number(process.env.MEDPAD_HOLOO_TICK_MS)
  return Number.isFinite(n) && n >= 1_000 ? n : 30_000
}

export function startHolooScheduler(): void {
  if (guard.__medpadHolooTimer) return
  const tickMs = holooTickMs()
  const timer = setInterval(() => {
    void tick().catch(() => {})
  }, tickMs)
  if (typeof timer.unref === 'function') timer.unref()
  guard.__medpadHolooTimer = timer
  console.log(`[medpad][holoo] scheduler armed (${Math.round(tickMs / 1000)}s tick, config re-read every tick)`)
}

async function tick(): Promise<void> {
  try {
    const cfg = await getHolooConfig()
    if (!cfg.enabled || !isConfigured(cfg)) return
    if (isSyncRunning()) return
    const last = await db.holooSyncLog.findFirst({
      where: { status: { not: 'running' } },
      orderBy: { startedAt: 'desc' },
      select: { startedAt: true },
    })
    if (last) {
      const elapsed = Date.now() - last.startedAt.getTime()
      if (elapsed < cfg.syncIntervalMin * 60_000) return
    }
    await runHolooSync('incremental')
  } catch (e) {
    console.error('[medpad][holoo] scheduler tick failed:', holooSafeError(e))
  }
}

// ── status aggregation (for /api/admin/holoo/status) ─────────────────

/** Phase 14 — the per-section view handed to the UI. Old rows (pre-v2
 *  checkpoints) have NO sections: `sections: null` and the UI renders the
 *  aggregate-only view with an honest «گزارش قدیمی» note. */
export interface HolooSectionView extends HolooSectionReport {}

export interface HolooSyncStatusView {
  running: boolean
  /** ── Phase 15.6 — the durable per-source incremental state (checkpoints,
   *  last success/attempt timestamps) straight from HolooSyncState. */
  sources: HolooSourceStateView[]
  lastRun: {
    id: string
    kind: string
    status: string
    startedAt: string
    finishedAt: string | null
    checked: number
    created: number
    updated: number
    unchanged: number
    deactivated: number
    errors: string[]
    /** run duration when knowable (v2 checkpoints); null = نامشخص */
    durationMs: number | null
    /** TOTAL error count (stored list is capped at 20) */
    errorsTotal: number | null
    errorsDropped: number | null
    /** last liveness signal while the run was in flight */
    heartbeatAt: string | null
    sections: Record<string, HolooSectionView> | null
  } | null
  /** spec §8: آخرین همگام‌سازی موفق — the most recent status='success' run */
  lastSuccess: {
    startedAt: string
    finishedAt: string | null
    checked: number
    created: number
    updated: number
  } | null
  recentLogs: Array<{
    id: string
    kind: string
    status: string
    startedAt: string
    finishedAt: string | null
    checked: number
    created: number
    updated: number
    unchanged: number
    deactivated: number
    errors: string[]
    durationMs: number | null
    errorsTotal: number | null
    errorsDropped: number | null
    heartbeatAt: string | null
    sections: Record<string, HolooSectionView> | null
  }>
  counts: {
    erpCustomers: number
    erpProducts: number
    erpPayments: number
    holooPurchases: number
    linkedCustomers: number
  }
  nextRunInSec: number | null
}

interface ParsedCheckpoint {
  durationMs: number | null
  errorsDropped: number | null
}

/** Defensive checkpoint parse — old/absent/garbage checkpoints never crash
 *  the status view (Phase 14 stage 5: legacy reports must keep rendering). */
function parseCheckpoint(s: string | null): ParsedCheckpoint {
  const empty: ParsedCheckpoint = { durationMs: null, errorsDropped: null }
  if (!s) return empty
  try {
    const v = JSON.parse(s) as {
      durationMs?: unknown
      errorsDropped?: unknown
    }
    return {
      durationMs: typeof v.durationMs === 'number' && Number.isFinite(v.durationMs) ? v.durationMs : null,
      errorsDropped: typeof v.errorsDropped === 'number' ? v.errorsDropped : null,
    }
  } catch {
    return empty
  }
}

/** Defensive per-section parse from the dedicated `sections` column.
 *  Pre-Phase-14 rows have none → null (the UI shows the aggregate view
 *  with an honest «گزارش قدیمی» note instead of fake zeros). */
function parseSections(s: string | null): Record<string, HolooSectionView> | null {
  if (!s) return null
  try {
    const v = JSON.parse(s)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null
    const out: Record<string, HolooSectionView> = {}
    for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object') continue
      const r = raw as Partial<HolooSectionView>
      // only trust well-formed section reports; anything else is skipped
      if (typeof r.status !== 'string') continue
      out[k] = {
        status: (['success', 'partial', 'error', 'not_run'].includes(r.status)
          ? r.status
          : 'error') as HolooSectionView['status'],
        note: typeof r.note === 'string' ? r.note : undefined,
        // Phase 15.6 — the retrieval strategy of this run (defensive:
        // older rows simply lack it)
        strategy:
          typeof r.strategy === 'string' &&
          ['full', 'window', 'window-fallback', 'full-lookback', 'incremental-windows', 'full-accounts', 'changed-accounts'].includes(r.strategy)
            ? (r.strategy as HolooSectionView['strategy'])
            : undefined,
        startedAt: typeof r.startedAt === 'string' ? r.startedAt : '',
        finishedAt: typeof r.finishedAt === 'string' ? r.finishedAt : null,
        fetchMs: typeof r.fetchMs === 'number' ? r.fetchMs : null,
        httpStatus: typeof r.httpStatus === 'number' ? r.httpStatus : null,
        received: typeof r.received === 'number' ? r.received : null,
        valid: typeof r.valid === 'number' ? r.valid : null,
        duplicates: typeof r.duplicates === 'number' ? r.duplicates : 0,
        checked: typeof r.checked === 'number' ? r.checked : 0,
        created: typeof r.created === 'number' ? r.created : 0,
        updated: typeof r.updated === 'number' ? r.updated : 0,
        unchanged: typeof r.unchanged === 'number' ? r.unchanged : 0,
        skipped: typeof r.skipped === 'number' ? r.skipped : 0,
        recordErrors: typeof r.recordErrors === 'number' ? r.recordErrors : 0,
        deactivated: typeof r.deactivated === 'number' ? r.deactivated : 0,
        pagination: r.pagination ?? undefined,
        customers: typeof r.customers === 'number' ? r.customers : undefined,
        fetchErrors: typeof r.fetchErrors === 'number' ? r.fetchErrors : undefined,
        // ── Phase 15.5 fields (defensive: older rows simply lack them)
        windows: Array.isArray(r.windows)
          ? r.windows
              .filter((w) => w && typeof w === 'object')
              .slice(0, 60)
              .map((w) => {
                const win = w as Partial<HolooInvoiceWindowReport>
                return {
                  from: typeof win.from === 'string' ? win.from : '',
                  to: typeof win.to === 'string' ? win.to : '',
                  status: win.status === 'error' ? ('error' as const) : ('success' as const),
                  httpStatus: typeof win.httpStatus === 'number' ? win.httpStatus : null,
                  received: typeof win.received === 'number' ? win.received : null,
                  valid: typeof win.valid === 'number' ? win.valid : 0,
                  fetchMs: typeof win.fetchMs === 'number' ? win.fetchMs : 0,
                  errorKind: typeof win.errorKind === 'string' ? win.errorKind : undefined,
                }
              })
          : undefined,
        sarfaslBed: typeof r.sarfaslBed === 'number' ? r.sarfaslBed : undefined,
        sarfaslBes: typeof r.sarfaslBes === 'number' ? r.sarfaslBes : undefined,
        noSarfasl: typeof r.noSarfasl === 'number' ? r.noSarfasl : undefined,
        // ── Phase 15.7 fields (defensive: older rows simply lack them) —
        // the checkpoint write's OWN state, the GetCustPay class ledger,
        // the bounded per-request diagnostics, and the failed-Sarfasl list
        checkpoint:
          r.checkpoint === 'saved' || r.checkpoint === 'checkpoint_failed'
            ? r.checkpoint
            : undefined,
        payClasses:
          r.payClasses && typeof r.payClasses === 'object' && !Array.isArray(r.payClasses)
            ? (r.payClasses as Record<string, number>)
            : undefined,
        payDiag: Array.isArray(r.payDiag)
          ? (r.payDiag as GetCustPayDiag[]).slice(0, GETCUSTPAY_DIAG_CAP)
          : undefined,
        failedSarfasls: Array.isArray(r.failedSarfasls)
          ? (r.failedSarfasls as string[]).slice(0, 40)
          : undefined,
        // ── Phase 17 fields (defensive: older rows simply lack them) —
        // the explicit totals (separate from the ≤40 samples), the
        // measured timing statistics, and the chart-of-accounts evidence
        payTotals:
          r.payTotals && typeof r.payTotals === 'object' && !Array.isArray(r.payTotals)
            ? (r.payTotals as GetCustPayTotals)
            : undefined,
        payTiming:
          r.payTiming && typeof r.payTiming === 'object' && !Array.isArray(r.payTiming)
            ? (r.payTiming as GetCustPayTiming)
            : undefined,
        chartCount: typeof r.chartCount === 'number' ? r.chartCount : undefined,
        validSarfasls: Array.isArray(r.validSarfasls)
          ? (r.validSarfasls as string[]).slice(0, 10)
          : undefined,
      }
    }
    return Object.keys(out).length ? out : null
  } catch {
    return null
  }
}

export async function holooSyncState(cfg: HolooConfig): Promise<HolooSyncStatusView> {
  const [lastRow, recent, lastSuccessRow, erpCustomers, erpProducts, erpPayments, holooPurchases, linkedCustomers, sources] = await Promise.all([
    db.holooSyncLog.findFirst({ orderBy: { startedAt: 'desc' } }),
    db.holooSyncLog.findMany({ orderBy: { startedAt: 'desc' }, take: 10 }),
    db.holooSyncLog.findFirst({ where: { status: 'success' }, orderBy: { startedAt: 'desc' } }),
    db.erpCustomer.count(),
    db.erpProduct.count(),
    db.erpPayment.count(),
    db.purchase.count({ where: { source: 'holoo' } }),
    db.customer.count({ where: { NOT: { erpCode: null } } }),
    holooSourceStates(),
  ])
  let nextRunInSec: number | null = null
  if (cfg.enabled && isConfigured(cfg) && !isSyncRunning() && lastRow) {
    const elapsedSec = Math.floor((Date.now() - lastRow.startedAt.getTime()) / 1000)
    nextRunInSec = Math.max(0, cfg.syncIntervalMin * 60 - elapsedSec)
  }
  const view = (r: NonNullable<typeof lastRow>) => {
    const cp = parseCheckpoint(r.checkpoint)
    return {
      id: r.id,
      kind: r.kind,
      status: r.status,
      startedAt: r.startedAt.toISOString(),
      finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
      checked: r.checked,
      created: r.created,
      updated: r.updated,
      unchanged: r.unchanged,
      deactivated: r.deactivated,
      errors: safeParseErrors(r.errors),
      durationMs: cp.durationMs,
      errorsTotal: r.errorsTotal ?? null,
      errorsDropped: cp.errorsDropped,
      heartbeatAt: r.heartbeatAt ? r.heartbeatAt.toISOString() : null,
      sections: parseSections(r.sections),
    }
  }
  return {
    running: isSyncRunning(),
    sources,
    lastRun: lastRow ? view(lastRow) : null,
    lastSuccess: lastSuccessRow
      ? {
          startedAt: lastSuccessRow.startedAt.toISOString(),
          finishedAt: lastSuccessRow.finishedAt ? lastSuccessRow.finishedAt.toISOString() : null,
          checked: lastSuccessRow.checked,
          created: lastSuccessRow.created,
          updated: lastSuccessRow.updated,
        }
      : null,
    recentLogs: recent.map(view),
    counts: { erpCustomers, erpProducts, erpPayments, holooPurchases, linkedCustomers },
    nextRunInSec,
  }
}

function safeParseErrors(s: string | null): string[] {
  if (!s) return []
  try {
    const v = JSON.parse(s)
    return Array.isArray(v) ? v.map((x) => String(x).slice(0, 200)).slice(0, 20) : []
  } catch {
    return []
  }
}

// ── read-side blocks shared by the panel + app profile routes ─────────

export interface HolooErpAccount {
  erpCode: string
  code: string | null
  name: string
  mandeh: number
  credit: number
  bedSarfasl: string | null
  besSarfasl: string | null
  active: boolean
  city: string | null
  ostan: string | null
  syncedAt: string
}

export interface HolooErpPaymentView {
  code: string | null
  name: string | null
  price: number
  date: string
  mandeh: number | null
}

/** The Holoo accounting blocks for a MedPad customer's 360 profile:
 *  erpAccount (the ErpCustomer mirror) + the latest ErpPayment rows.
 *  Null/empty when the customer is not linked — the UI renders an explicit
 *  «اتصال هلو برقرار نیست» state, never fabricated numbers. */
export async function erpBlocksFor(
  erpCode: string | null,
): Promise<{ erpAccount: HolooErpAccount | null; erpPayments: HolooErpPaymentView[] }> {
  if (!erpCode) return { erpAccount: null, erpPayments: [] }
  const account = await db.erpCustomer.findUnique({ where: { erpCode } })
  if (!account) return { erpAccount: null, erpPayments: [] }
  const payments = await db.erpPayment.findMany({
    where: { customerErpCode: erpCode },
    orderBy: { date: 'desc' },
    take: 50,
  })
  return {
    erpAccount: {
      erpCode: account.erpCode,
      code: account.code,
      name: account.name,
      mandeh: account.mandeh,
      credit: account.credit,
      bedSarfasl: account.bedSarfasl,
      besSarfasl: account.besSarfasl,
      active: account.active,
      city: account.city,
      ostan: account.ostan,
      syncedAt: account.lastSyncedAt.toISOString(),
    },
    erpPayments: payments.map((p) => ({
      code: p.code,
      name: p.name,
      price: p.price,
      date: p.date.toISOString(),
      mandeh: p.mandeh,
    })),
  }
}
