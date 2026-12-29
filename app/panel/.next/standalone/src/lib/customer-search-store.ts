/**
 * The stored NORM-COLUMN layer (Phase 18 / v1.9.16-dev.13, mission §3).
 *
 * WHY: the Phase-15.7 engine applied the whole fold chain as nested
 * REPLACE() expressions over the columns AT QUERY TIME — correct, but every
 * searched row paid ~70 REPLACE() calls per column per field, twice per
 * request (count + page). Measured on the dev.12 bundle (2,500-row dataset,
 * this sandbox): phone 736ms · name 844ms · address 392ms — the REPLACE
 * chains ARE the dominant cost (contains-LIKE can never use a B-tree
 * index, so the fold chain ran on every row of every scan).
 *
 * WHAT: the SAME fold policy, applied ONCE AT WRITE TIME into stored
 * shadow columns:
 *   Customer    : 13 norm text columns + 4 digits columns
 *   ErpCustomer : 12 norm text columns + 8 digits columns (Phase 19:
 *                 tel/mobile/address/mantagheh/city/ostan/zipCode joined
 *                 the 5 Holoo-account columns of Phase 18)
 * maintained by AFTER INSERT / AFTER UPDATE OF <source columns> triggers
 * (they fire for EVERY writer — Prisma, raw SQL, the app API, Holoo sync —
 * because they live in the database, not in app code), plus an idempotent
 * boot backfill for pre-existing rows.
 *
 * IDENTICAL RESULTS BY CONSTRUCTION: every stored expression is compiled
 * by the ONE fold module (customer-search-fold.ts) — the exact same
 * sqlNormExpr()/sqlDigitsExpr() builders the query-time engine used. A
 * LIKE over the stored column returns the same rows the inline REPLACE
 * chain returned, for every input, because both sides are the same
 * function of the same source text.
 *
 * SAFETY (the mission's migration constraints):
 *  * every statement is idempotent (ADD COLUMN / IF NOT EXISTS / no-op
 *    backfill) — the established boot-migration pattern of this codebase
 *    (see instrumentation.ts);
 *  * purely ADDITIVE — no existing column, row or value is touched; the
 *    backfill only fills the new NULL columns;
 *  * older panel versions writing to a migrated database still fire the
 *    triggers (the DB owns them) — the columns simply stay fresh;
 *  * Prisma never SELECTs/INSERTs these columns (its queries enumerate
 *    schema fields), so the layer is invisible to the app model;
 *  * the engine falls back to the legacy inline chain whenever the layer
 *    is absent (fresh database pre-boot, MEDPAD_SEARCH_LEGACY=1, or any
 *    migration hiccup) — identical semantics either way.
 */
import {
  sqlNormExpr,
  sqlDigitsExpr,
} from './customer-search-fold'

/** The stored-column layer version — surfaced by the search routes as
 *  `engine` (additive evidence field; the search POLICY version stays
 *  '15.7.1' — the wire contract is unchanged). */
export const SEARCH_STORE_VERSION = '19.1'

// ── the column maps (source column → stored norm/digits column) ──────────
// Customer text norms: the 13 searchable source columns of Customer.
const CUSTOMER_TEXT: ReadonlyArray<readonly [string, string]> = [
  ['name', 'normName'],
  ['lastName', 'normLastName'],
  ['title', 'normTitle'],
  ['specialty', 'normSpecialty'],
  ['managerName', 'normManagerName'],
  ['phone', 'normPhone'],
  ['phone2', 'normPhone2'],
  ['address', 'normAddress'],
  ['district', 'normDistrict'],
  ['city', 'normCity'],
  ['province', 'normProvince'],
  ['postalCode', 'normPostalCode'],
  ['erpCode', 'normErpCode'],
]
// Customer digits norms: the phone-style subset (mission §3 keeps phone
// search with full Persian/Arabic digit + separator folding — the digits
// column is exactly sqlDigitsExpr() of the source).
const CUSTOMER_DIGITS: ReadonlyArray<readonly [string, string]> = [
  ['phone', 'digitsPhone'],
  ['phone2', 'digitsPhone2'],
  ['postalCode', 'digitsPostalCode'],
  ['erpCode', 'digitsErpCode'],
]
// ErpCustomer: the 5 Holoo-account columns of Phase 18 …
const ERP_TEXT: ReadonlyArray<readonly [string, string]> = [
  ['code', 'normCode'],
  ['bedSarfasl', 'normBedSarfasl'],
  ['besSarfasl', 'normBesSarfasl'],
  ['nationalId', 'normNationalId'],
  ['economicId', 'normEconomicId'],
  // … plus the 7 Phase-19 contact-mirror columns (the root-cause fix:
  // the values a real Holoo sync leaves ONLY on the mirror row).
  ['tel', 'normTel'],
  ['mobile', 'normMobile'],
  ['address', 'normAddress'],
  ['mantagheh', 'normMantagheh'],
  ['city', 'normCity'],
  ['ostan', 'normOstan'],
  ['zipCode', 'normZipCode'],
]
const ERP_DIGITS: ReadonlyArray<readonly [string, string]> = [
  ['code', 'digitsCode'],
  ['bedSarfasl', 'digitsBedSarfasl'],
  ['besSarfasl', 'digitsBesSarfasl'],
  ['nationalId', 'digitsNationalId'],
  ['economicId', 'digitsEconomicId'],
  ['tel', 'digitsTel'],
  ['mobile', 'digitsMobile'],
  ['zipCode', 'digitsZipCode'],
]

