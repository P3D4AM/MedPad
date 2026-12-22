import { createHash } from 'crypto'
import {
  type HolooConfig,
  isConfigured,
  getHolooToken,
  setHolooToken,
  clearHolooToken,
} from './holoo-config'
/**
 * Holoo integration (phase 1) — the HTTP client for the Holoo web service.
 *
 * Wire format (per the owner's integration instruction, cross-checked with
 * the public TncHoloo docs; every uncertain point is marked ASSUMPTION and
 * is verified by the read-only /api/admin/holoo/test probe):
 *   base:      http://{IPSystem}:8080/TncHoloo/api        (config value)
 *   login:     POST {base}/Login  body {"userinfo":{"username","userpass","dbname"}}
 *              — userpass is the BASE64 of the plain password (Base64 is
 *                transport encoding; the stored value is AES-256-GCM
 *                encrypted at rest — see holoo-secret.ts).
 *   response:  {"Login":{"State":"True","Token":"Bearer …","ErrorCode":0,"Error":""}}
 *              — parsed tolerantly (token may or may not carry the Bearer
 *              prefix; State may be string/bool).
 *   requests:  GET {base}/{path}  with header  Authorization: <token>
 *   401/audit: exactly ONE automatic re-login + retry per request.
 *
 * PHASE 15.3 — the golden PowerShell parity rules (owner's PROVEN
 * connection script, reproduced verbatim here):
 *   1. Login is sent with EXACTLY the headers the proven script sends:
 *        Content-Type: application/json; charset=utf-8
 *        Accept: application/json
 *      (pre-15.3 sent a bare "application/json" with no Accept).
 *   2. Authorization carries the `Login.Token` string EXACTLY as the
 *      service returned it — VERBATIM passthrough. The proven script sends
 *      `Authorization = $Token` with NO added "Bearer " prefix (and the
 *      phase instruction states it explicitly: the token must travel
 *      WITHOUT the assumed prefix). The pre-15.3 client added "Bearer " to
 *      a bare token — a deviation from the proven request; removed.
 *   3. Login timeout 30 s / Kardex budget 60 s — the script's own budgets
 *      (see holoo-kardex-service.ts).
 *
 * ZERO new dependencies — Node 24's global fetch + AbortController.
 * Credentials and tokens are NEVER included in errors or logs.
 */

export type HolooErrorKind =
  | 'not-configured'
  | 'network'
  | 'timeout'
  | 'auth'
  | 'http'
  | 'invalid-response'
  | 'unknown'

export class HolooError extends Error {
  kind: HolooErrorKind
  status?: number
  constructor(kind: HolooErrorKind, message: string, status?: number) {
    super(message)
    this.name = 'HolooError'
    this.kind = kind
    this.status = status
  }
}

/** Safe message for logs/audit — guaranteed free of credential material.
 *  Plain strings pass through (they are OUR OWN internal safe messages,
 *  e.g. the invoice-without-linked-customer notice) instead of collapsing
 *  into an uninformative [unknown]. */
export function holooSafeError(e: unknown): string {
  if (e instanceof HolooError) return `[${e.kind}] ${e.message}`
  if (typeof e === 'string') return e.slice(0, 200)
  if (e instanceof Error) return `[unknown] ${e.message.slice(0, 200)}`
  return '[unknown] خطای ناشناخته'
}

const DEFAULT_TIMEOUT_MS = 30_000
/** Sync-request budget (default 30 s — unchanged). MEDPAD_HOLOO_SYNC_TIMEOUT_MS
 *  exists ONLY so audit tests can exercise the sync's timeout paths in
 *  seconds instead of 30 s wall-clock; production NEVER sets it (the same
 *  pattern as MEDPAD_HOLOO_PROBE_TIMEOUT_MS — no production behavior change,
 *  no blind budget inflation of any real request). */
