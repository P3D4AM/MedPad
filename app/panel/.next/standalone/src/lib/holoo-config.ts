import { db } from '@/lib/db'
import {
  HolooSecretError,
  decryptHolooSecret,
  encryptHolooSecret,
  isEncryptedSecret,
  verifyHolooSecretRoundtrip,
} from './holoo-secret'

/**
 * Holoo integration (phase 1; Task 67 secret hardening) — connection
 * settings.
 *
 * Storage: the EXISTING Config KV table (the project's single server-side
 * settings store — no new infrastructure). All values live server-side
 * only; the password NEVER crosses to the browser/APK (the API returns
 * `hasPassword` instead — see sanitizeHolooConfig).
 *
 * AT-REST SECURITY (Task 67):
 *  * the Holoo password (stored in its WIRE form — Base64 of the plain
 *    password, exactly what the Login endpoint expects) and the cached
 *    login token are stored as AES-256-GCM envelopes (see holoo-secret.ts)
 *    encrypted with a per-install master key file that lives OUTSIDE the
 *    SQLite database (panel/db/holoo.key) and outside the repo;
 *  * legacy installs (Base64-at-rest from ≤ v1.9.15-dev.1) are migrated
 *    lazily and ATOMICALLY on first read: the old value is overwritten
 *    only AFTER the new envelope was written and roundtrip-verified;
 *  * a missing/wrong key or corrupt envelope NEVER wipes the settings —
 *    it surfaces as an explicit Persian `passwordError` (the admin can
 *    re-enter the password, which re-binds it to the current key);
 *  * the token cache is renewable by design: an undecryptable or legacy
 *    plaintext token is simply discarded (one automatic re-login) — it is
 *    never stored unprotected.
 *
 * Other security notes (per the owner's integration instruction):
 *  * the Holoo web service speaks plain HTTP (`http://{IPSystem}:8080/...`)
 *    → the panel warns that the service MUST stay on the internal network;
 *  * no credential material is ever logged, returned by an API, shipped to
 *    the client bundle, or written to the audit log.
 */

const KEYS = {
  enabled: 'holoo.enabled',
  baseUrl: 'holoo.baseUrl',
  dbname: 'holoo.dbname',
  username: 'holoo.username',
  password: 'holoo.password', // enc1: AES-256-GCM envelope of the wire value (server-only)
  intervalMin: 'holoo.syncIntervalMin',
  token: 'holoo.token', // enc1: envelope (renewable cache — re-login on any failure)
  tokenAt: 'holoo.tokenAt',
  // ── Phase 15.5 (Task 79) — the invoice READ window settings. The
  // documented read contract is GET /Invoice/Invoice with `type` +
  // `date.from`/`date.to` filters (a paramless call scans EVERY invoice of
  // every year/type and times out — the owner's live evidence). These
  // tunables bound that request WITHOUT ever touching the request budget
  // (no timeout inflation: the remedy for a slow window is a SMALLER
  // window, exactly the discovery doc's T2 guidance).
  invWindowDays: 'holoo.invoiceWindowDays',
  invLookbackDays: 'holoo.invoiceLookbackDays',
  invType: 'holoo.invoiceType',
  // ── Phase 15.6 (Task 80) — incremental sync settings. The overlap
  // re-covers N days at every window edge (clock skew / boundary
  // conditions / delayed writes — dedup makes it safe); the reconcile
  // interval forces a periodic FULL pass per source so a silently
  // misbehaving change-date filter can never lose data for longer than
  // that interval (0 = periodic reconciliation disabled — pure windows).
  incremental: 'holoo.incremental',
  overlapDays: 'holoo.overlapDays',
  reconcileDays: 'holoo.reconcileDays',
  // ── Phase 17 (mission §6.5–§6.9) — payments request shaping: bounded
  // concurrency + transient retry. Defaults keep the pre-17 behavior
  // (sequential, no retry) — the owner opts in after evaluating their own
  // Holoo service capacity.
  paymentConcurrency: 'holoo.paymentConcurrency',
  paymentRetries: 'holoo.paymentRetries',
} as const

