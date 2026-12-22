import { fStr } from './holoo'
import { toGregorian } from './jalali'

/**
 * Phase 15.2 (Task 76) — the LIVE Holoo customer account statement
 * (کاردکس سرفصل). Pure parsing / arithmetic / text-repair helpers with NO
 * I/O — the fetch + cache layer lives in holoo-kardex-service.ts and the
 * admin API route in src/app/api/customers/[id]/holoo-statement/route.ts.
 *
 * VERIFIED live contract (owner's field test, Dec 2026 — the fixture
 * tools/Holoo-Kardex-1030026.json is the original evidence):
 *
 *   GET /Report/GetSarfasl
 *        → {"report":[{Code,Name,Price},…]}   (a LIST of Sarfasl rows;
 *           the target account's row is matched client-side by Code — no
 *           request parameter is invented)
 *   GET /Report/GetKardexSarfasl?code={ACCOUNT_CODE}&count={COUNT}
 *        → {"report":[{Code,Date,Bed,Bes,Comment},…]}
 *           · records arrive in DESCENDING date order (newest first)
 *           · count=1600 returned the account's full 718-record history
 *             (2023/03/21 … 2026/12/13)
 *           · `Code` is the document/Sanad code and REPEATS across rows
 *             (718 rows / 593 unique in the fixture) — it is NOT a unique
 *             transaction identifier and is NEVER used to deduplicate
 *           · `Date` is a Gregorian "YYYY/MM/DD" string
 *           · `Bed` = بدهکار (debit), `Bes` = بستانکار (credit) — integer
 *             Rial amounts (JSON floats like 0.0 are integral)
 *
 * ── SIGN CONVENTION (documented, applied EVERYWHERE consistently) ──
 *
 *   net movement of a row       = Bed − Bes        (debit is positive)
 *   running balance of a row    = openingBalance + Σ(Bed−Bes) of the rows
 *                                 up to and including it, in CHRONOLOGICAL
 *                                 order
 *   authoritative current bal.  = GetSarfasl Price (مانده سرفصل) — NEVER a
 *                                 sum of the downloaded records
 *   openingBalance (before the oldest FETCHED record)
 *                                = Price − Σ(Bed−Bes) over ALL fetched records
 *
 *   A POSITIVE balance therefore means the account is NET DEBITOR
 *   (بدهکار — the party owes US); a negative balance means NET CREDITOR
 *   (بستانکار). This single convention holds whether the Sarfasl is a
 *   debit-natured or credit-natured account, because the ledger math and
 *   GetSarfasl.Price are the same numbers the service itself reports.
 *   When Price is unavailable the rows get a RELATIVE running balance
 *   (Σ(Bed−Bes) from the oldest fetched record, `anchored=false`) and the
 *   UI labels it explicitly — an unanchored balance is never shown as the
 *   account's real مانده.
 *
 * ── EXACT ARITHMETIC ──
 *
 *   Every Bed/Bes value is validated to be an INTEGRAL finite number and
 *   every total is checked against the IEEE-754 exact-integer bound 2^53:
 *   below that bound integer-valued doubles add/subtract EXACTLY in JS,
 *   so the arithmetic is exact integer arithmetic by construction. A
 *   non-integral amount (real fractions) or a bound violation is an
 *   honest data error, never a silent round-off.
 *
 * ── MOJIBAKE REPAIR (well-defined integration boundary) ──
 *
 *   The live fixture's `Comment` values are Persian text whose UTF-8 bytes
 *   were at some point misinterpreted as a SINGLE-BYTE encoding: the
 *   classic " ÙØ§ÙØªÙØ±" for " فاکتور". Analysis of the actual fixture
 *   proves every one of the 718 comments round-trips losslessly through
 *   latin-1 (encode back to bytes 0x80–0xFF → strict UTF-8 decode), while
 *   Windows-1252/1256 encodings FAIL on the C1 control characters present
 *   in the mojibake — the bad decode was ISO-8859-1. The repair therefore
 *   is: re-encode the string as latin-1 bytes and strict-decode them as
 *   UTF-8, ACCEPTING the result only when it actually contains Persian
 *   script. Applied at THIS parser boundary only (Kardex Comment and
 *   Sarfasl Name — the Report/* statement text fields), never inside UI
 *   components, and never to fields whose live samples were clean.
 *   Correctly-decoded Persian, pure Latin/ASCII and digits are left
 *   untouched — the guards make double-decoding impossible (idempotent).
 */

// ─────────────────────────────────────────────────────────────────────────
// Mojibake repair
// ─────────────────────────────────────────────────────────────────────────

/** Persian/Arabic script presence (incl. ZWNJ) — "already correct" marker. */
function hasPersianScript(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if ((c >= 0x0600 && c <= 0x06ff) || c === 0x200c) return true
  }
  return false
}