export function syncTimeoutMs(): number {
  const n = Number(process.env.MEDPAD_HOLOO_SYNC_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS
}
/** Read-only probe timeout (connection-test exploration). Separately
 *  configurable via MEDPAD_HOLOO_PROBE_TIMEOUT_MS — the sync timeout is
 *  NEVER touched by this knob (Task 12.5: no global timeout inflation). */
export function probeTimeoutMs(): number {
  const n = Number(process.env.MEDPAD_HOLOO_PROBE_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : 10_000
}
/** Separate DIAGNOSTIC timeout for the Invoice/Invoice probe (Task 12.5):
 *  the live service timed out on it at the short probe budget; a longer,
 *  independently-tunable window gives the owner evidence of whether the
 *  endpoint answers within the SYNC budget (30 s) at all — without
 *  touching any other probe or the sync itself. */
export function invoiceProbeTimeoutMs(): number {
  const n = Number(process.env.MEDPAD_HOLOO_INVOICE_PROBE_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : 30_000
}

/** Authorization header value — Phase 15.3 golden rule: the `Login.Token`
 * string EXACTLY as the service returned it. The owner's PROVEN PowerShell
 * connection sends `Authorization: <Token>` VERBATIM — no "Bearer " prefix
 * is ever added, and nothing is ever stripped. (The pre-15.3 normalization
 * added "Bearer " to a bare token — a deviation from the proven request.) */
function authHeaderValue(token: string): string {
  return token
}

function pick(obj: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k]
  }
  // ── Phase 15.4 — case-insensitive fallback for the record FIELD NAMES.
  // The LIVE service demonstrably mixes casings across endpoints (the
  // wrappers themselves arrive as "Customer" vs "product" vs "report"), and
  // the per-record field names of the owner's deployment were never captured
  // field-by-field. Only the NAME's casing is tolerated — never values, and
  // never fabricated data: a field that is absent under every casing stays
  // absent (the sync's skip-evidence then reports the REAL field names).
  const lower = new Map<string, unknown>()
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === '') continue
    const lk = k.toLowerCase()
    if (!lower.has(lk)) lower.set(lk, v)
  }
  for (const k of keys) {
    const v = lower.get(k.toLowerCase())
    if (v !== undefined) return v
  }
  return undefined
}

/** Login response tolerance: the documented shape is {"Login":{...}} but a
 *  flat {"Token":...} is accepted too (ASSUMPTION — verified by /test). */
function extractLogin(body: unknown): { ok: boolean; token?: string; error?: string } {
  if (typeof body === 'string') {
    const s = body.trim()
    // a raw token string body — accept it (ASSUMPTION)
    if (s && !s.startsWith('{') && !s.startsWith('<')) return { ok: true, token: s }
    return { ok: false, error: 'پاسخ لاگین قابل تجزیه نیست' }
  }
  if (!body || typeof body !== 'object') return { ok: false, error: 'پاسخ لاگین قابل تجزیه نیست' }
  const o = body as Record<string, unknown>
  const inner = (o.Login ?? o.login ?? o.result ?? o.Result) as Record<string, unknown> | undefined
  const src = inner && typeof inner === 'object' ? inner : o
  const token = pick(src, ['Token', 'token', 'access_token', 'accessToken', 'Token1'])
  const state = pick(src, ['State', 'state', 'Success', 'success', 'Ok', 'ok'])
  const errCode = pick(src, ['ErrorCode', 'errorCode', 'Code', 'code'])
  const errMsg = pick(src, ['Error', 'error', 'Message', 'message'])
  const stateOk =
    state === undefined ? true : state === true || state === 1 || String(state).toLowerCase() === 'true' || String(state).toLowerCase() === 'ok'
  if (typeof token === 'string' && token.trim() && stateOk) return { ok: true, token: token.trim() }
  if (errMsg) return { ok: false, error: `ورود به هلو ناموفق بود: ${String(errMsg).slice(0, 150)}` }
  if (errCode !== undefined && Number(errCode) !== 0) return { ok: false, error: `ورود به هلو ناموفق بود (کد ${Number(errCode)})` }
  return { ok: false, error: 'پاسخ لاگین هلو فاقد توکن است' }
}

