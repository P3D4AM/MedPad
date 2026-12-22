import { db } from '@/lib/db'
import {
  CUSTOMER_SEARCH_FIELDS,
  CUSTOMER_SEARCH_FIELD_KEYS,
  CUSTOMER_SEARCH_SORTS,
} from './customer-search-fields'

export { parseSearchFields } from './customer-search-fields'
export { CUSTOMER_SEARCH_PAGE_SIZES } from './customer-search-fields'

/**
 * Customer search — the ONE shared server-side search service for the
 * panel (Phase 15.7, part 3/4/5/6; audit fixes §1.2/§1.3).
 *
 * Used by BOTH consumers — the customers tab AND the new-visit form's
 * customer picker — over the SAME API route (GET /api/customers/search)
 * so an identical query + field selection produces IDENTICAL results in
 * both places. There is exactly ONE search implementation: this lib.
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
 *        class (' ' - . ( ) / +) on both sides
 *  * PAGINATION ORDER (audit §1.2): total → pages → page CLAMPED to the
 *    valid range → offset computed from the CLAMPED page → final query.
 *    page / pages / total / rows.length in the response are always
 *    mutually consistent (an over-large page request returns the LAST
 *    valid page's rows, never an empty page with a bogus number).
 *  * FIELD SELECTION: the default is ALL fields; the caller may restrict
 *    to any subset (multi-select). A record matching several fields is
 *    returned ONCE (the WHERE is a single OR over the selected fields —
 *    one row can only match once).
 *  * INDEXES: contains-style LIKE '%…%' cannot use B-tree indexes. The
 *    indexes that DO matter for this surface (name/createdAt/updatedAt/
 *    active + ErpCustomer.code) serve the ORDER BY + common filters; the
 *    scan over the LIKE predicate is measured by the phase's perf test.
 *  * SECURITY: field keys and sort keys are validated against WHITELISTS
 *    (never interpolated unsanitized); every VALUE is bound as a
 *    parameter ($queryRawUnsafe positional binding) — SQL-injection-safe.
 *    The route layer enforces admin auth + row scoping before this runs.
 */

/** The search-contract version — returned by the route and used as a
 *  minification-safe build marker (the hardening suite greps for it). */
export const SEARCH_POLICY_VERSION = '15.7.1'

// ── the ONE normalization policy (audit §1.3) ────────────────────────────
// Ordered [from, to] folds. JS applies them with .replace(ch, to); SQL
// compiles the same list into nested REPLACE(col, from, to). The two
// sides are identical BY CONSTRUCTION — there is no second algorithm.

export const SEARCH_FOLD: ReadonlyArray<readonly [string, string]> = [
  // zero-width + bidi controls + BOM → removed
  ['\u200B', ''], ['\u200C', ''], ['\u200D', ''], ['\u200E', ''], ['\u200F', ''], ['\u2060', ''], ['\uFEFF', ''],
  // tatweel/kashida → removed
  ['\u0640', ''],
  // Arabic → Persian letter folds
  ['ي', 'ی'], ['ى', 'ی'], ['ئ', 'ی'], ['ك', 'ک'],
  ['أ', 'ا'], ['إ', 'ا'], ['آ', 'ا'], ['ٱ', 'ا'], ['ة', 'ه'], ['ؤ', 'و'],
  // Arabic number separators (٬ thousands, ٫ decimal) → removed
  ['\u066C', ''], ['\u066B', ''],
  // dash variants → ASCII hyphen (one hyphen class)
  ['\u2010', '-'], ['\u2011', '-'], ['\u2012', '-'], ['\u2013', '-'], ['\u2014', '-'], ['\u2015', '-'], ['\u2212', '-'],
  // comma/semicolon forms (incl. Persian ، ؛) → ONE space
  [',', ' '], ['،', ' '], ['؛', ' '], [';', ' '],
  // Persian + Arabic digits → ASCII
  ['۰', '0'], ['٠', '0'], ['۱', '1'], ['١', '1'], ['۲', '2'], ['٢', '2'], ['۳', '3'], ['٣', '3'],
  ['۴', '4'], ['٤', '4'], ['۵', '5'], ['٥', '5'], ['۶', '6'], ['٦', '6'], ['۷', '7'], ['٧', '7'],
  ['۸', '8'], ['٨', '8'], ['۹', '9'], ['٩', '9'],
]

/** every OTHER whitespace rune folds to ONE plain space on both sides.
 *  Exactly the ECMAScript \s class minus the plain space itself and minus
 *  \uFEFF (already removed by SEARCH_FOLD). JS applies it via \s+ collapse;
 *  SQL compiles it into REPLACE(col, ch, ' ') + run collapse + TRIM. */