export const HOLOO_INTERVAL_MIN = 1
export const HOLOO_INTERVAL_MAX = 1440
export const HOLOO_INTERVAL_DEFAULT = 3

// invoice window bounds (Phase 15.5): defaults 30-day windows over a
// 365-day lookback → 13 consecutive non-overlapping windows. The kiarad
// PRODUCTION reference uses 90-day windows — but with a 120 s budget; our
// fixed 30 s budget makes the conservative 30-day default the honest
// starting point (a too-wide window times out; the admin narrows it via
// settings — the documented remedy, not a budget increase).
export const HOLOO_INV_WINDOW_MIN = 1
export const HOLOO_INV_WINDOW_MAX = 366
export const HOLOO_INV_WINDOW_DEFAULT = 30
export const HOLOO_INV_LOOKBACK_MIN = 7
export const HOLOO_INV_LOOKBACK_MAX = 3650
export const HOLOO_INV_LOOKBACK_DEFAULT = 365
/** The invoice `type` READ code (kiarad read-contract table: ۱=خرید ·
 *  ۲=فروش · ۳=برگشت از خرید · ۴=برگشت از فروش · ۵=پیش‌فاکتور · ۶=سفارش).
 *  DEFAULT 2 = فروش (sale) — MedPad's customer 360 mirrors what customers
 *  BUY, i.e. the sales invoices in which they are the CustomerErpCode.
 *  ⚠ The official PDF's own example contradicts itself on the read codes
 *  (text «خرید(1)» vs query `type=2`) — the code is therefore CONFIGURABLE
 *  and the live-test battery's T1-b/T1-c/T3 experiments settle it on the
 *  real service. NEVER changed without that confirmation (phase rule). */
export const HOLOO_INV_TYPE_DEFAULT = '2'
export const HOLOO_INV_TYPE_MIN = 1
export const HOLOO_INV_TYPE_MAX = 6
// ── Phase 17 (mission §6) — payment request shaping bounds. Concurrency
// is restricted to the conservative 1/2/4 ladder (mission §6.6: evaluate
// 1, 2 and 4 — only with confirmed service capacity); the default 1 is
// byte-compatible with the pre-17 sequential behavior. Retry budget 0..2:
// timeout/network ONLY, backoff+jitter; default 0 = off (pre-17 behavior).
export const HOLOO_PAY_CONCURRENCY_DEFAULT = 1
export const HOLOO_PAY_CONCURRENCY_ALLOWED: readonly number[] = [1, 2, 4]
export const HOLOO_PAY_RETRIES_DEFAULT = 0
export const HOLOO_PAY_RETRIES_MAX = 2
// ── Phase 15.6 (Task 80) — incremental sync bounds. incrementalEnabled
// default TRUE (the phase's core architecture); the windowed reads stay
// bounded + checkpointed and every failure path falls back safely. The
// overlap default 2 days mirrors the discovery guidance on boundary
// conditions; the full-reconciliation interval defaults to 7 days — the
// honest safety net while the Customer/Product change-date filters remain
// DOCUMENTED-but-not-live-verified (the live-test guide settles them).
export const HOLOO_OVERLAP_MIN = 0
export const HOLOO_OVERLAP_MAX = 30
export const HOLOO_OVERLAP_DEFAULT = 2
export const HOLOO_RECONCILE_MIN = 0
export const HOLOO_RECONCILE_MAX = 90
export const HOLOO_RECONCILE_DEFAULT = 7