export interface HolooListResult {
  /** the parsed JSON body as-is (for holooJson provenance) */
  raw: unknown
  /** extracted record list (arrays, wrapped lists, single objects, …) */
  items: Record<string, unknown>[]
  /** HTTP status of the response (200 unless an error was thrown) */
  status: number
  /** Task 12.1 extraction diagnostics — wrapper, shape, counts. A valid
   *  empty business list has kind 'array'/'wrapped' with count 0;
   *  kind 'unrecognized' means NOTHING could be extracted (invalid). */
  extraction: HolooExtraction
}

/** Phase 14 (Task 72) — passive pagination evidence. Extracted ONLY from
 *  what the response itself carries (envelope-level metadata keys); no
 *  pagination/filter parameter is ever ADDED to a request. Key NAMES are
 *  recorded as received; numeric/boolean metadata VALUES (counts, page
 *  numbers, limit, hasMore) are safe to record — never record payloads. */
export interface HolooPaginationInfo {
  /** any pagination-ish metadata key was present at envelope level */
  detected: boolean
  /** the metadata key NAMES that were present (as received, ≤8) */
  signals: string[]
  /** numeric value of a total-ish key (TotalCount/Total/…) when present */
  totalCount: number | null
  /** numeric value of a window-ish key (Limit/PageSize/Take/…) when present */
  limit: number | null
  /** STRONG evidence only: hasMore=true, or totalCount > received count,
   *  or page < pageCount — a soft "count == limit" coincidence is NOT
   *  flagged (recorded in the note instead, never as a certainty) */
  suspectedIncomplete: boolean
  /** Persian explanation for the admin (safe — no data values) */
  note: string
}

export interface HolooEndpointProbe {
  path: string
  ok: boolean
  status: number
  /** wall-clock duration of the probe (Task 12.2) */
  elapsedMs: number
  /** the diagnostic timeout budget that applied (ms) */
  timeoutMs: number
  shape: string
  /** extraction outcome on success: array | wrapped | single | unrecognized */
  kind?: HolooExtraction['kind']
  /** the response key that carried the payload (as received), e.g. Customer */
  wrapper?: string | null
  count?: number
  firstRecordKeys?: string[]
  /** Phase 17 (mission §3 — the per-probe evidence list) — the raw body's
   *  JS type, its JSON length in bytes, and the REAL top-level key count +
   *  first ≤8 key NAMES. Field names/counts only — never values. */
  bodyType?: string
  bodyLen?: number
  keyCount?: number
  keys?: string[]
  /** Phase 15.4 — the QUERY parameters the probe actually sent (echoed for
   *  evidence, e.g. Kardex code/count; account codes are non-sensitive —
   *  they already travel in the request URL). Present only when params were
   *  sent; never contains credentials. */
  params?: Record<string, string | number>
  /** classified failure (HolooErrorKind) when ok=false */
  errorKind?: string
  /** Phase 14 — passive pagination evidence (present on successful probes) */
  pagination?: HolooPaginationInfo
  error?: string
}

export class HolooClient {
  private cfg: HolooConfig
  private timeoutMs: number

  constructor(cfg: HolooConfig, opts?: { timeoutMs?: number }) {
    this.cfg = cfg
    // default = the sync budget (30 s; env knob is audit-test-only)
    this.timeoutMs = opts?.timeoutMs ?? syncTimeoutMs()
  }

  private assertConfigured(): void {
    if (!isConfigured(this.cfg)) {
      // when the password exists at rest but could not be recovered (a
      // missing/wrong/corrupt key file), surface THAT explicit reason —
      // never a silent "not configured"
      if (this.cfg.passwordError) throw new HolooError('not-configured', this.cfg.passwordError)
      throw new HolooError('not-configured', 'تنظیمات اتصال هلو کامل نیست (آدرس، پایگاه داده، کاربر یا رمز)')
    }
  }

