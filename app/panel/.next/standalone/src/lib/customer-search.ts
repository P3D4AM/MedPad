import { db } from '@/lib/db'
import {
  CUSTOMER_SEARCH_FIELDS,
  CUSTOMER_SEARCH_FIELD_KEYS,
  CUSTOMER_SEARCH_SORTS,
} from './customer-search-fields'
import {
  normalizeSearchText,
  normalizePhoneQuery,
  sqlNormExpr,
  sqlDigitsExpr,
  sqlDigitsNormExpr,
} from './customer-search-fold'
import { fastLayerOk, FAST_COLS } from './customer-search-store'

export { parseSearchFields } from './customer-search-fields'
export { CUSTOMER_SEARCH_PAGE_SIZES } from './customer-search-fields'
// the fold policy surface (unchanged since Phase 15.7 — now compiled from
// the shared leaf module so the trigger layer uses the SAME tables)
export { SEARCH_FOLD, normalizeSearchText, normalizePhoneQuery, sqlNormExpr, sqlDigitsExpr, sqlDigitsNormExpr } from './customer-search-fold'
export { SEARCH_STORE_VERSION } from './customer-search-store'

/**
 * Customer search — the ONE shared server-side search service for the
 * panel (Phase 15.7, part 3/4/5/6; audit fixes §1.2/§1.3; Phase 18).
 *
 * Used by BOTH consumers — the customers tab, the standalone results page
 * (Phase 18, mission §4) AND the new-visit form's customer picker — over
 * the SAME API route (GET /api/customers/search) so an identical query +
 * field selection produces IDENTICAL results everywhere. There is exactly
 * ONE search implementation: this lib.
 *
 * DESIGN (per the phase instruction):
 *  * SERVER-SIDE everything: filtering, normalization, pagination
 *    (LIMIT/OFFSET), and sorting all happen in SQL — the browser never
 *    receives the full customer table, and never filters it in JS.
 *  * NORMALIZATION is symmetric BY CONSTRUCTION (Phase 15.7 audit §1.3):
 *    ONE ordered fold table (SEARCH_FOLD + WS_FOLD) drives BOTH sides —
 *    normalizeSearchText() applies it to the query in JS and
 *    sqlNormExpr() compiles the IDENTICAL chain into SQL REPLACE()s.
 *    Shared policy:
 *      - ي ى ئ → ی · ك → ک · أ إ آ ٱ → ا · ة → ه · ؤ → و
 *      - Persian ۰-۹ and Arabic ٠-٩ digits → ASCII 0-9
 *      - zero-width/control + tatweel removed
 *      - ٬ ٫ (Arabic number separators) removed
 *      - dash variants (‑ ‒ – — ― −) → ASCII '-'
 *      - , ، ؛ ; → one space (word separators)
 *      - every whitespace rune (tab/NBSP/thin/… — the JS \s class) → one
 *        space, runs collapsed, ends trimmed — ON BOTH SIDES
 *      - phone-style folding to digits over the documented separator
 *        class (' ' - . ( ) / + _) on both sides
 *  * PHASE 18 (mission §3 — the real query-cost fix): the same fold chain
 *    is applied ONCE AT WRITE TIME into stored shadow columns (see
 *    customer-search-store.ts — triggers + boot backfill, generated from
 *    the same tables). When the layer is present the WHERE matches the
 *    STORED columns with plain LIKE — zero REPLACE() per row at query
 *    time. When absent (pre-migration boot, MEDPAD_SEARCH_LEGACY=1) the
 *    engine runs the legacy inline REPLACE chains — identical semantics
 *    (same builders, same tables). The equivalence is test-enforced
 *    (test-customer-search18.sh compares both paths row-for-row).
 *  * PAGINATION (audit §1.2 + Phase 18 single-scan): the page query
 *    carries `COUNT(*) OVER() AS cnt` — ONE scan computes the page rows
 *    AND the matched total (the pre-18 engine ran the full WHERE twice:
 *    once for COUNT, once for the page). The clamp contract is preserved
 *    exactly: an over-large page request (empty page beyond the last)
 *    triggers the resolve-clamp-requery path and returns the LAST valid
 *    page's rows; page/pages/total/rows stay mutually consistent.
 *  * FIELD SELECTION: the default is ALL fields; the caller may restrict
 *    to any subset (multi-select). A record matching several fields is
 *    returned ONCE (the WHERE is a single OR over the selected fields —
 *    one row can only match once).
 *  * INDEXES: contains-style LIKE '%…%' cannot use B-tree indexes; the
 *    norm-column layer removes the per-row fold cost that dominated the
 *    measured latency (the remaining scan is a plain LIKE per row). The
 *    existing indexes (name/createdAt/updatedAt/active/type +
 *    ErpCustomer.code) still serve the ORDER BY paths and the equality
 *    filters exactly as before.
 *  * SECURITY: field keys and sort keys are validated against WHITELISTS
 *    (never interpolated unsanitized); every VALUE is bound as a
 *    parameter ($queryRawUnsafe positional binding) — SQL-injection-safe.
 *    The route layer enforces admin auth + row scoping before this runs.
 */

