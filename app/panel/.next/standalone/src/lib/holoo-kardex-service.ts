import { db } from '@/lib/db'
import { getHolooConfig, isConfigured } from './holoo-config'
import { HolooClient, HolooError, holooSafeError } from './holoo'
import {
  buildStatement,
  findSarfaslRow,
  parseKardexRecords,
  type BuiltStatement,
  type KardexRow,
  type SarfaslBalance,
} from './holoo-kardex'

/**
 * Phase 15.2 (Task 76) — the on-demand LIVE customer statement service.
 *
 * Bounded, validated, READ-ONLY: exactly TWO authenticated GETs per miss
 * against the VERIFIED Report endpoints (§1 of the phase instruction) —
 *   GET /Report/GetSarfasl                    (the Sarfasl list)
 *   GET /Report/GetKardexSarfasl?code&count   (the account's Kardex)
 * — no POST/PUT is ever issued by this module, and no endpoint path or
 * parameter beyond these two verified forms is ever requested.
 *
 * ACCOUNT MAPPING (§2): a MedPad customer → Customer.erpCode (the existing
 * durable bridge, untouched) → its ErpCustomer mirror row → the
 * accounting Sarfasl code captured by the sync from the /Customer
 * response: BedSarfasl (سرفصل بدهکار — the customer-as-debtor
 * relationship, the normal customer account) with BesSarfasl
 * (سرفصل بستانکار) as the fallback for credit-linked counterparties. The
 * ErpCode is NEVER used as a Sarfasl code and vice versa.
 *
 * CACHE + DEDUPLICATION (§6, explicitly defined):
 *   · SOURCE — an in-process Map (server memory only; nothing is written
 *     to SQLite — a repeatedly requested statement is never stored as
 *     duplicate financial records). A fresh process starts empty.
 *   · FRESHNESS — TTL (default 90 s) from MEDPAD_HOLOO_KARDEX_CACHE_MS;
 *     entries expire with age, there is no background refresh.
 *   · INVALIDATION — `refresh=1` bypasses and replaces the entry after a
 *     successful fetch; a failed fetch NEVER populates the cache (each
 *     request honestly retries the live service; no negative caching).
 *   · DEDUPLICATION — concurrent requests for the same customer share ONE
 *     in-flight fetch (single-flight), so a cold dialog opened by two
 *     admins issues ONE pair of GETs, not two.
 *   · SOURCE OF TRUTH — the live Holoo API. The cache is a short-lived
 *     request-budget; every refresh re-reads the service, and errors name
 *     the real endpoint that failed.
 */

// ── knobs (all env-overridable for tests; production defaults are the
//    conservative values verified by the owner's live test) ───────────────

/** Per-request budget for BOTH statement GETs — default 60 s = EXACTLY the
 * budget the owner's PROVEN PowerShell reference grants the Kardex GET
 * (`-TimeoutSec 60`; the script's Login gets 30 s). Phase 15.3: reproduce
 * the golden request under the SAME conditions — a 30 s ceiling is NOT
 * what the proven run used, and "matching the proven budget" is the only
 * justified timeout change allowed by the phase instruction. */