  private url(path: string, params?: Record<string, string | number | undefined>): string {
    const u = new URL(`${this.cfg.baseUrl}/${path.replace(/^\/+/, '')}`)
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v))
      }
    }
    return u.toString()
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), this.timeoutMs)
    try {
      return await fetch(url, { ...init, signal: ac.signal })
    } catch (e) {
      if (e instanceof Error && (e.name === 'AbortError' || e.message.includes('aborted'))) {
        throw new HolooError('timeout', 'مهلت پاسخ سرویس هلو به پایان رسید')
      }
      throw new HolooError('network', 'ارتباط با سرویس هلو برقرار نشد')
    } finally {
      clearTimeout(t)
    }
  }

  /** POST {base}/Login — returns the `Login.Token` VERBATIM (the whole
   *  client then sends that exact string as the Authorization header value). */
  async login(): Promise<string> {
    this.assertConfigured()
    let res: Response
    try {
      res = await this.fetchWithTimeout(`${this.cfg.baseUrl}/Login`, {
        method: 'POST',
        // Phase 15.3 — EXACTLY the proven PowerShell reference request:
        //   -ContentType "application/json; charset=utf-8" -Headers @{ Accept = "application/json" }
        // (the body string is UTF-8-encoded by fetch, as the script's UTF-8 byte array is)
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          userinfo: {
            username: this.cfg.username,
            // the stored value is decrypted at read time; what travels is
            // exactly the Base64 wire form the spec §3 requires
            userpass: this.cfg.passwordWire,
            dbname: this.cfg.dbname,
          },
        }),
      })
    } catch (e) {
      if (e instanceof HolooError) throw e
      throw new HolooError('network', 'ارتباط با سرویس هلو برقرار نشد')
    }
    if (res.status === 401 || res.status === 403) {
      throw new HolooError('auth', 'هلو اعتبارنامه را نپذیرفت (کاربر/رمز/پایگاه داده)', res.status)
    }
    if (!res.ok) {
      throw new HolooError('http', `خطای HTTP ${res.status} در ورود به هلو`, res.status)
    }
    const text = await res.text()
    let body: unknown = text
    try {
      body = JSON.parse(text)
    } catch {
      /* keep raw text — extractLogin tolerates it */
    }
    const parsed = extractLogin(body)
    if (!parsed.ok || !parsed.token) {
      await clearHolooToken()
      throw new HolooError('auth', parsed.error ?? 'ورود به هلو ناموفق بود')
    }
    const header = authHeaderValue(parsed.token)
    await setHolooToken(header)
    return header
  }

  /** Cached token or a fresh login. `force` skips the cache. */
  private async ensureAuth(force = false): Promise<string> {
    if (!force) {
      const cached = await getHolooToken()
      if (cached?.token) return cached.token
    }
    return this.login()
  }

  /** GET a JSON endpoint with ONE automatic re-login+retry on 401. */
  async get(path: string, params?: Record<string, string | number | undefined>): Promise<HolooListResult> {
    this.assertConfigured()
    const attempt = async (auth: string): Promise<Response> =>
      this.fetchWithTimeout(this.url(path, params), {
        method: 'GET',
        headers: { Authorization: auth, Accept: 'application/json' },
      })
    let res = await attempt(await this.ensureAuth())
    if (res.status === 401 || res.status === 403) {
      // exactly ONE re-login (spec: token freshness without loops)
      const fresh = await this.login()
      res = await attempt(fresh)
    }
    if (!res.ok) {
      throw new HolooError('http', `خطای HTTP ${res.status} از هلو برای ${path}`, res.status)
    }
    const text = await res.text()
    try {
      const raw = JSON.parse(text)
      const { items, extraction } = extractHolooItemsDetailed(raw)
      return { raw, items, status: res.status, extraction }
    } catch {
      throw new HolooError('invalid-response', `پاسخ غیر JSON از هلو برای ${path}`)
    }
  }

  /** Read-only probe for the connection-test endpoint (never throws). */
  async probe(
    path: string,
    params?: Record<string, string | number | undefined>,
    opts?: { timeoutMs?: number },
  ): Promise<HolooEndpointProbe> {
    const timeoutMs = opts?.timeoutMs ?? probeTimeoutMs()
    const shortClient = new HolooClient(this.cfg, { timeoutMs })
    const startedAt = Date.now()
    try {
      const { raw, extraction } = await shortClient.get(path, params)
      const allKeys = raw && typeof raw === 'object' && !Array.isArray(raw)
        ? Object.keys(raw as Record<string, unknown>)
        : []
      return {
        path,
        ok: true,
        status: 200,
        elapsedMs: Date.now() - startedAt,
        timeoutMs,
        shape: extraction.shape,
        kind: extraction.kind,
        wrapper: extraction.wrapper,
        count: extraction.count,
        firstRecordKeys: extraction.firstRecordKeys,
        // Phase 17 (mission §3) — the missing evidence items: body type,
        // body length, and the REAL top-level key count + names (≤8 shown)
        bodyType: Array.isArray(raw) ? 'array' : raw === null ? 'null' : typeof raw,
        bodyLen: (() => { try { return JSON.stringify(raw)?.length ?? 0 } catch { return -1 } })(),
        keyCount: allKeys.length,
        keys: allKeys.slice(0, 8),
        pagination: extraction.pagination,
      }
    } catch (e) {
      const he = e instanceof HolooError ? e : null
      return {
        path,
        ok: false,
        status: he?.status ?? 0,
        elapsedMs: Date.now() - startedAt,
        timeoutMs,
        shape: '-',
        errorKind: he?.kind ?? 'unknown',
        error: holooSafeError(e),
      }
    }
  }
}