/** the norm assignments of one table's trigger body, over NEW.<col> */
function triggerSets(
  table: 'Customer' | 'ErpCustomer',
  text: ReadonlyArray<readonly [string, string]>,
  digits: ReadonlyArray<readonly [string, string]>,
): string {
  const sets: string[] = []
  for (const [src, dst] of text) sets.push(`"${dst}" = ${sqlNormExpr(`NEW."${src}"`)}`)
  for (const [src, dst] of digits) sets.push(`"${dst}" = ${sqlDigitsExpr(`NEW."${src}"`)}`)
  return sets.join(', ')
}

/** one table's full DDL: ALTERs + INSERT trigger + UPDATE-OF trigger.
 * Phase 19: each trigger is DROPped first then re-CREATEd — an upgraded
 * database must pick up the NEW body (IF NOT EXISTS alone would keep
 * the Phase-18 body forever and let the new shadow columns go stale). */
function tableDdl(
  table: 'Customer' | 'ErpCustomer',
  text: ReadonlyArray<readonly [string, string]>,
  digits: ReadonlyArray<readonly [string, string]>,
): string[] {
  const all = [...text, ...digits]
  const sourceCols = all.map(([src]) => `"${src}"`).join(', ')
  const alters = all.map(([, dst]) => `ALTER TABLE "${table}" ADD COLUMN "${dst}" TEXT`)
  const sets = triggerSets(table, text, digits)
  return [
    ...alters,
    `DROP TRIGGER IF EXISTS "${table}_norm_ins"`,
    `CREATE TRIGGER "${table}_norm_ins" AFTER INSERT ON "${table}" BEGIN UPDATE "${table}" SET ${sets} WHERE "id" = NEW."id"; END`,
    `DROP TRIGGER IF EXISTS "${table}_norm_upd"`,
    `CREATE TRIGGER "${table}_norm_upd" AFTER UPDATE OF ${sourceCols} ON "${table}" BEGIN UPDATE "${table}" SET ${sets} WHERE "id" = NEW."id"; END`,
  ]
}

/** the idempotent backfills: fill every still-NULL shadow column from its
 *  source (a no-op once converged — rows written through the triggers
 *  always carry the folded values; a NULL source folds to '' , never
 *  NULL, so 'normX IS NULL' identifies exactly the un-backfilled rows) */
function backfills(
  table: 'Customer' | 'ErpCustomer',
  text: ReadonlyArray<readonly [string, string]>,
  digits: ReadonlyArray<readonly [string, string]>,
): string[] {
  const all = [...text, ...digits]
  const sets = all
    .map(([src, dst]) =>
      text.some(([s, d]) => s === src && d === dst)
        ? `"${dst}" = ${sqlNormExpr(`"${src}"`)}`
        : `"${dst}" = ${sqlDigitsExpr(`"${src}"`)}`,
    )
    .join(', ')
  const where = all
    .map(([src, dst]) => `("${dst}" IS NULL AND "${src}" IS NOT NULL)`)
    .join(' OR ')
  return [`UPDATE "${table}" SET ${sets} WHERE ${where}`]
}

/** The complete Phase-18 layer, in application order:
 *  ALTERs → triggers → backfill (per table). Boot-idempotent. */