/** Any character in the latin-1 high range (the mojibake carrier bytes). */
function hasLatin1High(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0x80 && c <= 0xff) return true
  }
  return false
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true })

/**
 * Repair a Persian string that was UTF-8 text mis-decoded as a single-byte
 * (latin-1) encoding — see the header. Idempotent and lossless for
 * already-correct text: returns the input unchanged unless a full,
 * Persian-containing repair round-trip succeeds.
 */
export function repairHolooText(s: string): string {
  if (!s) return s
  // Fast paths: pure ASCII (numbers, Latin text, punctuation) has no high
  // bytes to mis-decode; text that already carries Persian script is
  // already correctly decoded.
  if (!hasLatin1High(s) || hasPersianScript(s)) return s
  // A true latin-1 mojibake string consists ONLY of U+0000–U+00FF chars.
  // Any char above that (real Persian, real Latin-extended, emoji…) means
  // this is not a pure latin-1 artifact — leave it alone.
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0xff) return s
  }
  const bytes = Buffer.from(s, 'latin1') // exact for U+0000–U+00FF
  try {
    const repaired = STRICT_UTF8.decode(bytes)
    // Accept ONLY when the repair actually produced Persian script — a
    // valid-looking decode of e.g. genuine French/latin-1 text would
    // otherwise be corrupted by accepting it.
    return hasPersianScript(repaired) ? repaired : s
  } catch {
    // not valid UTF-8 → genuine single-byte text; keep as-is
    return s
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Date handling (Gregorian "YYYY/MM/DD" strings — verified live shape)
// ─────────────────────────────────────────────────────────────────────────

export interface GregYMD {
  y: number
  m: number
  d: number
}

/** Parse a Gregorian "YYYY/MM/DD[-…]" Holoo date. Tolerant separators,
 *  stray time parts, non-zero-padded fields; null when not parseable. */
export function parseHolooGregorianDate(v: unknown): GregYMD | null {
  if (typeof v !== 'string') return null
  const m = v.trim().match(/^(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})/)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  return { y, m: mo, d }
}

/** Monotonic comparison key for a Gregorian date (null → +Infinity sorts last). */
export function gregKey(g: GregYMD | null): number {
  return g ? g.y * 10000 + g.m * 100 + g.d : Number.MAX_SAFE_INTEGER
}

// ─────────────────────────────────────────────────────────────────────────
// Tolerant field pickers + exact-integer amount guard
// ─────────────────────────────────────────────────────────────────────────

function pickField(rec: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) {
    const v = rec[k]
    if (v !== undefined && v !== null && v !== '') return v
  }
  return undefined
}

const KX_CODE = ['Code', 'code', 'SanadCode', 'sanadCode', 'DocCode', 'docCode']
const KX_DATE = ['Date', 'date', 'DocDate', 'docDate', 'FacDate']
const KX_BED = ['Bed', 'bed', 'Debit', 'debit']
const KX_BES = ['Bes', 'bes']
const KX_COMMENT = ['Comment', 'comment', 'Description', 'description', 'Note', 'note']

/** EXACT-integer guard for financial amounts. */
const FINT_MAX = 9_007_199_254_740_991 // 2^53 − 1
export const KARDEX_AMOUNT_LIMIT_ERROR =
  'مبلغ تراکنش هلو خارج از بازهٔ دقیق محاسبات است (|مقدار| ≥ 2^53) — دادهٔ نامعتبر، بدون گردکردن'

function toFiniteNumber(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const n = Number(String(v).replace(/,/g, '').trim())
  return Number.isFinite(n) ? n : null
}

function exactAmount(v: unknown, fieldFa: string): { value: number | null; error?: string } {
  const n = toFiniteNumber(v)
  if (n === null) return { value: null, error: `مقدار فیلد ${fieldFa} در تراکنش کاردکس عدد نیست` }
  if (!Number.isInteger(n)) {
    return { value: null, error: `مقدار فیلد ${fieldFa} (${n}) عدد صحیح ریالی نیست — گردکردن مالی مجاز نیست` }
  }
  if (Math.abs(n) > FINT_MAX) {
    return { value: null, error: KARDEX_AMOUNT_LIMIT_ERROR }
  }
  return { value: n }
}

// ─────────────────────────────────────────────────────────────────────────
// Kardex record parsing
// ─────────────────────────────────────────────────────────────────────────

export interface KardexRow {
  /** Holoo document (Sanad) code — REPEATS by design; display only */
  code: string | null
  /** raw date string as received ("2026/12/13") */
  dateStr: string | null
  /** parsed Gregorian date (null when unparsable — such rows are kept,
   *  never dropped silently, and counted in `undatedRows` when ranged) */
  date: GregYMD | null
  /** بدهکار (debit) — integral exact */
  bed: number
  /** بستانکار (credit) — integral exact */
  bes: number
  /** repaired description (mojibake fix applied at this boundary) */
  comment: string
}