// ── Task 12.1: robust response extraction ─────────────────────────────
//
// The LIVE service (owner's field test, Nov 2026) wraps every list in a
// business-named envelope — exact observed shapes:
//     GET Customer        → {"Customer": [ … ]}
//     GET Product         → {"product":  [ … ]}   (lowercase!)
//     GET Report/GetCustPay → {"report":  [ … ]}
// The previous extractor only knew data/list/items/records/result and
// therefore returned the WHOLE envelope as one bogus "record" — the root
// cause of the live "zero imported records" report. These wrappers are
// now first-class, matched case-insensitively, with bounded recursive
// unwrapping and explicit diagnostics.

/** Known Holoo response wrapper keys (lowercased; matched case-insensitively).
 *  'code'/'name' are deliberately NOT wrappers — they are record FIELDS. */
const KNOWN_WRAPPER_KEYS = new Set([
  'customer', 'customers', 'product', 'products', 'invoice', 'invoices',
  'report', 'reports', 'data', 'list', 'items', 'records', 'result', 'results',
])

/** Field-name hints (lowercased) that qualify a standalone object as a
 *  business record rather than an envelope/status object — drawn from the
 *  field-mapper candidates of all four record types. */
const RECORD_FIELD_HINTS = new Set([
  'erpcode', 'code', 'name', 'mandeh', 'credit', 'price', 'date',
  'customererpcode', 'custerpcode', 'few', 'unit', 'buyprice', 'sellprice',
  'sumprice', 'sum', 'total', 'scot', 'discount', 'sanadcode', 'invoiceno',
  'groupname', 'maingroupname', 'isactive', 'isblacklist', 'nationalid',
  'economicid', 'mobile', 'tel', 'city', 'ostan', 'address', 'email',
])

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** A standalone object counts as ONE business record only when it has
 *  several keys AND at least one recognized business field — arbitrary
 *  one-key objects and status/error envelopes must NOT become records
 *  (Task 12.1 rule 3). */
function looksLikeSingleRecord(o: Record<string, unknown>): boolean {
  const keys = Object.keys(o)
  if (keys.length < 2) return false
  return keys.some((k) => RECORD_FIELD_HINTS.has(k.toLowerCase()))
}