export const CUSTOMER_SEARCH_FAST_DDL: string[] = [
  ...tableDdl('Customer', CUSTOMER_TEXT, CUSTOMER_DIGITS),
  ...backfills('Customer', CUSTOMER_TEXT, CUSTOMER_DIGITS),
  ...tableDdl('ErpCustomer', ERP_TEXT, ERP_DIGITS),
  ...backfills('ErpCustomer', ERP_TEXT, ERP_DIGITS),
]

/** The stored norm columns per searchable expression — the engine's fast
 *  WHERE is compiled from THIS map (keys = the wire field keys). NULL for
 *  fields whose fast path is absent (none today — every expr is stored).
 * Phase 19: the contact fields include the ErpCustomer mirror columns
 * (e.tel/e.mobile/e.address/e.mantagheh/e.city/e.ostan/e.zipCode). */
export const FAST_COLS: Record<string, { norm: string[]; digits: string[] }> = {
  name: { norm: ['c."normName"'], digits: [] },
  lastName: { norm: ['c."normLastName"'], digits: [] },
  title: { norm: ['c."normTitle"', 'c."normSpecialty"'], digits: [] },
  managerName: { norm: ['c."normManagerName"'], digits: [] },
  phone: { norm: ['c."normPhone"', 'e."normTel"', 'e."normMobile"'], digits: ['c."digitsPhone"', 'e."digitsTel"', 'e."digitsMobile"'] },
  phone2: { norm: ['c."normPhone2"'], digits: ['c."digitsPhone2"'] },
  address: { norm: ['c."normAddress"', 'c."normDistrict"', 'e."normAddress"', 'e."normMantagheh"'], digits: [] },
  city: { norm: ['c."normCity"', 'e."normCity"'], digits: [] },
  province: { norm: ['c."normProvince"', 'e."normOstan"'], digits: [] },
  postalCode: { norm: ['c."normPostalCode"', 'e."normZipCode"'], digits: ['c."digitsPostalCode"', 'e."digitsZipCode"'] },
  code: { norm: ['c."normErpCode"', 'e."normCode"'], digits: ['c."digitsErpCode"', 'e."digitsCode"'] },
  sarfasl: { norm: ['e."normBedSarfasl"', 'e."normBesSarfasl"'], digits: ['e."digitsBedSarfasl"', 'e."digitsBesSarfasl"'] },
  nationalId: { norm: ['e."normNationalId"'], digits: ['e."digitsNationalId"'] },
  economicId: { norm: ['e."normEconomicId"'], digits: ['e."digitsEconomicId"'] },
}

/** minimal Prisma surface for the layer probe (keeps this module free of
 *  a db import — callers pass their own client). */
interface RawDb {
  $queryRawUnsafe<T = unknown>(sql: string): Promise<T>
}

let layerCache: boolean | null = null

/** Is the stored-norm layer present AND usable on THIS database?
 *  MEDPAD_SEARCH_LEGACY=1 forces the legacy inline engine (mission §5:
 *  the equivalence tests A/B-compare both paths). The probe is cached per
 *  process — the boot migration installs the layer before the server
 *  accepts its first search request, so the cache can never go stale in a
 *  live process. Phase 19: the probe ALSO requires the mirror shadow
 *  columns (normTel on ErpCustomer) — a dev.13 database whose ALTERs
 *  somehow failed must fall back to legacy, which still searches the
 *  mirror exprs inline (identical results, slower). */
export async function fastLayerOk(db: RawDb): Promise<boolean> {
  if (process.env.MEDPAD_SEARCH_LEGACY === '1') return false
  if (layerCache !== null) return layerCache
  try {
    const rows = await db.$queryRawUnsafe<Array<{ c: number; e: number; m: number }>>(
      `SELECT (SELECT COUNT(*) FROM pragma_table_info('Customer') WHERE name='normName') AS c, (SELECT COUNT(*) FROM pragma_table_info('ErpCustomer') WHERE name='normCode') AS e, (SELECT COUNT(*) FROM pragma_table_info('ErpCustomer') WHERE name='normTel') AS m`,
    )
    layerCache = (rows[0]?.c ?? 0) > 0 && (rows[0]?.e ?? 0) > 0 && (rows[0]?.m ?? 0) > 0
  } catch {
    layerCache = false // any probe failure → the legacy engine (same results)
  }
  return layerCache
}

/** test hook: reset the layer cache (fresh probes after a migration) */
export function resetFastLayerCache(): void {
  layerCache = null
}