/** Full server-side config (includes the recoverable password wire value). */
export interface HolooConfig {
  enabled: boolean
  baseUrl: string // normalized — no trailing slash
  dbname: string
  username: string
  /** Base64 of the plain password — exactly the Login `userpass` value. */
  passwordWire: string
  /** Explicit Persian error when the stored password cannot be recovered
   *  (missing/wrong key, corrupt envelope, or a legacy value that could not
   *  be migrated). The stored value is NEVER wiped because of this. */
  passwordError: string | null
  syncIntervalMin: number
  /** Phase 15.5 — invoice read window size in days (1..366, default 30). */
  invoiceWindowDays: number
  /** Phase 15.5 — total invoice lookback in days (7..3650, default 365). */
  invoiceLookbackDays: number
  /** Phase 15.5 — the invoice `type` READ code sent with every window
   *  (kiarad read table; default '2' = فروش). Configurable because the
   *  PDF example self-contradicts — see HOLOO_INV_TYPE_DEFAULT. */
  invoiceType: string
  /** Phase 15.6 — incremental sync master switch (default ON). When OFF,
   *  every run of every source is a full fetch (the pre-15.6 behavior). */
  incrementalEnabled: boolean
  /** Phase 15.6 — overlap days re-covered at each window edge (0..30,
   *  default 2) — guards clock skew and boundary conditions; dedup by the
   *  stable external key makes the overlap safe. */
  overlapDays: number
  /** Phase 15.6 — periodic FULL reconciliation interval in days (0..90,
   *  default 7; 0 = disabled). A source older than this at its last full
   *  pass re-fetches EVERYTHING — the safety net for change-date filters
   *  that may behave differently on the real service. */
  reconcileDays: number
  /** Phase 17 (mission §6.5–§6.6) — bounded concurrent GetCustPay
   *  requests (1 | 2 | 4; default 1 = the pre-17 sequential behavior).
   * Requests stay ONE per unique Sarfasl — concurrency only overlaps the
   * WAITING, never the request count. */
  paymentConcurrency: number
  /** Phase 17 (mission §6.8–§6.9) — transient retry budget for GetCustPay
   *  (0..2, default 0 = off). Timeout/network ONLY — a `{}`/unknown/
   *  HTTP-status ANSWER is never retried; failed Sarfasls are re-asked on
   *  the NEXT run (no negative cache). */
  paymentRetries: number
  /** informational: the configured URL is plain HTTP (no TLS) */
  isHttp: boolean
}

/** What an API may return — secrets stripped, booleans summarized. */
export interface HolooConfigPublic {
  enabled: boolean
  baseUrl: string
  dbname: string
  username: string
  syncIntervalMin: number
  invoiceWindowDays: number
  invoiceLookbackDays: number
  invoiceType: string
  incrementalEnabled: boolean
  overlapDays: number
  reconcileDays: number
  paymentConcurrency: number
  paymentRetries: number
  hasPassword: boolean
  configured: boolean
  isHttp: boolean
  /** secret-free Persian error surfaced to the admin (never the value) */
  passwordError: string | null
}

async function readKey(key: string): Promise<string> {
  const row = await db.config.findUnique({ where: { key } })
  return row?.value ?? ''
}

async function writeKey(key: string, value: string): Promise<void> {
  await db.config.upsert({ where: { key }, update: { value }, create: { key, value } })
}

/** Normalize + validate a base URL. Throws a Persian error when invalid. */
export function normalizeBaseUrl(input: unknown): string {
  if (typeof input !== 'string') throw new Error('آدرس سرویس هلو نامعتبر است')
  let s = input.trim()
  if (!s) throw new Error('آدرس سرویس هلو لازم است')
  if (s.length > 300) throw new Error('آدرس سرویس هلو بیش از حد طولانی است')
  if (!/^https?:\/\//i.test(s)) {
    throw new Error('آدرس باید با http:// یا https:// شروع شود (مثال: http://192.168.1.10:8080/TncHoloo/api)')
  }
  try {
    // will throw on nonsense like http://...
    new URL(s)
  } catch {
    throw new Error('آدرس سرویس هلو قابل تجزیه نیست — آن را بررسی کنید')
  }
  while (s.endsWith('/')) s = s.slice(0, -1)
  return s
}

function toBase64(plain: string): string {
  return Buffer.from(plain, 'utf8').toString('base64')
}