export interface HolooExtraction {
  /** array = direct JSON array · wrapped = business/generic wrapper(s)
   *  unwrapped · single = a standalone record object · unrecognized =
   *  no known wrapper and not a qualifying record (INVALID — a valid
   *  empty business list is 'array'/'wrapped' with count 0, never this) */
  kind: 'array' | 'wrapped' | 'single' | 'unrecognized'
  /** the immediate key that carried the extracted payload, as received
   *  (e.g. "Customer" / "product" / "report" / "CUSTOMERS") */
  wrapper: string | null
  /** normalized response shape, e.g. object{Customer:array(3)} */
  shape: string
  /** extracted item count */
  count: number
  /** records PRESENT in the response as received (raw array length —
   *  includes non-object junk elements; null when the structure is
   *  unknown so "received" is honestly «نامشخص», never a fake 0) */
  receivedCount: number | null
  /** first record's FIELD NAMES (≤12) — never values (privacy) */
  firstRecordKeys: string[]
  /** top-level response keys (≤8) — diagnostics for unrecognized bodies */
  responseKeys: string[]
  /** wrapper levels unwrapped (bounded 0..3) */
  depth: number
  /** Phase 14 — passive pagination evidence from the envelope levels */
  pagination: HolooPaginationInfo
}

const MAX_UNWRAP_DEPTH = 3

// ── Phase 14 (Task 72) — passive pagination metadata detection ──────────
// The envelope objects traversed while unwrapping are scanned for these
// key patterns (case-insensitive). This is OBSERVATION ONLY — no request
// ever gains a page/limit/filter parameter from this code, and nothing is
// recorded beyond key names and numeric/boolean count-like values.
const PAG_TOTAL_KEYS = /^(totalcount|total|recordcount|rowcount|itemscount|count)$/i
const PAG_PAGE_KEYS = /^(page|pagenumber|pageindex|currentpage)$/i
const PAG_PAGECOUNT_KEYS = /^(pagecount|totalpages|pages|lastpage)$/i
const PAG_WINDOW_KEYS = /^(limit|pagesize|size|take|perpage|top)$/i
const PAG_OFFSET_KEYS = /^(offset|skip|start|startindex)$/i
const PAG_MORE_KEYS = /^(hasmore|more|hasnext|hasnextpage|morepages)$/i
const PAG_LAST_KEYS = /^(islastpage|islast|lastpage)$/i

/** Scan ONE envelope level for pagination metadata (returns nothing for
 *  record objects — only envelope levels are ever scanned). */
function scanPaginationKeys(o: Record<string, unknown>): {
  signals: string[]
  totalCount: number | null
  limit: number | null
  offset: number | null
  page: number | null
  pageCount: number | null
  hasMore: boolean | null
  isLast: boolean | null
} {
  const out = {
    signals: [] as string[],
    totalCount: null as number | null,
    limit: null as number | null,
    offset: null as number | null,
    page: null as number | null,
    pageCount: null as number | null,
    hasMore: null as boolean | null,
    isLast: null as boolean | null,
  }
  for (const [k, v] of Object.entries(o)) {
    const num = typeof v === 'number' && Number.isFinite(v) ? v : null
    if (PAG_TOTAL_KEYS.test(k) && num !== null) {
      out.signals.push(k)
      out.totalCount = out.totalCount ?? num
    } else if (PAG_PAGE_KEYS.test(k) && num !== null) {
      out.signals.push(k)
      out.page = out.page ?? num
    } else if (PAG_PAGECOUNT_KEYS.test(k) && num !== null) {
      out.signals.push(k)
      out.pageCount = out.pageCount ?? num
    } else if (PAG_WINDOW_KEYS.test(k) && num !== null) {
      out.signals.push(k)
      out.limit = out.limit ?? num
    } else if (PAG_OFFSET_KEYS.test(k) && num !== null) {
      out.signals.push(k)
      out.offset = out.offset ?? num
    } else if (PAG_MORE_KEYS.test(k) && typeof v === 'boolean') {
      out.signals.push(k)
      out.hasMore = out.hasMore ?? v
    } else if (PAG_LAST_KEYS.test(k) && typeof v === 'boolean') {
      out.signals.push(k)
      out.isLast = out.isLast ?? v
    }
  }
  out.signals = out.signals.slice(0, 8)
  return out
}

/** Combine the envelope-level scans into the final pagination verdict.
 *  `received` = the record count actually present in the response (raw
 *  array length when known). STRONG evidence only sets
 *  suspectedIncomplete; a count==limit coincidence is a soft note. */