export function statementTimeoutMs(): number {
  const n = Number(process.env.MEDPAD_HOLOO_STATEMENT_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : 60_000
}

/** Hard server-side ceiling for the Kardex `count` parameter — the
 *  owner's verified working value (1600); NEVER unbounded. */
export function kardexMaxCount(): number {
  const n = Number(process.env.MEDPAD_HOLOO_KARDEX_MAX_COUNT)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1600
}

/** Cache TTL (ms) — default 90 s; 0 disables caching (always fetch). */
export function kardexCacheTtlMs(): number {
  const n = Number(process.env.MEDPAD_HOLOO_KARDEX_CACHE_MS)
  return Number.isFinite(n) && n >= 0 ? n : 90_000
}

export const KARDEX_DEFAULT_COUNT = 1600

// ── account selection (pure — unit-testable) ────────────────────────────

export interface AccountSelection {
  accountCode: string
  /** which ErpCustomer field carried the accounting Sarfasl code */
  source: 'bedSarfasl' | 'besSarfasl'
}

/**
 * Debit-first selection: the customer's actual accounting relationship is
 * normally the DEBIT Sarfasl (a customer owes the business); a customer
 * row carrying only a credit Sarfasl (or both) resolves to bedSarfasl
 * when present, else besSarfasl. Neither → null (honest unavailable).
 */
export function selectAccountCode(erp: {
  bedSarfasl: string | null
  besSarfasl: string | null
}): AccountSelection | null {
  const bed = (erp.bedSarfasl ?? '').trim()
  const bes = (erp.besSarfasl ?? '').trim()
  if (bed) return { accountCode: bed, source: 'bedSarfasl' }
  if (bes) return { accountCode: bes, source: 'besSarfasl' }
  return null
}

// ── fetch result types ────────────────────────────────────────────────────

export interface StatementFetchOk {
  status: 'ok'
  erpCode: string
  account: AccountSelection
  sarfasl: SarfaslBalance | null
  sarfaslWarning: string | null
  kardexRows: KardexRow[]
  receivedCount: number
  invalidAmountRows: number
  invalidAmountError: string | null
  fetchedAt: string
  /** true when this call was served from the TTL cache (not a live
   * fetch) — reported per CALL, never stored in the cache itself */
  cacheHit: boolean
}

export type StatementFetchResult =
  | StatementFetchOk
  | { status: 'not-linked'; reasonFa: string }
  | { status: 'no-account-code'; reasonFa: string }
  | { status: 'error'; errorKind: string; errorFa: string }

// ── the cache + single-flight ────────────────────────────────────────────

interface CacheEntry {
  data: StatementFetchOk
  fetchedAtMs: number
}
// NOTE: the cache/single-flight key is `${erpCode}:${count}` — a cached
// fetch for count=100 must never be served to a count=1600 request.
const cache = new Map<string, CacheEntry>()
const inFlight = new Map<string, Promise<StatementFetchOk>>()

async function fetchLive(erpCode: string, account: AccountSelection, count: number): Promise<StatementFetchOk> {
  const cfg = await getHolooConfig()
  if (!isConfigured(cfg)) {
    // surface the explicit key problem when there is one (Task 67 rule)
    const e = new HolooError('not-configured', cfg.passwordError ?? 'تنظیمات اتصال هلو کامل نیست')
    throw e
  }
  const client = new HolooClient(cfg, { timeoutMs: statementTimeoutMs() })

  // Phase 15.3 — the two GETs are SEQUENTIAL, never parallel: the proven
  // PowerShell reference issues ONE request at a time, and the phase
  // instruction forbids unnecessary parallel requests against the Holoo
  // service. Order follows the golden battery (GetSarfasl before
  // GetKardexSarfasl). A failed Sarfasl still degrades the statement to
  // unanchored (honest warning) instead of failing the whole feature; a
  // failed Kardex fails the statement (there is nothing to display).
  const sarfaslRes = await client
    .get('Report/GetSarfasl')
    .then((r) => findSarfaslRow(r.items, account.accountCode))
    .catch((e: unknown) => ({ row: null, reason: 'fetch-error' as const, error: holooSafeError(e) }))

  const kardexRaw = await client.get('Report/GetKardexSarfasl', {
    code: account.accountCode,
    count,
  })

  // An UNRECOGNIZABLE Kardex body is an ERROR, never an "empty
  // statement" — the same Task 12.1 honesty rule the sync applies (a valid
  // EMPTY business list {"report":[]} is fine; a body from which nothing
  // could be extracted must not silently render as zero rows).
  if (kardexRaw.extraction.kind === 'unrecognized') {
    throw new HolooError(
      'invalid-response',
      `پاسخ هلو برای Report/GetKardexSarfasl ساختار شناسایی‌شده نداشت (شکل: ${kardexRaw.extraction.shape})`,
    )
  }

  const parsed = parseKardexRecords(kardexRaw.items)
  const fetchedAt = new Date().toISOString()
  let sarfasl: SarfaslBalance | null = null
  let sarfaslWarning: string | null = null
  if (sarfaslRes.row) {
    sarfasl = sarfaslRes.row
  } else {
    const why =
      sarfaslRes.reason === 'no-match'
        ? 'ردیف سرفصل این حساب در پاسخ GetSarfasl نبود'
        : sarfaslRes.reason === 'invalid-price'
          ? sarfaslRes.error ?? 'مانده سرفصل نامعتبر بود'
          : sarfaslRes.error ?? 'فراخوانی Report/GetSarfasl ناموفق بود'
    sarfaslWarning = `مانده لحظه‌ای از Report/GetSarfasl در دسترس نیست (${why}) — ستون مانده به‌صورت «نسبی» نمایش داده می‌شود و مانده قطعی حساب نیست`
  }

  return {
    status: 'ok',
    erpCode,
    account,
    sarfasl,
    sarfaslWarning,
    kardexRows: parsed.rows,
    receivedCount: parsed.rows.length + parsed.invalidAmountRows,
    invalidAmountRows: parsed.invalidAmountRows,
    invalidAmountError: parsed.invalidAmountRows > 0 ? (parsed.firstInvalidError ?? 'دادهٔ مالی نامعتبر') : null,
    fetchedAt,
    // a fresh live fetch is by definition not a cache hit (the caller-level
    // return sites annotate per-call semantics)
    cacheHit: false,
  }
}

/**
 * The complete on-demand statement for one MedPad customer.
 * `count` is clamped to [1, kardexMaxCount()]; `refresh` bypasses the
 * cache; range building (pure) is applied by the caller per request.
 */
export async function getCustomerStatement(
  customerId: string,
  opts: { count?: number; refresh?: boolean } = {},
): Promise<StatementFetchResult> {
  const customer = await db.customer.findUnique({
    where: { id: customerId },
    select: { id: true, erpCode: true },
  })
  if (!customer || !customer.erpCode) {
    return {
      status: 'not-linked',
      reasonFa: 'این مشتری به سرفصل هلو متصل نیست — پس از سینک هلو، صورت‌حساب کارکردکس در دسترس می‌شود',
    }
  }
  const erp = await db.erpCustomer.findUnique({
    where: { erpCode: customer.erpCode },
    select: { erpCode: true, bedSarfasl: true, besSarfasl: true },
  })
  if (!erp) {
    return {
      status: 'not-linked',
      reasonFa: 'آینهٔ هلو برای این مشتری هنوز ساخته نشده است — ابتدا سینک هلو را اجرا کنید',
    }
  }
  const account = selectAccountCode(erp)
  if (!account) {
    return {
      status: 'no-account-code',
      reasonFa: 'کد سرفصل حساب (بدهکار/بستانکار) برای این مشتری در دادهٔ هلو ثبت نشده است — سینک جدید را اجرا کنید یا کد سرفصل را در هلو بررسی کنید',
    }
  }

  const ttl = kardexCacheTtlMs()
  const count = Math.min(Math.max(1, Math.floor(opts.count ?? KARDEX_DEFAULT_COUNT)), kardexMaxCount())
  const key = `${customer.erpCode}:${count}`

  const cached = opts.refresh ? undefined : cache.get(key)
  if (cached && (ttl === 0 || Date.now() - cached.fetchedAtMs < ttl)) {
    return { ...cached.data, cacheHit: true }
  }

  // single-flight: concurrent callers share ONE live fetch
  let p = inFlight.get(key)
  if (!p) {
    p = fetchLive(customer.erpCode, account, count)
    inFlight.set(key, p)
    p.finally(() => inFlight.delete(key)).catch(() => {})
  }

  try {
    const data = await p
    if (data.invalidAmountRows > 0) {
      return {
        status: 'error',
        errorKind: 'invalid-data',
        errorFa: data.invalidAmountError ?? 'دادهٔ مالی نامعتبر در پاسخ کاردکس',
      }
    }
    // only SUCCESSFUL fetches populate the cache (cacheHit is a per-call
    // property — the stored entry always carries false)
    cache.set(key, { data, fetchedAtMs: Date.now() })
    return { ...data, cacheHit: false }
  } catch (e) {
    // a failed fetch never caches; the error is the SAFE classified form
    return { status: 'error', errorKind: e instanceof HolooError ? e.kind : 'unknown', errorFa: holooSafeError(e) }
  }
}

/** Cache introspection for the UI (`hit`, `ageSec`, `ttlSec`). */
export function statementCacheInfo(erpCode: string | null): {
  hit: boolean
  ageSec: number | null
  ttlSec: number
} {
  const ttl = kardexCacheTtlMs()
  const entry = erpCode ? cache.get(erpCode) : undefined
  if (!entry) return { hit: false, ageSec: null, ttlSec: Math.floor(ttl / 1000) }
  return {
    hit: true,
    ageSec: Math.floor((Date.now() - entry.fetchedAtMs) / 1000),
    ttlSec: Math.floor(ttl / 1000),
  }
}

/** Build the display statement from a fetch (pure — per-request ranges). */
export function buildFromFetch(
  fetch: StatementFetchOk,
  range: { from: { y: number; m: number; d: number } | null; to: { y: number; m: number; d: number } | null },
): BuiltStatement {
  return buildStatement(
    { rows: fetch.kardexRows, invalidAmountRows: 0, firstInvalidError: undefined },
    fetch.sarfasl?.price ?? null,
    range,
  )
}

/** test-only cache reset (audit tests run in one process with the panel) */
export function resetStatementCacheForTests(): void {
  cache.clear()
  inFlight.clear()
}