/**
 * Read + protect the stored password.
 *
 * Returns { wire, error }:
 *  * empty stored value            → { wire: '', error: null }
 *  * enc1: envelope, decrypt ok    → { wire, error: null }
 *  * enc1: envelope, decrypt FAIL  → { wire: '', error: <Persian> }  (value kept)
 *  * legacy Base64 (pre-Task-67)   → ATOMIC MIGRATION on first read:
 *      encrypt → roundtrip-verify → overwrite. Success → { wire, error: null }.
 *      Failure (key cannot be created / write fails) → the legacy value is
 *      kept and STILL USED (it is already the wire form) with an explicit
 *      warning error — never silently dropped, never emptied.
 */
async function readPassword(): Promise<{ wire: string; error: string | null }> {
  const stored = await readKey(KEYS.password)
  if (!stored) return { wire: '', error: null }

  if (isEncryptedSecret(stored)) {
    try {
      return { wire: decryptHolooSecret(stored), error: null }
    } catch (e) {
      const msg = e instanceof HolooSecretError ? e.message : 'بازیابی رمز هلو ناموفق بود'
      return { wire: '', error: msg }
    }
  }

  // legacy Base64-at-rest (≤ v1.9.15-dev.1) → migrate atomically
  try {
    const envelope = encryptHolooSecret(stored) // creates the key file if needed
    if (!verifyHolooSecretRoundtrip(stored, envelope)) {
      return {
        wire: stored,
        error: 'رمز ذخیره‌شدهٔ هلو هنوز به قالب رمزنگاری‌شده منتقل نشده (تأیید رمزنگاری ناموفق بود) — دوباره ذخیره شود',
      }
    }
    await writeKey(KEYS.password, envelope) // single-row upsert — atomic
    return { wire: stored, error: null }
  } catch {
    // key unavailable / db write failed — keep & use the legacy value, loudly
    return {
      wire: stored,
      error: 'کلید رمزنگاری این نصب در دسترس نیست؛ رمز هلو همچنان به‌صورت قدیمی (Base64) ذخیره مانده است — برای فعال‌سازی رمزنگاری، رمز را دوباره در تنظیمات ذخیره کنید',
    }
  }
}

