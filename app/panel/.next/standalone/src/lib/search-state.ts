/**
 * The shared CLIENT-SIDE search-state store (Phase 18, mission §2/§4).
 *
 * The customers tab and the standalone results page (/search) must agree
 * on ONE state: the query, the selected fields, the active filters, the
 * sort/pageSize — so pressing Enter carries the tab's exact search into
 * the results page, and returning to the tab restores it (query, filters
 * AND the previous position) without a second keystroke.
 *
 * sessionStorage (per-tab, cleared with the browser session) — never
 * localStorage: this is transient UI state, not user data, and it must
 * not outlive the session. All reads/writes are guarded (SSR/private-mode
 * safe). A tiny schema version invalidates stale shapes silently.
 */
import { CUSTOMER_SEARCH_FIELD_KEYS, DEFAULT_SEARCH_FIELDS } from './customer-search-fields'

export const SEARCH_STATE_KEY = 'medpad.custSearchState.v1'

export interface CustSearchState {
  /** the raw query text (unnormalized — the server normalizes) */
  query: string
  /** selected field keys (validated against the registry on read) */
  fields: string[]
  /** the tab's filter bar */
  fType: string
  fActive: string
  fEmp: string
  fCity: string
  /** server-side sort + page size */
  sort: string
  order: 'asc' | 'desc'
  pageSize: number
  /** the last viewed page (restored on return) */
  page: number
  /** ms timestamp of the last write (debug/evidence) */
  ts: number
}

export const DEFAULT_SEARCH_STATE: CustSearchState = {
  query: '',
  fields: [...DEFAULT_SEARCH_FIELDS],
  fType: 'all',
  fActive: 'all',
  fEmp: 'all',
  fCity: 'all',
  sort: 'createdAt',
  order: 'desc',
  pageSize: 50,
  page: 1,
  ts: 0,
}

/** read + sanitize; any structural doubt → the documented defaults */
export function loadSearchState(): CustSearchState {
  if (typeof window === 'undefined') return { ...DEFAULT_SEARCH_STATE }
  try {
    const raw = window.sessionStorage.getItem(SEARCH_STATE_KEY)
    if (!raw) return { ...DEFAULT_SEARCH_STATE }
    const s = JSON.parse(raw) as Partial<CustSearchState>
    const fields = Array.isArray(s.fields)
      ? s.fields.filter((k) => CUSTOMER_SEARCH_FIELD_KEYS.includes(k))
      : []
    return {
      query: typeof s.query === 'string' ? s.query : '',
      fields: fields.length ? [...new Set(fields)] : [...DEFAULT_SEARCH_FIELDS],
      fType: typeof s.fType === 'string' ? s.fType : 'all',
      fActive: typeof s.fActive === 'string' ? s.fActive : 'all',
      fEmp: typeof s.fEmp === 'string' ? s.fEmp : 'all',
      fCity: typeof s.fCity === 'string' ? s.fCity : 'all',
      sort: typeof s.sort === 'string' ? s.sort : 'createdAt',
      order: s.order === 'asc' ? 'asc' : 'desc',
      pageSize: typeof s.pageSize === 'number' && [25, 50, 100, 200].includes(s.pageSize) ? s.pageSize : 50,
      page: typeof s.page === 'number' && s.page >= 1 ? Math.floor(s.page) : 1,
      ts: typeof s.ts === 'number' ? s.ts : 0,
    }
  } catch {
    return { ...DEFAULT_SEARCH_STATE }
  }
}

/** write (best-effort — a full/private sessionStorage simply drops it) */
export function saveSearchState(s: CustSearchState): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(SEARCH_STATE_KEY, JSON.stringify({ ...s, ts: Date.now() }))
  } catch {
    /* transient UI state only — never worth an error */
  }
}
