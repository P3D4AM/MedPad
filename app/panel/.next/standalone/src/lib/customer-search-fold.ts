/**
 * The search FOLD POLICY leaf module (Phase 18 / v1.9.16-dev.13).
 *
 * History: these tables + builders lived inside src/lib/customer-search.ts
 * (Phase 15.7, audit §1.3). Phase 18 needs the SAME tables to ALSO compile
 * the trigger bodies that maintain the stored norm columns (see
 * src/lib/customer-search-store.ts) — so the tables moved to this leaf so
 * every consumer (engine, store, DDL) imports ONE definition. The public
 * surface is re-exported unchanged by customer-search.ts, so no consumer
 * import changes.
 *
 * The policy itself is UNCHANGED — Phase 18 only removes the per-query
 * REPLACE() cost, never the semantics: normalizeSearchText() (JS side) and
 * sqlNormExpr()/sqlDigitsExpr() (SQL side) remain byte-identical compilers
 * of these same tables. The stored-column layer (customer-search-store.ts)
 * is generated FROM these tables, so query-time and write-time folding are
 * symmetric BY CONSTRUCTION — there is still exactly ONE algorithm.
 */

/** Ordered [from, to] folds. JS applies them with .replace(ch, to); SQL
 *  compiles the same list into nested REPLACE(col, from, to). The two
 *  sides are identical BY CONSTRUCTION — there is no second algorithm. */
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
export const WS_TO_SPACE: readonly string[] = [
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
export const PHONE_SEPARATORS: readonly string[] = [' ', '-', '.', '(', ')', '/', '+', '_']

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

export function q(s: string): string {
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
 *  cannot change the outcome. The digits chain therefore applies ONLY the
 *  folds that can affect a digits-vs-digits match: zero-width/BOM/
 *  tatweel removal, Arabic number separators, dash variants, comma/،/؛/;
 *  → space, Persian/Arabic digits → ASCII, and the whitespace class —
 *  then strips the separator class. Same output for any input whose
 *  digits-form matters; ~14 REPLACE() calls lighter per column per row
 *  (the phase-16 norm chain is what pushed the phone search past the
 *  threshold — this recovers it WITHOUT touching the norm path that the
 *  whitespace/name tests rely on). */
const LETTER_FOLD_CODES = new Set([0x0623, 0x0624, 0x0625, 0x0626, 0x0627, 0x0629, 0x0643, 0x064A, 0x0670, 0x0671, 0x06CC])

export const DIGITS_RELEVANT_FOLD: ReadonlyArray<readonly [string, string]> = SEARCH_FOLD.filter(
  ([from]) => !LETTER_FOLD_CODES.has(from.codePointAt(0) ?? -1),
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
