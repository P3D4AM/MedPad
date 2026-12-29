'use client'

/**
 * The STANDALONE customer-search results page (Phase 18, mission §4).
 *
 * Reached by pressing Enter in the customers tab; it starts from the
 * EXACT view the tab had (query + fields + filters + sort + pageSize —
 * the shared persisted state, see lib/search-state.ts) and lets the
 * admin browse the FULL result set with REAL server-side pagination —
 * the browser never receives the whole table, every page is one bounded
 * AJAX request to the SAME shared engine (GET /api/customers/search).
 *
 * Returning to the customers tab (بازگشت) carries the current search
 * state back — the tab restores the query, filters AND the position
 * without a second keystroke. Opening a customer's profile works exactly
 * as in the tab (the same CustomerProfile dialog).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Checkbox } from '@/components/ui/checkbox'
import { ArrowRight, CalendarCheck, Package, Search, X } from 'lucide-react'
import CustomerProfile from './CustomerProfile'
import type { Customer, Employee } from '@/lib/types'
import { faDate } from '@/lib/realtime'
import { IRAN_CITIES } from '@/lib/iran-cities'
import { CUSTOMER_SEARCH_FIELDS, CUSTOMER_SEARCH_FIELD_KEYS, CUSTOMER_SEARCH_PAGE_SIZES, DEFAULT_SEARCH_FIELDS } from '@/lib/customer-search-fields'
import { loadSearchState, saveSearchState } from '@/lib/search-state'

/** Customer row as served by GET /api/customers/search (same shape as the
 *  customers tab — the shared hydration of the search route). */
interface CustomerRow extends Customer {
  lastName?: string | null
  title?: string | null
  specialty?: string | null
  managerName?: string | null
  phone2?: string | null
  district?: string | null
  postalCode?: string | null
  active?: boolean
  lastVisitAt?: string | null
  purchaseTotal?: number
  lastPurchaseAt?: string | null
}

function typeFa(t: string) {
  return t === 'doctor' ? 'پزشک' : t === 'clinic' ? 'کلینیک' : t === 'pharmacy' ? 'داروخانه' : 'سایر'
}