/** Read the full config (safe defaults for missing/corrupt rows). */
export async function getHolooConfig(): Promise<HolooConfig> {
  const [enabled, baseUrl, dbname, username, intervalMin, invWindow, invLookback, invType, incremental, overlapDays, reconcileDays, payConc, payRetries, pw] = await Promise.all([
    readKey(KEYS.enabled),
    readKey(KEYS.baseUrl),
    readKey(KEYS.dbname),
    readKey(KEYS.username),
    readKey(KEYS.intervalMin),
    readKey(KEYS.invWindowDays),
    readKey(KEYS.invLookbackDays),
    readKey(KEYS.invType),
    readKey(KEYS.incremental),
    readKey(KEYS.overlapDays),
    readKey(KEYS.reconcileDays),
    readKey(KEYS.paymentConcurrency),
    readKey(KEYS.paymentRetries),
    readPassword(),
  ])
  const rawInterval = Number(intervalMin)
  const syncIntervalMin =
    Number.isFinite(rawInterval) && rawInterval >= HOLOO_INTERVAL_MIN && rawInterval <= HOLOO_INTERVAL_MAX
      ? Math.trunc(rawInterval)
      : HOLOO_INTERVAL_DEFAULT
  // Phase 15.5 — same safe-default discipline for the invoice window
  // settings: a missing/garbage row falls back to the documented default,
  // never to an unbounded (paramless) invoice scan.
  const rawWindow = Number(invWindow)
  const invoiceWindowDays =
    Number.isFinite(rawWindow) && rawWindow >= HOLOO_INV_WINDOW_MIN && rawWindow <= HOLOO_INV_WINDOW_MAX
      ? Math.trunc(rawWindow)
      : HOLOO_INV_WINDOW_DEFAULT
  const rawLookback = Number(invLookback)
  const invoiceLookbackDays =
    Number.isFinite(rawLookback) && rawLookback >= HOLOO_INV_LOOKBACK_MIN && rawLookback <= HOLOO_INV_LOOKBACK_MAX
      ? Math.trunc(rawLookback)
      : HOLOO_INV_LOOKBACK_DEFAULT
  const rawType = invType.trim()
  const typeNum = Number(rawType)
  const invoiceType =
    rawType !== '' && Number.isFinite(typeNum) && Math.trunc(typeNum) === typeNum &&
      typeNum >= HOLOO_INV_TYPE_MIN && typeNum <= HOLOO_INV_TYPE_MAX
      ? rawType
      : HOLOO_INV_TYPE_DEFAULT
  // Phase 15.6 — same safe-default discipline for the incremental knobs
  const incrementalEnabled = incremental !== '0'
  const rawOverlap = Number(overlapDays)
  const safeOverlapDays =
    Number.isFinite(rawOverlap) && Math.trunc(rawOverlap) === rawOverlap &&
      rawOverlap >= HOLOO_OVERLAP_MIN && rawOverlap <= HOLOO_OVERLAP_MAX
      ? Math.trunc(rawOverlap)
      : HOLOO_OVERLAP_DEFAULT
  const rawReconcile = Number(reconcileDays)
  const safeReconcileDays =
    Number.isFinite(rawReconcile) && Math.trunc(rawReconcile) === rawReconcile &&
      rawReconcile >= HOLOO_RECONCILE_MIN && rawReconcile <= HOLOO_RECONCILE_MAX
      ? Math.trunc(rawReconcile)
      : HOLOO_RECONCILE_DEFAULT
  // Phase 17 — same safe-default discipline for the payment shaping knobs
  const rawPayConc = Number(payConc)
  const paymentConcurrency = HOLOO_PAY_CONCURRENCY_ALLOWED.includes(rawPayConc)
    ? rawPayConc
    : HOLOO_PAY_CONCURRENCY_DEFAULT
  const rawPayRetries = Number(payRetries)
  const paymentRetries =
    Number.isFinite(rawPayRetries) && Math.trunc(rawPayRetries) === rawPayRetries &&
      rawPayRetries >= 0 && rawPayRetries <= HOLOO_PAY_RETRIES_MAX
      ? Math.trunc(rawPayRetries)
      : HOLOO_PAY_RETRIES_DEFAULT
  const normalizedBase = baseUrl.trim().replace(/\/+$/, '')
  return {
    enabled: enabled === '1',
    baseUrl: normalizedBase,
    dbname: dbname.trim(),
    username: username.trim(),
    passwordWire: pw.wire,
    passwordError: pw.error,
    syncIntervalMin,
    invoiceWindowDays,
    invoiceLookbackDays,
    invoiceType,
    incrementalEnabled,
    overlapDays: safeOverlapDays,
    reconcileDays: safeReconcileDays,
    paymentConcurrency,
    paymentRetries,
    isHttp: /^http:\/\//i.test(normalizedBase),
  }
}

/** true when every credential field is present (a login attempt is possible). */
export function isConfigured(c: HolooConfig): boolean {
  return !!(c.baseUrl && c.dbname && c.username && c.passwordWire)
}

/** Strip secrets for API responses. */
export function sanitizeHolooConfig(c: HolooConfig): HolooConfigPublic {
  return {
    enabled: c.enabled,
    baseUrl: c.baseUrl,
    dbname: c.dbname,
    username: c.username,
    syncIntervalMin: c.syncIntervalMin,
    invoiceWindowDays: c.invoiceWindowDays,
    invoiceLookbackDays: c.invoiceLookbackDays,
    invoiceType: c.invoiceType,
    incrementalEnabled: c.incrementalEnabled,
    overlapDays: c.overlapDays,
    reconcileDays: c.reconcileDays,
    paymentConcurrency: c.paymentConcurrency,
    paymentRetries: c.paymentRetries,
    hasPassword: !!(c.passwordWire || c.passwordError),
    configured: isConfigured(c),
    isHttp: c.isHttp,
    passwordError: c.passwordError,
  }
}