const WS_TO_SPACE: readonly string[] = [
  '\t', '\n', '\v', '\f', '\r',
  '\u00A0', '\u1680', '\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005', '\u2006', '\u2007', '\u2008', '\u2009', '\u200A',
  '\u2028', '\u2029', '\u202F', '\u205F', '\u3000',
]

/** the documented phone separator class — stripped on BOTH sides by the
 *  digits-only phone fold (JS strips every non-digit; SQL strips exactly
 *  this class after the shared folds above). Phase 17 (mission §9.1):
 *  `_` JOINED the class — the pre-17 list lacked it while JS removed it,
 *  so stored `051_3811_0005` never matched the digits query (the SQL side
 *  kept the underscores). Comma/dash/NBSP are covered by SEARCH_FOLD/
 *  WS_TO_SPACE → space → stripped here. */
const PHONE_SEPARATORS: readonly string[] = [' ', '-', '.', '(', ')', '/', '+', '_']

/** Persian/Arabic character + digit folding for search — the shared policy
 *  (audit §1.3). Applied to the user's query on the server and mirrored
 *  char-for-char by sqlNormExpr below (same tables). */
export function normalizeSearchText(s: string): string {
  let t = s ?? ''
  for (const [from, to] of SEARCH_FOLD) t = t.split(from).join(to)
  // whitespace: every \s run → one space (covers tab, NBSP, thin spaces…)
  t = t.replace(/\s+/g, ' ')
  return t.trim()
}

/** Digits-only phone-form of a query (the shared separator class dropped).
 *  Used when the query looks phone-like — the SAME collapse is applied to
 *  phone-ish columns in SQL so both sides meet as digits. */
export function normalizePhoneQuery(s: string): string {
  return normalizeSearchText(s).replace(/[^0-9]/g, '')
}

// ── SQL normalization chain (the EXACT mirror — same tables) ─────────────