export default function CustomerSearchResultsPage() {
  const router = useRouter()

  // the shared persisted state — the tab's exact view at Enter-time
  const restored = useMemo(() => loadSearchState(), [])
  const [query, setQuery] = useState(restored.query)
  const [fType, setFType] = useState<string>(restored.fType)
  const [fActive, setFActive] = useState<string>(restored.fActive)
  const [fEmp, setFEmp] = useState<string>(restored.fEmp)
  const [fCity, setFCity] = useState<string>(restored.fCity)
  const [searchFields, setSearchFields] = useState<string[]>(restored.fields)
  const [fieldsOpen, setFieldsOpen] = useState(false)
  const [sort, setSort] = useState<string>(restored.sort)
  const [order, setOrder] = useState<'asc' | 'desc'>(restored.order)
  const [pageSize, setPageSize] = useState<number>(restored.pageSize)
  const [page, setPage] = useState(1) // always start the browsing at page 1

  const [rows, setRows] = useState<CustomerRow[]>([])
  const [total, setTotal] = useState(0)
  const [pages, setPages] = useState(1)
  const [loading, setLoading] = useState(true)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [tookMs, setTookMs] = useState<number | null>(null)
  const [employees, setEmployees] = useState<Employee[]>([])
  const [profileId, setProfileId] = useState<string | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastReqKeyRef = useRef<string | null>(null)

  const doSearch = useCallback(
    async (overridePage?: number) => {
      abortRef.current?.abort()
      const ac = new AbortController()
      abortRef.current = ac
      const effPage = overridePage ?? page
      const params = new URLSearchParams()
      if (query.trim()) params.set('q', query.trim())
      if (searchFields.length < CUSTOMER_SEARCH_FIELD_KEYS.length) {
        params.set('fields', searchFields.join(','))
      }
      params.set('page', String(effPage))
      params.set('pageSize', String(pageSize))
      params.set('sort', sort)
      params.set('order', order)
      if (fType !== 'all') params.set('type', fType)
      if (fActive !== 'all') params.set('active', fActive)
      if (fCity !== 'all') params.set('city', fCity)
      if (fEmp !== 'all') params.set('employeeId', fEmp)
      const reqKey = params.toString()
      if (reqKey === lastReqKeyRef.current) return // identical view — already served
      lastReqKeyRef.current = reqKey
      setLoading(true)
      setSearchError(null)
      try {
        const res = await fetch('/api/customers/search?' + reqKey, {
          cache: 'no-store',
          signal: ac.signal,
        })
        if (!res.ok) throw new Error(String(res.status))
        const data = await res.json()
        if (ac !== abortRef.current) return // superseded — drop the stale answer
        if (data.ok) {
          setRows(data.customers ?? [])
          setTotal(data.total ?? 0)
          setPages(data.pages ?? 1)
          setTookMs(data.tookMs ?? null)
          if (overridePage) setPage(overridePage)
        } else {
          setSearchError(data.error ?? 'خطا در جستجو')
        }
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') return
        lastReqKeyRef.current = null
        setSearchError('خطا در ارتباط هنگام جستجوی مشتریان')
      } finally {
        if (ac === abortRef.current) setLoading(false)
      }
    },
    [query, searchFields, page, pageSize, sort, order, fType, fActive, fEmp, fCity],
  )

  // initial fetch + page navigation — instant (no debounce). The mount
  // run fetches page 1; every page click is one bounded request.
  useEffect(() => {
    void doSearch()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page])

  // debounced re-search on ANY search/filter change (NOT page — pagination
  // is instant). Filter changes reset to page 1. Phase 18: 150 ms.
  // First-run guard: the page effect above already fetched the initial
  // page — a second scheduled search on mount would be a duplicate.
  const filterEffectRanRef = useRef(false)
  useEffect(() => {
    if (!filterEffectRanRef.current) {
      filterEffectRanRef.current = true
      return
    }
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => {
      if (page !== 1) {
        setPage(1)
      } else {
        void doSearch(1)
      }
    }, 150)
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, searchFields, fType, fActive, fEmp, fCity, pageSize, sort, order])

  // one-time loads: employees (for the rep filter)
  useEffect(() => {
    ;(async () => {
      try {
        const res = await fetch('/api/employees', { cache: 'no-store' })
        const data = await res.json()
        if (data.ok) setEmployees(data.employees)
      } catch { /* optional filter only */ }
    })()
  }, [])

  // persist the shared state on every change — returning to the tab
  // restores THIS view (mission §4 item 8)
  useEffect(() => {
    saveSearchState({ query, fields: searchFields, fType, fActive, fEmp, fCity, sort, order, pageSize, page, ts: 0 })
  }, [query, searchFields, fType, fActive, fEmp, fCity, sort, order, pageSize, page])

  const cities = useMemo(() => {
    const s = new Set<string>()
    IRAN_CITIES.forEach((c) => s.add(c.city))
    return [...s].sort((a, b) => a.localeCompare(b, 'fa'))
  }, [])

  // ── PROFILE MODE (mission §4 item 7) — the same full-width dossier the
  // customers tab shows: while a profile is open, the results list is
  // replaced by the profile + a بازگشت به نتایج button (the CustomerProfile
  // component itself has no close control — the parent owns it).
  if (profileId) {
    return (
      <div className="min-h-screen bg-background" dir="rtl" data-testid="search-results-page">
        <div className="mx-auto max-w-5xl space-y-3 p-4">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setProfileId(null)}
              data-testid="search-results-profile-back"
              title="بازگشت به نتایج جستجو"
            >
              <ArrowRight className="h-4 w-4" /> بازگشت به نتایج
            </Button>
            <h1 className="text-base font-semibold">پروندهٔ مشتری</h1>
          </div>
          <CustomerProfile customerId={profileId} onClose={() => setProfileId(null)} />
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-background" dir="rtl" data-testid="search-results-page">
      <div className="mx-auto max-w-5xl space-y-3 p-4">
        {/* header — back to the customers tab (state preserved) */}
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => router.push('/#tab=customers')}
            data-testid="search-results-back"
            title="بازگشت به تب مشتریان — عبارت جستجو، فیلترها و وضعیت حفظ می‌شود"
          >
            <ArrowRight className="h-4 w-4" /> بازگشت به تب مشتریان
          </Button>
          <h1 className="text-base font-semibold">نتایج جستجوی مشتریان</h1>
        </div>

        {/* the search bar — starts from the tab's exact query */}
        <div className="space-y-2 rounded-xl border bg-card p-2.5">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  // Enter here = immediate re-search (already on the page)
                  if (e.key === 'Enter') {
                    if (debounceRef.current) clearTimeout(debounceRef.current)
                    if (page !== 1) setPage(1)
                    else void doSearch(1)
                  }
                }}
                placeholder="عبارت جستجو…"
                className="h-9 pr-8 pl-9"
                data-testid="search-results-input"
              />
              {loading && (
                <span className="absolute left-8 top-1/2 -translate-y-1/2 text-[10px] text-muted-foreground">در حال جستجو…</span>
              )}
              {query && (
                <button onClick={() => setQuery('')} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground" aria-label="پاک کردن جستجو" data-testid="search-results-clear">
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {/* field picker — the same shared registry */}
            <div className="relative">
              <Button variant="outline" size="sm" className="h-9 whitespace-nowrap" onClick={() => setFieldsOpen((v) => !v)} title="فیلدهای جستجو" data-testid="search-results-fields-btn">
                فیلدها
                <Badge variant="secondary" className="ml-1">
                  {searchFields.length === CUSTOMER_SEARCH_FIELD_KEYS.length ? 'همه' : searchFields.length.toLocaleString('fa-IR')}
                </Badge>
              </Button>
              {fieldsOpen && (
                <div className="absolute right-0 z-30 mt-1 max-h-72 w-64 overflow-auto rounded-lg border bg-popover p-2 shadow-lg">
                  <div className="flex items-center justify-between border-b pb-1.5">
                    <span className="text-xs font-medium">جستجو در کدام فیلدها؟</span>
                    <span className="flex items-center gap-2">
                      <button
                        className="text-[10px] text-muted-foreground underline"
                        onClick={() => setSearchFields([...DEFAULT_SEARCH_FIELDS])}
                      >
                        پیش‌فرض
                      </button>
                      <button
                        className="text-[10px] text-muted-foreground underline"
                        onClick={() => setSearchFields([...CUSTOMER_SEARCH_FIELD_KEYS])}
                      >
                        همهٔ فیلدها
                      </button>
                    </span>
                  </div>
                  {CUSTOMER_SEARCH_FIELDS.map((f) => (
                    <label key={f.key} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 hover:bg-muted/50" data-testid={`search-results-field-${f.key}`}>
                      <Checkbox
                        checked={searchFields.includes(f.key)}
                        onCheckedChange={(v) => {
                          setSearchFields((cur) => (v ? [...cur, f.key] : cur.filter((k) => k !== f.key)))
                        }}
                      />
                      <span className="text-xs">{f.label}</span>
                    </label>
                  ))}
                  <p className="mt-1 border-t pt-1.5 text-[10px] leading-4 text-muted-foreground">
                    پیش‌فرض: نام + نام خانوادگی (قابل تغییر). انتخاب فیلدها روی همین صفحه و بعد از بازگشت به تب مشتریان هم حفظ می‌شود. اطلاعات تماسی که فقط از سمت هلو آمده هم جستجو می‌شود.
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* the same filter bar as the tab — preserved (mission §4 item 6) */}
          <div className="flex flex-wrap gap-1.5 text-xs">
            <select value={fType} onChange={(e) => setFType(e.target.value)} className="h-8 rounded-lg border border-input bg-background px-2 text-xs" aria-label="نوع مشتری">
              <option value="all">همهٔ انواع</option>
              <option value="doctor">پزشک</option>
              <option value="clinic">کلینیک</option>
              <option value="pharmacy">داروخانه</option>
              <option value="other">سایر</option>
            </select>
            <select value={fActive} onChange={(e) => setFActive(e.target.value)} className="h-8 rounded-lg border border-input bg-background px-2 text-xs" aria-label="وضعیت">
              <option value="all">فعال و غیرفعال</option>
              <option value="active">فقط فعال</option>
              <option value="inactive">فقط غیرفعال</option>
            </select>
            <select value={fEmp} onChange={(e) => setFEmp(e.target.value)} className="h-8 max-w-36 rounded-lg border border-input bg-background px-2 text-xs" aria-label="مدرپ">
              <option value="all">همهٔ مدرپ‌ها</option>
              {employees.map((e) => (
                <option key={e.id} value={e.id}>{e.name}</option>
              ))}
            </select>
            <select value={fCity} onChange={(e) => setFCity(e.target.value)} className="h-8 max-w-32 rounded-lg border border-input bg-background px-2 text-xs" aria-label="شهر">
              <option value="all">همهٔ شهرها</option>
              {cities.map((ct) => (
                <option key={ct} value={ct}>{ct}</option>
              ))}
            </select>
            <select
              value={sort + ':' + order}
              onChange={(e) => {
                const [s, o] = e.target.value.split(':')
                setSort(s)
                setOrder(o === 'asc' ? 'asc' : 'desc')
              }}
              className="h-8 rounded-lg border border-input bg-background px-2 text-xs"
              aria-label="مرتب‌سازی"
            >
              <option value="createdAt:desc">تاریخ ثبت (جدیدترین)</option>
              <option value="createdAt:asc">تاریخ ثبت (قدیمی‌ترین)</option>
              <option value="name:asc">نام (الفبا)</option>
              <option value="name:desc">نام (برعکس)</option>
              <option value="lastName:asc">نام خانوادگی (الفبا)</option>
              <option value="updatedAt:desc">آخرین به‌روزرسانی</option>
            </select>
            <select
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value))}
              className="h-8 rounded-lg border border-input bg-background px-2 text-xs"
              aria-label="تعداد در هر صفحه"
            >
              {CUSTOMER_SEARCH_PAGE_SIZES.map((n) => (
                <option key={n} value={n}>{n.toLocaleString('fa-IR')} در صفحه</option>
              ))}
            </select>
            <span className="ml-auto self-center text-[11px] text-muted-foreground" data-testid="search-results-summary">
              {/* the search phrase + the total count (mission §4 items 1+2) */}
              {query.trim() ? `«${query.trim()}» — ` : ''}
              {total > 0
                ? `${((page - 1) * pageSize + 1).toLocaleString('fa-IR')}–${Math.min(page * pageSize, total).toLocaleString('fa-IR')} از ${total.toLocaleString('fa-IR')}`
                : '۰'}
              {tookMs !== null && ` · ${tookMs.toLocaleString('fa-IR')}ms`}
            </span>
          </div>
          {searchError && (
            <p className="text-xs text-red-700 dark:text-red-400">{searchError}</p>
          )}
        </div>

        {/* the results — server-side pagination (mission §4 item 3) */}
        <ScrollArea className="h-[62vh] rounded-xl border">
          <div className={`divide-y mp-scroll transition-opacity ${loading ? 'opacity-60' : ''}`}>
            {loading && rows.length === 0 && (
              <p className="p-8 text-center text-sm text-muted-foreground">در حال بارگذاری…</p>
            )}
            {rows.length === 0 && !loading && (
              <p className="p-8 text-center text-sm text-muted-foreground" data-testid="search-results-empty">
                نتیجه‌ای با این جستجو/فیلترها یافت نشد
              </p>
            )}
            {rows.map((c) => (
              <div
                key={c.id}
                onClick={() => setProfileId(c.id)}
                data-testid="search-results-row"
                className="cursor-pointer p-3 transition-colors hover:bg-muted/60"
              >
                <div className="flex items-center gap-2">
                  <Badge variant="secondary" className="shrink-0">{typeFa(c.type)}</Badge>
                  {(!c.assignments || c.assignments.length === 0) && (
                    <Badge className="shrink-0 bg-warning/15 text-warning-foreground hover:bg-warning/15">بدون تخصیص</Badge>
                  )}
                  {c.active === false && (
                    <Badge variant="destructive" className="shrink-0">غیرفعال</Badge>
                  )}
                  <span className="flex-1 truncate font-medium">
                    {c.name}{c.lastName ? ` ${c.lastName}` : ''}
                  </span>
                  {c.city && (
                    <span className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground sm:inline" title={c.province || undefined}>
                      {c.city}
                    </span>
                  )}
                </div>
                {(c.address || c.specialty) && (
                  <p className="mt-1 truncate text-xs text-muted-foreground">
                    {c.specialty ? `${c.specialty} — ` : ''}{c.address || ''}
                  </p>
                )}
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-muted-foreground">
                  {c.lastVisitAt && (
                    <span className="flex items-center gap-1">
                      <CalendarCheck className="h-3 w-3 text-success" />
                      آخرین ویزیت: {faDate(c.lastVisitAt)}
                    </span>
                  )}
                  {c.lastPurchaseAt && (
                    <span className="flex items-center gap-1">
                      <Package className="h-3 w-3 text-chart-4" />
                      آخرین خرید: {faDate(c.lastPurchaseAt)}
                    </span>
                  )}
                  <span>چک‌این‌ها: {(c._count?.checkins ?? 0).toLocaleString('fa-IR')}</span>
                  {c.assignments && c.assignments.length > 0 && (
                    <span>مدرپ: {c.assignments.map((a) => a.employee.name).join('، ')}</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </ScrollArea>

        {/* pagination — page numbers, prev/next, count (mission §4 items 4+5) */}
        {pages > 1 || total > pageSize ? (
          <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs">
            <Button variant="outline" size="sm" className="h-7" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} data-testid="search-results-page-prev">
              صفحهٔ قبلی
            </Button>
            {Array.from({ length: Math.min(7, pages) }, (_, i) => {
              let p = i + 1
              if (pages > 7) {
                const mid = 4
                p = page <= mid ? i + 1 : page > pages - mid ? pages - 6 + i : page - mid + i
                p = Math.min(Math.max(1, p), pages)
              }
              return (
                <Button
                  key={p}
                  variant={p === page ? 'default' : 'outline'}
                  size="sm"
                  className="h-7 min-w-8"
                  disabled={p === page}
                  onClick={() => setPage(p)}
                >
                  {p.toLocaleString('fa-IR')}
                </Button>
              )
            })}
            <Button variant="outline" size="sm" className="h-7" disabled={page >= pages} onClick={() => setPage((p) => Math.min(pages, p + 1))} data-testid="search-results-page-next">
              صفحهٔ بعدی
            </Button>
            <span className="text-muted-foreground" data-testid="search-results-pages-label">
              صفحهٔ {page.toLocaleString('fa-IR')} از {pages.toLocaleString('fa-IR')} · مجموع {total.toLocaleString('fa-IR')} مشتری
            </span>
          </div>
        ) : null}
      </div>

    </div>
  )
}