export interface HolooConfigPatch {
  enabled?: unknown
  baseUrl?: unknown
  dbname?: unknown
  username?: unknown
  /** PLAIN password from the admin (write-only). Empty/undefined = keep current. */
  password?: unknown
  syncIntervalMin?: unknown
  /** Phase 15.5 — invoice read window (days). Undefined = keep current. */
  invoiceWindowDays?: unknown
  /** Phase 15.5 — invoice lookback (days). Undefined = keep current. */
  invoiceLookbackDays?: unknown
  /** Phase 15.5 — the invoice `type` read code. Undefined = keep current. */
  invoiceType?: unknown
  /** Phase 15.6 — incremental sync master switch. Undefined = keep current. */
  incrementalEnabled?: unknown
  /** Phase 15.6 — overlap days at each window edge. Undefined = keep current. */
  overlapDays?: unknown
  /** Phase 15.6 — periodic full-reconciliation interval (days). Undefined = keep current. */
  reconcileDays?: unknown
  /** Phase 17 — bounded concurrent GetCustPay requests (1|2|4). Undefined = keep current. */
  paymentConcurrency?: unknown
  /** Phase 17 — transient retry budget for GetCustPay (0..2). Undefined = keep current. */
  paymentRetries?: unknown
}

/** Validate + persist a settings patch. Throws Persian errors; returns the
 *  NEW full config. Changing any credential field drops the cached token. */