/** The search-contract version — returned by the route and used as a
 *  minification-safe build marker (the hardening suite greps for it). */
export const SEARCH_POLICY_VERSION = '15.7.1'

// ── the search execution ──────────────────────────────────────────────

export interface CustomerSearchParams {
  /** the search phrase (already raw — normalized here) */
  q: string
  /** selected field keys (empty/undefined = all fields) */
  fields?: string[]
  /** 1-based page number */
  page: number
  /** page size (allowed 25/50/100/200 — enforced by the route) */
  pageSize: number
  /** sort key (whitelist: name|lastName|createdAt|updatedAt) */
  sort?: string
  /** asc | desc */
  order?: 'asc' | 'desc'
  /** optional equality filters (the tab's existing filter bar) */
  type?: string
  active?: 'all' | 'active' | 'inactive'
  city?: string
  /** only customers assigned to this employee */
  employeeId?: string
  /** only customers with NO assignment */
  unassigned?: boolean
}

export interface CustomerSearchOutcome {
  /** matched rows TOTAL (for the pager) */
  total: number
  /** the current page's customer ids (ordered) */
  ids: string[]
  /** 1-based current page — ALWAYS within the valid range */
  page: number
  pageSize: number
  /** total pages (≥1 — an empty result is page 1 of 1) */
  pages: number
  /** the actual normalized query used (evidence for the perf report) */
  normalizedQ: string
  /** which fields were searched */
  fields: string[]
  /** Phase 18 — the DB-side time of the search queries (ms) */
  dbMs: number
  /** Phase 18 — which engine ran ('fast' = stored norm columns,
   *  'legacy' = inline REPLACE chains; identical results either way) */
  engine: 'fast' | 'legacy'
}

/** Execute the shared search (ids only — the caller hydrates the rows via
 *  Prisma with the SAME include shape as the classic list route). Throws
 *  only on DB failure (the route maps that to a Persian 500). */
