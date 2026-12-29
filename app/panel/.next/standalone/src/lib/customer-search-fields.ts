/**
 * The searchable-field registry + shared constants — CLIENT-SAFE (no db
 * import): both the server search service (src/lib/customer-search.ts)
 * and the two panel consumers (customers tab + new-visit picker) import
 * THIS module, so the field list, labels, page sizes and sort keys have
 * exactly ONE definition (Phase 15.7).
 *
 * Every field maps to REAL columns of the data model (Customer + the
 * linked Holoo mirror ErpCustomer via LEFT JOIN) — nothing synthetic:
 * fields that do not exist in the model are not listed.
 *
 * Phase 19 (v1.9.16-dev.14): the contact fields now ALSO search the
 * Holoo mirror columns — the ErpCustomer row a real Holoo sync
 * maintains carries the authoritative tel/mobile/address/mantagheh/
 * city/ostan/zipCode while the MedPad Customer row may hold only what the
 * rep typed (or nothing). Root cause proven on the dev.13 bundle: a
 * customer whose phone/address exists ONLY in the mirror was invisible
 * to search (10/10 mirror-only probes total=0). The exprs below close
 * that gap; the stored-norm layer (customer-search-store.ts) grew the
 * matching shadow columns so the fast engine covers them too.
 */
export interface CustomerSearchFieldDef {
  /** stable key used on the wire (fields=a,b) */
  key: string
  /** Persian label for the UI */
  label: string
  /** SQL column expressions searched for this field (server-side use;
   *  matched with contains-LIKE — a row matching ANY selected field
   *  matches). 'c.' = Customer, 'e.' = ErpCustomer (LEFT JOIN). */
  exprs: string[]
  /** phone-style matching for this field (digits-only on both sides) */
  phone?: boolean
}

export const CUSTOMER_SEARCH_FIELDS: CustomerSearchFieldDef[] = [
  { key: 'name', label: 'نام', exprs: ['c."name"'] },
  { key: 'lastName', label: 'نام خانوادگی', exprs: ['c."lastName"'] },
  { key: 'title', label: 'عنوان / نام شرکت', exprs: ['c."title"', 'c."specialty"'] },
  { key: 'managerName', label: 'مدیر / مسئول', exprs: ['c."managerName"'] },
  { key: 'phone', label: 'موبایل / تلفن اصلی', exprs: ['c."phone"', 'e."tel"', 'e."mobile"'], phone: true },
  { key: 'phone2', label: 'تلفن ثابت', exprs: ['c."phone2"'], phone: true },
  { key: 'address', label: 'آدرس', exprs: ['c."address"', 'c."district"', 'e."address"', 'e."mantagheh"'] },
  { key: 'city', label: 'شهر', exprs: ['c."city"', 'e."city"'] },
  { key: 'province', label: 'استان', exprs: ['c."province"', 'e."ostan"'] },
  { key: 'postalCode', label: 'کد پستی', exprs: ['c."postalCode"', 'e."zipCode"'], phone: true },
  { key: 'code', label: 'کد مشتری (هلو)', exprs: ['c."erpCode"', 'e."code"'], phone: true },
  { key: 'sarfasl', label: 'کد سرفصل هلو', exprs: ['e."bedSarfasl"', 'e."besSarfasl"'], phone: true },
  { key: 'nationalId', label: 'کد ملی', exprs: ['e."nationalId"'], phone: true },
  { key: 'economicId', label: 'شناسه اقتصادی', exprs: ['e."economicId"'], phone: true },
]

export const CUSTOMER_SEARCH_FIELD_KEYS: string[] = CUSTOMER_SEARCH_FIELDS.map((f) => f.key)

/** Phase 19 — the documented UI default: name + lastName. The tab, the
 * results page and the visit picker all start from THIS list (the user
 * opts into the wider fields explicitly — mission: «فیلدهای جستجو…
 * پیش‌فرض نام و نام خانوادگی»). The SERVER keeps its own documented
 * default (fields param absent → ALL fields) so API callers relying on
 * the old behavior are untouched. */
export const DEFAULT_SEARCH_FIELDS: string[] = ['name', 'lastName']

export const CUSTOMER_SEARCH_FIELD_LABELS: Record<string, string> = Object.fromEntries(
  CUSTOMER_SEARCH_FIELDS.map((f) => [f.key, f.label]),
)

/** Parse + sanitize the `fields` parameter: unknown keys dropped; empty
 *  result → ALL fields (the documented default). Duplicates removed. */
export function parseSearchFields(raw: string | null | undefined): string[] {
  if (!raw) return [...CUSTOMER_SEARCH_FIELD_KEYS]
  const wanted = [...new Set(
    raw.split(',').map((k) => k.trim()).filter((k) => CUSTOMER_SEARCH_FIELD_KEYS.includes(k)),
  )]
  return wanted.length ? wanted : [...CUSTOMER_SEARCH_FIELD_KEYS]
}

export const CUSTOMER_SEARCH_SORTS: Record<string, { col: string; label: string }> = {
  name: { col: 'c."name" COLLATE NOCASE', label: 'نام' },
  lastName: { col: 'c."lastName" COLLATE NOCASE', label: 'نام خانوادگی' },
  createdAt: { col: 'c."createdAt"', label: 'تاریخ ثبت' },
  updatedAt: { col: 'c."updatedAt"', label: 'آخرین به‌روزرسانی' },
}

export const CUSTOMER_SEARCH_PAGE_SIZES = [25, 50, 100, 200] as const