function paginationVerdict(
  scans: ReturnType<typeof scanPaginationKeys>[],
  received: number | null,
): HolooPaginationInfo {
  const signals = [...new Set(scans.flatMap((s) => s.signals))].slice(0, 8)
  if (signals.length === 0) {
    return {
      detected: false,
      signals: [],
      totalCount: null,
      limit: null,
      suspectedIncomplete: false,
      note: 'پاسخ هیچ نشانه‌ای از صفحه‌بندی یا محدودیت تعداد ندارد — وضعیت: نامشخص (سرویس متادیتای صفحه/تعداد کل نمی‌فرستد)',
    }
  }
  const totalCount = scans.find((s) => s.totalCount !== null)?.totalCount ?? null
  const limit = scans.find((s) => s.limit !== null)?.limit ?? null
  const page = scans.find((s) => s.page !== null)?.page ?? null
  const pageCount = scans.find((s) => s.pageCount !== null)?.pageCount ?? null
  const hasMore = scans.find((s) => s.hasMore !== null)?.hasMore ?? null
  const isLast = scans.find((s) => s.isLast !== null)?.isLast ?? null
  const reasons: string[] = []
  if (hasMore === true) reasons.push('سرویس صراحتاً «رکورد بیشتر» اعلام کرده است')
  if (isLast === false) reasons.push('این صفحه، آخرین صفحه نیست')
  if (totalCount !== null && received !== null && totalCount > received) {
    reasons.push(`تعداد کل اعلامی (${totalCount}) از رکوردهای این پاسخ (${received}) بیشتر است`)
  }
  if (page !== null && pageCount !== null && page < pageCount) {
    reasons.push(`صفحهٔ ${page} از ${pageCount} است`)
  }
  const soft: string[] = []
  if (limit !== null && received !== null && limit > 0 && received === limit) {
    soft.push(`تعداد رکوردهای پاسخ دقیقاً برابر سقف اعلامی (${limit}) است — می‌تواند تصادفی باشد`)
  }
  const note =
    (reasons.length
      ? `احتمال ناقص بودن پاسخ: ${reasons.join('؛ ')} — ممکن است سرویس صفحه‌بندی داشته باشد و بخشی از رکوردها در این پاسخ نباشد.`
      : 'متادیتای صفحه‌بندی موجود است اما نشانهٔ قطعی ناقص‌بودن ندارد.') +
    (soft.length ? ` (${soft.join('؛ ')})` : '')
  return {
    detected: true,
    signals,
    totalCount,
    limit,
    suspectedIncomplete: reasons.length > 0,
    note,
  }
}

/** Bounded recursive unwrapping with explicit known-wrapper rules.
 *  Never flattens arbitrary objects; never mistakes an envelope for a
 *  record (an object that BOTH carries a wrapper-named key and business
 *  fields is a RECORD containing a wrapper-named field, e.g. a "Customer"
 *  name string on an invoice row — it is not unwrapped). */