export interface KardexParseResult {
  rows: KardexRow[]
  /** records whose Bed/Bes failed the exact-integer validation — the
   *  statement REFUSES such data (honest error) rather than rounding */
  invalidAmountRows: number
  firstInvalidError?: string
}

/** Parse the extracted Kardex record list (the client already unwrapped
 *  the `report` envelope via extractHolooItemsDetailed). One invalid
 *  amount → the whole statement is refused (financial data must be exact
 *  or nothing); the parse result carries the honest count + first error. */
export function parseKardexRecords(items: Record<string, unknown>[]): KardexParseResult {
  const rows: KardexRow[] = []
  let invalidAmountRows = 0
  let firstInvalidError: string | undefined
  for (const rec of items) {
    const bed = exactAmount(pickField(rec, KX_BED), 'بدهکار')
    const bes = exactAmount(pickField(rec, KX_BES), 'بستانکار')
    if (bed.value === null || bes.value === null) {
      invalidAmountRows++
      firstInvalidError ??= bed.error ?? bes.error
      continue
    }
    const dateStr = fStr(rec, KX_DATE)
    rows.push({
      code: fStr(rec, KX_CODE),
      dateStr,
      date: parseHolooGregorianDate(dateStr),
      bed: bed.value,
      bes: bes.value,
      comment: repairHolooText(fStr(rec, KX_COMMENT) ?? ''),
    })
  }
  return { rows, invalidAmountRows, firstInvalidError }
}

// ─────────────────────────────────────────────────────────────────────────
// Sarfasl balance row (GetSarfasl)
// ─────────────────────────────────────────────────────────────────────────

const KS_CODE = ['Code', 'code', 'SarfaslCode', 'sarfaslCode']
const KS_NAME = ['Name', 'name', 'SarfaslName', 'sarfaslName']
const KS_PRICE = ['Price', 'price', 'Mandeh', 'mandeh', 'Balance', 'balance']

export interface SarfaslBalance {
  code: string
  name: string
  /** the authoritative مانده سرفصل — integral exact (validated) */
  price: number
}

/** Canonical comparable form of a Sarfasl/account code (numeric-string
 *  tolerant: "1030026" ≡ 1030026 ≡ " 1030026 "; non-numeric strings
 *  compare as their trimmed selves). */
function canonCode(v: unknown): string | null {
  if (v === undefined || v === null) return null
  const s = String(v).trim()
  if (!s) return null
  const n = Number(s)
  return Number.isFinite(n) ? String(n) : s
}

/**
 * Find the account's row in the GetSarfasl `report` list by Code and
 * validate its Price as an exact integer. A missing row or an invalid
 * price is a RESULT (row:null + reason), never a throw — the caller
 * renders the honest unanchored statement instead of a made-up balance.
 */