export async function searchCustomers(params: CustomerSearchParams): Promise<CustomerSearchOutcome> {
  const allFieldDefs = CUSTOMER_SEARCH_FIELDS
  const wantedKeys = (params.fields ?? []).filter((k) => CUSTOMER_SEARCH_FIELD_KEYS.includes(k))
  const activeFields = wantedKeys.length ? allFieldDefs.filter((f) => wantedKeys.includes(f.key)) : allFieldDefs

  const normalizedQ = normalizeSearchText(params.q ?? '')
  const digitsQ = normalizePhoneQuery(params.q ?? '')
  const digitsLike = digitsQ.length >= 3 ? digitsQ : null

  const useFast = await fastLayerOk(db)

  const whereParts: string[] = []
  const values: Array<string | number> = []

  if (normalizedQ) {
    // one OR across every selected field; phone-style fields additionally
    // get the digits-only LIKE so formatted numbers still match. A PURE
    // digit query on a phone field is FULLY subsumed by the digits-LIKE
    // (digits-folding = the same fold minus the separator class), so the
    // redundant norm-LIKE is skipped — the measured cost of the shared
    // fold chain halves for phone-style searches.
    // Phase 17 (mission §9.3): a PURE-digits pattern can match ANY field
    // only at positions inside a digit run, and the LETTER folds can
    // neither create nor destroy digit runs — so under a pure-digits query
    // every field's norm chain may use the digits-relevant fold subset
    // (identical match outcome, ~half the REPLACE() cost per row). The
    // phone fields' digits-LIKE keeps its separator-stripping semantics.
    // Phase 18: on the stored-column layer the norm/digits columns ARE
    // those folded forms (computed once at write time) — the same case
    // analysis picks which stored column to LIKE.
    const pureDigits = /^[0-9]+$/.test(normalizedQ)
    const likes: string[] = []
    for (const f of activeFields) {
      if (useFast) {
        // stored norm columns: plain LIKE, zero per-row REPLACE()
        const fast = FAST_COLS[f.key]
        for (const col of fast.norm) {
          if (pureDigits && f.phone && digitsLike) {
            // fully subsumed by the digits columns below — skip
          } else {
            likes.push(`${col} LIKE ${ph(values, `%${normalizedQ}%`)}`)
          }
        }
        if (f.phone && digitsLike) {
          for (const col of fast.digits) {
            likes.push(`${col} LIKE ${ph(values, `%${digitsLike}%`)}`)
          }
        }
      } else {
        // legacy inline REPLACE chains (unchanged Phase-17 behavior)
        for (const col of f.exprs) {
          if (pureDigits && f.phone && digitsLike) {
            likes.push(`${sqlDigitsExpr(col)} LIKE ${ph(values, `%${digitsLike}%`)}`)
          } else {
            const normExpr = pureDigits ? sqlDigitsNormExpr(col) : sqlNormExpr(col)
            likes.push(`${normExpr} LIKE ${ph(values, `%${normalizedQ}%`)}`)
            if (f.phone && digitsLike) {
              likes.push(`${sqlDigitsExpr(col)} LIKE ${ph(values, `%${digitsLike}%`)}`)
            }
          }
        }
      }
    }
    if (likes.length) whereParts.push('(' + likes.join(' OR ') + ')')
  }

  if (params.type && params.type !== 'all') {
    whereParts.push(`c."type" = ${ph(values, params.type)}`)
  }
  if (params.active === 'active') whereParts.push('c."active" = 1')
  if (params.active === 'inactive') whereParts.push('c."active" = 0')
  if (params.city && params.city !== 'all') {
    // the city filter is exact-match AFTER folding: the stored normCity
    // (fast path) is sqlNormExpr(city) — the identical value the legacy
    // path computes inline.
    const cityEq = useFast ? `c."normCity" = ${ph(values, normalizeSearchText(params.city))}` : `${sqlNormExpr('c."city"')} = ${ph(values, normalizeSearchText(params.city))}`
    whereParts.push(cityEq)
  }
  if (params.employeeId) {
    whereParts.push(
      `EXISTS (SELECT 1 FROM "Assignment" a WHERE a."customerId" = c."id" AND a."employeeId" = ${ph(values, params.employeeId)})`,
    )
  }
  if (params.unassigned) {
    whereParts.push(`NOT EXISTS (SELECT 1 FROM "Assignment" a WHERE a."customerId" = c."id")`)
  }

  const whereSql = whereParts.length ? 'WHERE ' + whereParts.join(' AND ') : ''
  const joinSql = `FROM "Customer" c LEFT JOIN "ErpCustomer" e ON e."erpCode" = c."erpCode"`

  const pageSize = Math.max(1, Math.min(500, Math.floor(params.pageSize)))

  const sortKey = params.sort && CUSTOMER_SEARCH_SORTS[params.sort] ? params.sort : 'createdAt'
  const orderDir = params.order === 'desc' ? 'DESC' : 'ASC'
  const sortCol = CUSTOMER_SEARCH_SORTS[sortKey].col
  // deterministic paging: the tie-breaker is the primary key
  const orderBy = `${sortCol} ${orderDir}, c."id" ${orderDir}`

  const t0 = Date.now()
  const run = <T>(sql: string, vals: Array<string | number>) =>
    db.$queryRawUnsafe<T>(buildSql(sql, vals), ...vals)

  // ── pagination, Phase 18 single-scan (contract: audit §1.2) ─────────
  // The page query carries COUNT(*) OVER() — one scan yields the page's
  // ids AND the matched total. The clamp contract is preserved exactly:
  // an over-large page request (rows empty with page > 1) resolves the
  // true total, clamps the page INTO the valid range and re-queries —
  // the caller gets the LAST valid page's rows, page/pages/total/rows
  // always mutually consistent.
  let page = Math.max(1, Math.floor(params.page))
  let offset = (page - 1) * pageSize
  let pageRows = await run<Array<{ id: string; cnt: bigint | number }>>(
    `SELECT c."id", COUNT(*) OVER() AS "cnt" ${joinSql} ${whereSql} ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${offset}`,
    values,
  )
  let total = pageRows.length ? Number(pageRows[0].cnt) : 0
  if (!pageRows.length && page > 1) {
    // resolve the true total (cheap: plain equality/LIKE scan without
    // window/sort), clamp, and re-run the page query
    const countRows = await run<Array<{ n: bigint | number }>>(
      `SELECT COUNT(*) AS n ${joinSql} ${whereSql}`,
      values,
    )
    total = Number(countRows[0]?.n ?? 0)
    const pages = Math.max(1, Math.ceil(total / pageSize))
    page = Math.min(page, pages)
    offset = (page - 1) * pageSize
    pageRows = await run<Array<{ id: string; cnt: bigint | number }>>(
      `SELECT c."id", COUNT(*) OVER() AS "cnt" ${joinSql} ${whereSql} ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${offset}`,
      values,
    )
    total = pageRows.length ? Number(pageRows[0].cnt) : total
  }
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const dbMs = Date.now() - t0

  return {
    total,
    ids: pageRows.map((r) => r.id),
    page,
    pageSize,
    pages,
    normalizedQ,
    fields: activeFields.map((f) => f.key),
    dbMs,
    engine: useFast ? 'fast' : 'legacy',
  }
}

/** positional placeholder counter for the built SQL (SQLite '?') */
function ph(values: Array<string | number>, v: string): string {
  values.push(v)
  return '?'
}

/** interpolate NOTHING user-supplied: only whitelisted identifiers and the
 *  fixed REPLACE constants land in the text; every value is a '?' bound
 *  through $queryRawUnsafe's parameter binding (same engine as the
 *  tagged template — kept as a helper so the two calls stay identical). */
function buildSql(sql: string, values: Array<string | number>): string {
  // sanity guard: the statement's '?' count must equal the bound values
  const marks = (sql.match(/\?/g) ?? []).length
  if (marks !== values.length) {
    throw new Error(`search SQL placeholder mismatch (${marks} markers vs ${values.length} values)`)
  }
  return sql
}