export function extractHolooItemsDetailed(raw: unknown): {
  items: Record<string, unknown>[]
  extraction: HolooExtraction
} {
  const shapeOf = (v: unknown): string => {
    if (Array.isArray(v)) return `array(${v.length})`
    if (isPlainObject(v)) return `object(${Object.keys(v).length} keys)`
    if (v === null) return 'null'
    return typeof v
  }
  const topKeys = isPlainObject(raw) ? Object.keys(raw).slice(0, 8) : []
  // Phase 14 — every ENVELOPE level traversed is scanned for pagination
  // metadata (record objects are never scanned — only the wrappers that
  // carried the list). `raw` itself counts as the first envelope level.
  const pagScans: ReturnType<typeof scanPaginationKeys>[] = []
  if (isPlainObject(raw)) pagScans.push(scanPaginationKeys(raw))
  let cur: unknown = raw
  let depth = 0
  let wrapper: string | null = null
  let prefix = ''

  const finish = (items: Record<string, unknown>[], kind: HolooExtraction['kind']): { items: Record<string, unknown>[]; extraction: HolooExtraction } => {
    // received = records as present in the response: the RAW array length
    // for arrays (junk elements included — they were received), 1 for a
    // single record, null when nothing extractable was recognized.
    const received: number | null = Array.isArray(cur)
      ? cur.length
      : kind === 'single' || kind === 'wrapped'
        ? items.length || null
        : null
    return {
      items,
      extraction: {
        kind,
        wrapper,
        shape: prefix + shapeOf(cur) + '}'.repeat(depth),
        count: items.length,
        receivedCount: received,
        firstRecordKeys: items[0] ? Object.keys(items[0]).slice(0, 12) : [],
        responseKeys: topKeys,
        depth,
        pagination: paginationVerdict(pagScans, received),
      },
    }
  }
  const unrecognized = () => finish([], 'unrecognized')

  while (depth < MAX_UNWRAP_DEPTH) {
    if (Array.isArray(cur)) {
      const items = cur.filter(isPlainObject)
      return finish(items, depth ? 'wrapped' : 'array')
    }
    if (!isPlainObject(cur)) return unrecognized()
    const keys = Object.keys(cur)
    const wrapperKey = keys.find((k) => KNOWN_WRAPPER_KEYS.has(k.toLowerCase()))
    const hasPlainRecordField = keys.some(
      (k) => RECORD_FIELD_HINTS.has(k.toLowerCase()) && !KNOWN_WRAPPER_KEYS.has(k.toLowerCase()),
    )
    if (wrapperKey !== undefined && !hasPlainRecordField) {
      // pure envelope level — unwrap one (bounded) level
      prefix += `${prefix ? '{' : 'object{'}${wrapperKey}:`
      wrapper = wrapperKey
      cur = cur[wrapperKey]
      depth++
      if (isPlainObject(cur) && depth < MAX_UNWRAP_DEPTH) pagScans.push(scanPaginationKeys(cur))
      continue
    }
    // no wrapper to follow, or this object is itself a record carrying a
    // wrapper-named field — single-record interpretation (when it qualifies)
    return looksLikeSingleRecord(cur) ? finish([cur], depth ? 'wrapped' : 'single') : unrecognized()
  }
  // depth budget exhausted — same evaluation on what we have
  if (Array.isArray(cur)) {
    const items = cur.filter(isPlainObject)
    return finish(items, 'wrapped')
  }
  return isPlainObject(cur) && looksLikeSingleRecord(cur) ? finish([cur], 'wrapped') : unrecognized()
}

/** Backward-compatible items-only view of the extraction. */
export function extractItems(raw: unknown): Record<string, unknown>[] {
  return extractHolooItemsDetailed(raw).items
}

// ── tolerant field mappers (multi-casing; every candidate documented) ──

export function fStr(rec: Record<string, unknown>, keys: string[]): string | null {
  const v = pick(rec, keys)
  if (v === undefined) return null
  const s = String(v).trim()
  return s === '' ? null : s
}

export function fNum(rec: Record<string, unknown>, keys: string[]): number | null {
  const v = pick(rec, keys)
  if (v === undefined || v === null || v === '') return null
  const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

export function fBool(rec: Record<string, unknown>, keys: string[], def: boolean): boolean {
  const v = pick(rec, keys)
  if (v === undefined || v === null || v === '') return def
  if (typeof v === 'boolean') return v
  const s = String(v).toLowerCase()
  if (s === 'true' || s === '1' || s === 'yes') return true
  if (s === 'false' || s === '0' || s === 'no') return false
  return def
}

/** Stable content hash of a Holoo record — the change-detection key.
 *  Canonical JSON (recursively sorted keys) → sha256. */
export function holooContentHash(rec: Record<string, unknown>): string {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical)
    if (v && typeof v === 'object') {
      const o: Record<string, unknown> = {}
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        o[k] = canonical((v as Record<string, unknown>)[k])
      }
      return o
    }
    return v
  }
  return createHash('sha256').update(JSON.stringify(canonical(rec))).digest('hex')
}