export function findSarfaslRow(
  items: Record<string, unknown>[],
  accountCode: string,
): { row: SarfaslBalance | null; reason?: 'no-match' | 'invalid-price'; error?: string } {
  const want = canonCode(accountCode)
  if (want === null) return { row: null, reason: 'no-match' }
  const matched = items.find((rec) => {
    const rc = canonCode(pickField(rec, KS_CODE))
    return rc !== null && rc === want
  })
  if (!matched) return { row: null, reason: 'no-match' }
  const price = exactAmount(pickField(matched, KS_PRICE), 'مانده سرفصل')
  if (price.value === null) {
    return { row: null, reason: 'invalid-price', error: price.error }
  }
  return {
    row: {
      code: fStr(matched, KS_CODE) ?? String(accountCode),
      name: repairHolooText(fStr(matched, KS_NAME) ?? ''),
      price: price.value,
    },
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Statement building (chronological running balance + date-range math)
// ─────────────────────────────────────────────────────────────────────────

/** All totals are guarded to stay within the exact-integer bound. */
function assertExact(sum: number): void {
  if (Math.abs(sum) > FINT_MAX) {
    throw new Error(KARDEX_AMOUNT_LIMIT_ERROR)
  }
}

export interface StatementRow extends KardexRow {
  /** running balance AFTER this row (chronological; see header) */
  balance: number
}

export interface StatementRange {
  /** Gregorian lower bound (inclusive) — null = open */
  from: GregYMD | null
  /** Gregorian upper bound (inclusive) — null = open */
  to: GregYMD | null
}

export interface StatementTotals {
  bed: number
  bes: number
  net: number
}

export interface BuiltStatement {
  rows: StatementRow[]
  /** balance BEFORE the oldest fetched record — Price − Σ(Bed−Bes) of ALL
   *  fetched records (null when unanchored) */
  openingBalance: number | null
  /** net Σ(Bed−Bes) over ALL fetched records (pre-filter) */
  fullNet: number
  /** totals over the DISPLAYED (range-filtered) rows */
  rangeTotals: StatementTotals
  /** totals over ALL fetched rows (pre-filter) — for the honesty note */
  fullTotals: StatementTotals
  /** rows the range filter excluded because their date was unparsable */
  undatedRows: number
  /** true when the authoritative GetSarfasl Price anchored the balances */
  anchored: boolean
  /** rows present in the response (pre-validation) */
  receivedCount: number
  /** rows dropped for invalid amounts (the statement is refused upstream
   *  when > 0 — carried here for the error message) */
  invalidAmountRows: number
}

/**
 * Build the display statement from the parsed rows + the authoritative
 * balance. Records arrive DESCENDING from the API; balances are computed
 * in CHRONOLOGICAL direction, and the returned rows are CHRONOLOGICAL
 * (oldest first) — the UI can reverse them freely.
 *
 * Date-range semantics (explicit):
 *   · a row is IN the range when from ≤ row.date ≤ to (Gregorian);
 *   · rows with an unparsable date are ALWAYS shown when no range is set
 *     and EXCLUDED from a ranged view (counted in undatedRows — never
 *     silently dropped);
 *   · the running balance column is anchored to the AUTHORITATIVE Price
 *     for EVERY row (balance_i = Price − Σ(Bed−Bes of rows AFTER row_i)),
 *     so a ranged view still shows the account's true balance at that
 *     point in time — a range never fabricates balances;
 *   · rangeTotals are the SUMS OF THE DISPLAYED WINDOW ONLY and are
 *     presented in the UI separately from the current balance.
 */
export function buildStatement(
  parsed: KardexParseResult,
  balancePrice: number | null,
  range: StatementRange,
): BuiltStatement {
  const rowsIn = parsed.rows
  // reverse DESCENDING → CHRONOLOGICAL (stable: same-date rows keep the
  // API's relative order, reversed — same-date intra ordering is the
  // service's own ambiguity and is documented as such)
  const chrono = [...rowsIn].reverse()
  let fullBed = 0
  let fullBes = 0
  for (const r of chrono) {
    fullBed += r.bed
    fullBes += r.bes
    assertExact(fullBed)
    assertExact(fullBes)
  }
  const fullNet = fullBed - fullBes
  assertExact(fullNet)
  const anchored = balancePrice !== null
  const openingBalance = anchored ? balancePrice! - fullNet : null
  if (anchored) assertExact(openingBalance!)

  // running balances over ALL rows (chronological), anchored or relative
  const running: number[] = []
  let acc = anchored ? openingBalance! : 0
  for (const r of chrono) {
    acc += r.bed - r.bes
    assertExact(acc)
    running.push(acc)
  }

  // range filter
  const fromK = range.from ? gregKey(range.from) : -Infinity
  const toK = range.to ? gregKey(range.to) : Infinity
  const hasRange = range.from !== null || range.to !== null
  const outRows: StatementRow[] = []
  let undatedRows = 0
  let rangeBed = 0
  let rangeBes = 0
  for (let i = 0; i < chrono.length; i++) {
    const r = chrono[i]
    if (hasRange && r.date === null) {
      undatedRows++
      continue
    }
    const k = gregKey(r.date)
    if (k < fromK || k > toK) continue
    outRows.push({ ...r, balance: running[i] })
    rangeBed += r.bed
    rangeBes += r.bes
    assertExact(rangeBed)
    assertExact(rangeBes)
  }
  const rangeNet = rangeBed - rangeBes
  assertExact(rangeNet)
  return {
    rows: outRows,
    openingBalance,
    fullNet,
    rangeTotals: { bed: rangeBed, bes: rangeBes, net: rangeNet },
    fullTotals: { bed: fullBed, bes: fullBes, net: fullNet },
    undatedRows,
    anchored,
    receivedCount: rowsIn.length + parsed.invalidAmountRows,
    invalidAmountRows: parsed.invalidAmountRows,
  }
}

/** Jalali "1405/09/21" (also Persian/Arabic digits, tolerant separators) →
 *  Gregorian bound; null on any malformed value. */
export function jalaliBoundToGregorian(jalaliStr: unknown): GregYMD | null {
  if (typeof jalaliStr !== 'string') return null
  const norm = jalaliStr
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .trim()
  const m = norm.match(/^(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})$/)
  if (!m) return null
  const jy = Number(m[1])
  const jm = Number(m[2])
  const jd = Number(m[3])
  if (jm < 1 || jm > 12 || jd < 1 || jd > 31) return null
  const g = toGregorian(jy, jm, jd)
  if (!g || g.length < 3 || g.some((x) => !Number.isFinite(x))) return null
  return { y: g[0], m: g[1], d: g[2] }
}