export async function saveHolooConfig(patch: HolooConfigPatch): Promise<HolooConfig> {
  const current = await getHolooConfig()
  let next: HolooConfig = { ...current }
  let credentialsChanged = false
  let passwordProvided = false

  if (patch.enabled !== undefined) {
    const v = patch.enabled === true || patch.enabled === 1 || patch.enabled === '1' || patch.enabled === 'true'
    next.enabled = v
  }
  if (patch.baseUrl !== undefined) {
    const url = normalizeBaseUrl(patch.baseUrl)
    if (url !== current.baseUrl) credentialsChanged = true
    next.baseUrl = url
    next.isHttp = /^http:\/\//i.test(url)
  }
  if (patch.dbname !== undefined) {
    if (typeof patch.dbname !== 'string' || !patch.dbname.trim()) throw new Error('نام پایگاه دادهٔ هلو لازم است')
    const v = patch.dbname.trim().slice(0, 200)
    if (v !== current.dbname) credentialsChanged = true
    next.dbname = v
  }
  if (patch.username !== undefined) {
    if (typeof patch.username !== 'string' || !patch.username.trim()) throw new Error('نام کاربری هلو لازم است')
    const v = patch.username.trim().slice(0, 100)
    if (v !== current.username) credentialsChanged = true
    next.username = v
  }
  if (patch.password !== undefined && patch.password !== null && patch.password !== '') {
    if (typeof patch.password !== 'string') throw new Error('رمز هلو نامعتبر است')
    if (patch.password.length > 200) throw new Error('رمز هلو بیش از حد طولانی است')
    // AES-256-GCM envelope of the WIRE value; creates the per-install key
    // file on first use. A failure here (e.g. the data folder is read-only)
    // aborts the PUT with an explicit Persian error and leaves the current
    // settings untouched.
    next.passwordWire = toBase64(patch.password)
    next.passwordError = null
    credentialsChanged = true
    passwordProvided = true
  }
  if (patch.syncIntervalMin !== undefined) {
    const n = typeof patch.syncIntervalMin === 'string' ? Number(patch.syncIntervalMin.trim()) : Number(patch.syncIntervalMin)
    if (!Number.isFinite(n) || Math.trunc(n) !== n || n < HOLOO_INTERVAL_MIN || n > HOLOO_INTERVAL_MAX) {
      throw new Error(`بازهٔ سینک باید عددی صحیح بین ${HOLOO_INTERVAL_MIN} و ${HOLOO_INTERVAL_MAX} دقیقه باشد`)
    }
    next.syncIntervalMin = n
  }
  if (patch.invoiceWindowDays !== undefined) {
    const n = typeof patch.invoiceWindowDays === 'string' ? Number(String(patch.invoiceWindowDays).trim()) : Number(patch.invoiceWindowDays)
    if (!Number.isFinite(n) || Math.trunc(n) !== n || n < HOLOO_INV_WINDOW_MIN || n > HOLOO_INV_WINDOW_MAX) {
      throw new Error(`پنجرهٔ دریافت فاکتور باید عددی صحیح بین ${HOLOO_INV_WINDOW_MIN} و ${HOLOO_INV_WINDOW_MAX} روز باشد`)
    }
    next.invoiceWindowDays = n
  }
  if (patch.invoiceLookbackDays !== undefined) {
    const n = typeof patch.invoiceLookbackDays === 'string' ? Number(String(patch.invoiceLookbackDays).trim()) : Number(patch.invoiceLookbackDays)
    if (!Number.isFinite(n) || Math.trunc(n) !== n || n < HOLOO_INV_LOOKBACK_MIN || n > HOLOO_INV_LOOKBACK_MAX) {
      throw new Error(`بازهٔ بازگشت فاکتور باید عددی صحیح بین ${HOLOO_INV_LOOKBACK_MIN} و ${HOLOO_INV_LOOKBACK_MAX} روز باشد`)
    }
    next.invoiceLookbackDays = n
  }
  if (patch.invoiceType !== undefined) {
    const s = typeof patch.invoiceType === 'number' ? String(patch.invoiceType) : String(patch.invoiceType ?? '').trim()
    const n = Number(s)
    if (s === '' || !Number.isFinite(n) || Math.trunc(n) !== n || n < HOLOO_INV_TYPE_MIN || n > HOLOO_INV_TYPE_MAX) {
      throw new Error(`کد نوع فاکتور باید عددی صحیح بین ${HOLOO_INV_TYPE_MIN} و ${HOLOO_INV_TYPE_MAX} باشد (کدهای خواندن: ۲=فروش)`)
    }
    next.invoiceType = s
  }
  if (patch.incrementalEnabled !== undefined) {
    next.incrementalEnabled = patch.incrementalEnabled === true || patch.incrementalEnabled === 1 || patch.incrementalEnabled === '1' || patch.incrementalEnabled === 'true'
  }
  if (patch.overlapDays !== undefined) {
    const n = typeof patch.overlapDays === 'string' ? Number(String(patch.overlapDays).trim()) : Number(patch.overlapDays)
    if (!Number.isFinite(n) || Math.trunc(n) !== n || n < HOLOO_OVERLAP_MIN || n > HOLOO_OVERLAP_MAX) {
      throw new Error(`روزهای همپوشانی باید عددی صحیح بین ${HOLOO_OVERLAP_MIN} و ${HOLOO_OVERLAP_MAX} باشد`)
    }
    next.overlapDays = n
  }
  if (patch.reconcileDays !== undefined) {
    const n = typeof patch.reconcileDays === 'string' ? Number(String(patch.reconcileDays).trim()) : Number(patch.reconcileDays)
    if (!Number.isFinite(n) || Math.trunc(n) !== n || n < HOLOO_RECONCILE_MIN || n > HOLOO_RECONCILE_MAX) {
      throw new Error(`بازهٔ آشتی‌سازی کامل باید عددی صحیح بین ${HOLOO_RECONCILE_MIN} و ${HOLOO_RECONCILE_MAX} روز باشد (۰ = غیرفعال)`)
    }
    next.reconcileDays = n
  }
  if (patch.paymentConcurrency !== undefined) {
    const n = typeof patch.paymentConcurrency === 'string' ? Number(String(patch.paymentConcurrency).trim()) : Number(patch.paymentConcurrency)
    if (!HOLOO_PAY_CONCURRENCY_ALLOWED.includes(n)) {
      throw new Error(`هم‌زمانی درخواست پرداخت فقط یکی از مقادیر ${HOLOO_PAY_CONCURRENCY_ALLOWED.join('، ')} می‌تواند باشد — مقدار پیش‌فرض ۱ (ترتیبی) است و مقادیر بالاتر را فقط پس از اطمینان از ظرفیت سرویس هلو فعال کنید`)
    }
    next.paymentConcurrency = n
  }
  if (patch.paymentRetries !== undefined) {
    const n = typeof patch.paymentRetries === 'string' ? Number(String(patch.paymentRetries).trim()) : Number(patch.paymentRetries)
    if (!Number.isFinite(n) || Math.trunc(n) !== n || n < 0 || n > HOLOO_PAY_RETRIES_MAX) {
      throw new Error(`بازهٔ تلاش مجدد پرداخت باید عددی صحیح بین 0 و ${HOLOO_PAY_RETRIES_MAX} باشد (فقط خطاهای گذرا: مهلت پاسخ/شبکه؛ پاسخ {} یا نامشخص هرگز تلاش مجدد نمی‌شود)`)
    }
    next.paymentRetries = n
  }

  // The stored password is written ONLY when a new password was provided:
  //  * new password      → fresh AES-256-GCM envelope (creates the key file)
  //  * no password field → the STORED value passes through UNTOUCHED — a
  //    missing/wrong key or an unmigrated legacy value must never be wiped
  //    or rewritten by saving unrelated fields (owner's Task 67 rule).
  //  (A legacy Base64 value was already migrated atomically inside
  //   getHolooConfig → readPassword; if that migration failed, the legacy
  //   value survives here and the explicit passwordError stays visible.)
  const storedPasswordNow = await readKey(KEYS.password)
  const storedPassword: string = passwordProvided && next.passwordWire
    ? encryptHolooSecret(next.passwordWire)
    : storedPasswordNow

  await writeKey(KEYS.enabled, next.enabled ? '1' : '0')
  await writeKey(KEYS.baseUrl, next.baseUrl)
  await writeKey(KEYS.dbname, next.dbname)
  await writeKey(KEYS.username, next.username)
  await writeKey(KEYS.password, storedPassword)
  await writeKey(KEYS.intervalMin, String(next.syncIntervalMin))
  await writeKey(KEYS.invWindowDays, String(next.invoiceWindowDays))
  await writeKey(KEYS.invLookbackDays, String(next.invoiceLookbackDays))
  await writeKey(KEYS.invType, next.invoiceType)
  await writeKey(KEYS.incremental, next.incrementalEnabled ? '1' : '0')
  await writeKey(KEYS.overlapDays, String(next.overlapDays))
  await writeKey(KEYS.reconcileDays, String(next.reconcileDays))
  await writeKey(KEYS.paymentConcurrency, String(next.paymentConcurrency))
  await writeKey(KEYS.paymentRetries, String(next.paymentRetries))
  if (credentialsChanged) await clearHolooToken()
  return next
}