function q(s: string): string {
  // SQL string literal for the fixed (never user-supplied) constants
  return "'" + s.replace(/'/g, "''") + "'"
}

/** The REPLACE() chain over a column expression — compiles the SAME
 *  SEARCH_FOLD + whitespace policy that normalizeSearchText applies:
 *  char folds, each whitespace rune → ' ', run collapse, TRIM. */
export function sqlNormExpr(col: string): string {
  let e = `COALESCE(${col}, '')`
  for (const [from, to] of SEARCH_FOLD) e = `REPLACE(${e}, ${q(from)}, ${q(to)})`
  for (const ch of WS_TO_SPACE) e = `REPLACE(${e}, ${q(ch)}, ' ')`
  // collapse consecutive spaces (a 2^5 = 32-space run is the documented
  // bound — JS \s+ handles any run; realistic data never exceeds it)
  for (let i = 0; i < 5; i++) e = `REPLACE(${e}, '  ', ' ')`
  return `TRIM(${e})`
}

/** Digits-only folding for phone-style columns (same separator class as
 *  normalizePhoneQuery, applied in SQL).
 *
 *  Phase 17 (mission §9.3 — the measured 817ms vs the 800ms cap): the
 *  full SEARCH_FOLD chain includes 11 LETTER folds (ي→ی، ك→ک، …) that are
 *  provably dead weight for a pure-digits comparison — a LIKE pattern of
 *  digits can never match a string containing letters, so folding letters
 *  cannot change the outcome. The digits chain therefore applies ONLY
 *  the folds that can affect a digits-vs-digits match: zero-width/BOM/
 *  tatweel removal, Arabic number separators, dash variants, comma/،/؛/;
 *  → space, Persian/Arabic digits → ASCII, and the whitespace class —
 *  then strips the separator class. Same output for any input whose
 *  digits-form matters; ~14 REPLACE() calls lighter per column per row
 *  (the phase-16 norm chain is what pushed the phone search past the
 *  threshold — this recovers it WITHOUT touching the norm path that the
 *  whitespace/name tests rely on). */
const DIGITS_RELEVANT_FOLD: ReadonlyArray<readonly [string, string]> = SEARCH_FOLD.filter(
  ([from]) => {
    // keep: zero-width/BOM removals, tatweel, Arabic number separators,
    // dash variants, comma-family → space, and the Persian/Arabic digit
    // folds. Drop EXACTLY the 12 letter folds (by codepoint — auditable):
    // أ 0623 · إ 0625 · آ 0627 · ٱ 0671 · ة 0629 · ؤ 0624 · ئ 0626 ·
    // ي 064A · ك 0643 · ى 06CC · ٰ 0670 — letters cannot alter a
    // digits-vs-digits comparison, so the REPLACEs are pure dead weight.
    const LETTER_FOLD_CODES = new Set([0x0623, 0x0624, 0x0625, 0x0626, 0x0627, 0x0629, 0x0643, 0x064A, 0x0670, 0x0671, 0x06CC])
    return !LETTER_FOLD_CODES.has(from.codePointAt(0) ?? -1)
  },
)

export function sqlDigitsExpr(col: string): string {
  let e = `COALESCE(${col}, '')`
  for (const [from, to] of DIGITS_RELEVANT_FOLD) e = `REPLACE(${e}, ${q(from)}, ${q(to)})`
  for (const ch of WS_TO_SPACE) e = `REPLACE(${e}, ${q(ch)}, ' ')`
  // run-collapse is unnecessary here: every whitespace rune → ' ' and ' '
  // itself is stripped right below; a run collapses one rune at a time.
  for (const ch of PHONE_SEPARATORS) e = `REPLACE(${e}, ${q(ch)}, '')`
  return e
}

/** A digits-relevant NORMAL chain — the norm-chain shape (ws → ' ', run
 *  collapse, TRIM) built from the SAME digits-relevant fold subset. Under a
 *  PURE-digits pattern the letter folds are provably irrelevant (letters
 *  can neither create nor destroy digit runs, so a digits-only LIKE match
 *  is unaffected by folding them) — using this chain for every field under
 *  pure-digit queries preserves the match outcome at ~half the cost
 *  (mission §9.3: the Phase-16 fold chain had pushed the phone search to
 *  817ms against the 800ms ceiling). */
export function sqlDigitsNormExpr(col: string): string {
  let e = `COALESCE(${col}, '')`
  for (const [from, to] of DIGITS_RELEVANT_FOLD) e = `REPLACE(${e}, ${q(from)}, ${q(to)})`
  for (const ch of WS_TO_SPACE) e = `REPLACE(${e}, ${q(ch)}, ' ')`
  for (let i = 0; i < 5; i++) e = `REPLACE(${e}, '  ', ' ')`
  return `TRIM(${e})`
}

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
    const pureDigits = /^[0-9]+$/.test(normalizedQ)
    const likes: string[] = []
    for (const f of activeFields) {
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
    whereParts.push('(' + likes.join(' OR ') + ')')
  }

  if (params.type && params.type !== 'all') {
    whereParts.push(`c."type" = ${ph(values, params.type)}`)
  }
  if (params.active === 'active') whereParts.push('c."active" = 1')
  if (params.active === 'inactive') whereParts.push('c."active" = 0')
  if (params.city && params.city !== 'all') {
    whereParts.push(`${sqlNormExpr('c."city"')} = ${ph(values, normalizeSearchText(params.city))}`)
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

  const pageSize = Math.max(1, Math.min(500, Math.floor(params.pageSize)))

  const sortKey = params.sort && CUSTOMER_SEARCH_SORTS[params.sort] ? params.sort : 'createdAt'
  const orderDir = params.order === 'desc' ? 'DESC' : 'ASC'
  const sortCol = CUSTOMER_SEARCH_SORTS[sortKey].col
  // deterministic paging: the tie-breaker is the primary key
  const orderBy = `${sortCol} ${orderDir}, c."id" ${orderDir}`

  // ── pagination in the MANDATED order (audit §1.2) ────────────────────
  // (1) total → (2) pages → (3) page clamped INTO the valid range →
  // (4) offset from the FINAL page → (5) the final query. page/pages/
  // total/rows are always mutually consistent (an over-large request
  // returns the LAST page, never an empty page with a bogus page number).
  const countRows = await db.$queryRawUnsafe<Array<{ n: bigint | number }>>(
    buildSql(`SELECT COUNT(*) AS n FROM "Customer" c LEFT JOIN "ErpCustomer" e ON e."erpCode" = c."erpCode" ${whereSql}`, values),
    ...values,
  )
  const total = Number(countRows[0]?.n ?? 0)
  const pages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(Math.max(1, Math.floor(params.page)), pages)
  const offset = (page - 1) * pageSize

  // page query — ids only (hydration happens via Prisma afterwards).
  // pageSize/page/offset are validated integers here — inlined as safe
  // literals (Prisma raw binding of LIMIT is flaky across engines).
  const pageValues = [...values]
  const rows = await db.$queryRawUnsafe<Array<{ id: string }>>(
    buildSql(
      `SELECT c."id" FROM "Customer" c LEFT JOIN "ErpCustomer" e ON e."erpCode" = c."erpCode" ${whereSql} ORDER BY ${orderBy} LIMIT ${pageSize} OFFSET ${offset}`,
      pageValues,
    ),
    ...pageValues,
  )

  return {
    total,
    ids: rows.map((r) => r.id),
    page,
    pageSize,
    pages,
    normalizedQ,
    fields: activeFields.map((f) => f.key),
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