// ── token cache (Config KV; never logged, never returned by any API) ──
// Renewable by design: any failure (missing key, wrong key, legacy plaintext)
// simply drops the cache — the next request performs ONE fresh login.

export async function getHolooToken(): Promise<{ token: string; at: number } | null> {
  const [token, at] = await Promise.all([readKey(KEYS.token), readKey(KEYS.tokenAt)])
  if (!token) return null
  if (!isEncryptedSecret(token)) {
    // legacy plaintext token (≤ v1.9.15-dev.1) — discard, never keep at rest
    await writeKey(KEYS.token, '')
    return null
  }
  try {
    const plain = decryptHolooSecret(token)
    const ts = Number(at)
    return { token: plain, at: Number.isFinite(ts) ? ts : 0 }
  } catch {
    return null // key missing/mismatch → cache miss → automatic re-login
  }
}

export async function setHolooToken(token: string): Promise<void> {
  // best-effort cache: if the key is unavailable we simply do NOT cache —
  // the token is never stored in plain text.
  try {
    await writeKey(KEYS.token, encryptHolooSecret(token))
    await writeKey(KEYS.tokenAt, String(Date.now()))
  } catch {
    /* skip caching — re-login on the next request */
  }
}

export async function clearHolooToken(): Promise<void> {
  await writeKey(KEYS.token, '')
  await writeKey(KEYS.tokenAt, '')
}
