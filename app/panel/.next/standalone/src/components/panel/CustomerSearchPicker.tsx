'use client'

/**
 * CustomerSearchPicker (Phase 15.7, part 6; audit fix §1.1) — the SHARED
 * AJAX customer picker for the new-visit form (and any other consumer).
 *
 * It uses the SAME /api/customers/search endpoint, the SAME field
 * selection, and the SAME normalization as the customers tab — an
 * identical query + fields yields IDENTICAL results in both places
 * (the acceptance criterion of the phase). Results are SERVER-side
 * paginated (25 per page inside the dropdown), debounced 300 ms, with
 * stale-response guards (AbortController). The selected customer's REAL
 * id is delivered to the parent — never a display string.
 *
 * ONE request cycle (audit §1.1): a single effect owns EVERY search —
 * the initial open (exactly one request), query/field changes (one
 * debounced request, page reset to 1) and page navigation (one instant
 * request). The previous two independent cycles (a debounced one plus an
 * instant on-[page|open] one) double-fired on open and on query change.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Checkbox } from '@/components/ui/checkbox'
import { Search, X } from 'lucide-react'
import { CUSTOMER_SEARCH_FIELDS, CUSTOMER_SEARCH_FIELD_KEYS, DEFAULT_SEARCH_FIELDS } from '@/lib/customer-search-fields'

export interface PickedCustomer {
  id: string
  name: string
  lastName?: string | null
  phone?: string | null
  city?: string | null
  type?: string | null
  erpCode?: string | null
}

interface PickerResult {
  id: string
  name: string
  lastName?: string | null
  phone?: string | null
  city?: string | null
  type?: string
  erpCode?: string | null
  assignments?: Array<{ employee: { name: string } }>
}

export default function CustomerSearchPicker({
  onPick,
  selected,
  placeholder = 'جستجوی مشتری: نام / نام خانوادگی / موبایل / کد…',
  extraQuery = '',
  label,
  compact = false,
}: {
  /** delivers the REAL customer id (and the row summary) on selection */
  onPick: (c: PickedCustomer | null) => void
  /** the currently selected customer (summary display) */
  selected?: PickedCustomer | null
  placeholder?: string
  /** extra query params appended to every request (e.g. employeeId=…) */
  extraQuery?: string
  label?: string
  /** compact mode = the inline filter widget (no big panel) */
  compact?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [fields, setFields] = useState<string[]>([...DEFAULT_SEARCH_FIELDS])
  const [fieldsOpen, setFieldsOpen] = useState(false)
  const [rows, setRows] = useState<PickerResult[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [pages, setPages] = useState(1)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [searched, setSearched] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const boxRef = useRef<HTMLDivElement | null>(null)

  const doSearch = useCallback(
    async (p: number) => {
      abortRef.current?.abort()
      const ac = new AbortController()
      abortRef.current = ac
      setLoading(true)
      setError(null)
      try {
        const params = new URLSearchParams()
        if (q.trim()) params.set('q', q.trim())
        if (fields.length < CUSTOMER_SEARCH_FIELD_KEYS.length) params.set('fields', fields.join(','))
        params.set('page', String(p))
        params.set('pageSize', '25')
        if (extraQuery) {
          for (const [k, v] of new URLSearchParams(extraQuery)) params.set(k, v)
        }
        const res = await fetch('/api/customers/search?' + params.toString(), {
          cache: 'no-store',
          signal: ac.signal,
        })
        if (!res.ok) throw new Error(String(res.status))
        const data = await res.json()
        if (ac !== abortRef.current) return // stale — drop
        if (data.ok) {
          setRows(data.customers ?? [])
          setTotal(data.total ?? 0)
          setPages(data.pages ?? 1)
          setSearched(true)
        } else {
          setError(data.error ?? 'خطا در جستجو')
        }
      } catch (e) {
        if ((e as Error)?.name === 'AbortError') return
        setError('خطا در ارتباط هنگام جستجو')
      } finally {
        if (ac === abortRef.current) setLoading(false)
      }
    },
    [q, fields, extraQuery],
  )

  // ── the ONE request cycle (Phase 15.7 audit §1.1) ────────────────────
  // A single effect owns every search. State refs:
 //   qsigRef          — last applied query signature (q + fields)
 //   pendingQueryRef  — a query/field change is awaiting its debounced
 //                      search (and the page reset to 1 that precedes it)
  const pendingQueryRef = useRef(false)
  const qsigRef = useRef<string | null>(null)

  useEffect(() => {
    if (!open) {
      // closed picker (§1.1/9): stop the in-flight request + the timer
      abortRef.current?.abort()
      if (timerRef.current) clearTimeout(timerRef.current)
      return
    }
    const qsig = q + '|' + fields.join(',')
    const queryChanged = qsigRef.current !== null && qsig !== qsigRef.current
    qsigRef.current = qsig
    if (queryChanged) pendingQueryRef.current = true

    if (pendingQueryRef.current) {
      // a fresh query/field selection: search page 1, debounced
      if (page !== 1) {
        setPage(1) // the re-run (page=1, still pending) schedules the search
        return
      }
      pendingQueryRef.current = false
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => void doSearch(1), 300)
      return () => {
        if (timerRef.current) clearTimeout(timerRef.current)
      }
    }

    // initial open or pure page navigation — instant, exactly ONE request
    // (a page click also supersedes any still-pending debounced search)
    if (timerRef.current) clearTimeout(timerRef.current)
    void doSearch(page)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, q, fields, page])

  // unmount safety (§1.1/9): abort + clear — no orphan timers/requests
  useEffect(() => () => {
    abortRef.current?.abort()
    if (timerRef.current) clearTimeout(timerRef.current)
  }, [])

  // close on outside click
  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        setOpen(false)
        setFieldsOpen(false)
      }
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])

  const row = (c: PickerResult) => (
    <button
      key={c.id}
      type="button"
      className="flex w-full flex-col items-start gap-0.5 rounded p-2 text-right hover:bg-muted/60"
      data-testid="picker-row"
      onClick={() => {
        onPick({
          id: c.id,
          name: c.name,
          lastName: c.lastName,
          phone: c.phone,
          city: c.city,
          type: c.type,
          erpCode: c.erpCode,
        })
        setOpen(false)
      }}
    >
      <span className="text-sm font-medium">
        {c.name}
        {c.lastName ? ` ${c.lastName}` : ''}
        {c.type && <span className="ml-1 text-[10px] text-muted-foreground">({c.type})</span>}
      </span>
      <span className="text-xs text-muted-foreground" dir="rtl">
        {[c.phone, c.city, c.erpCode ? `کد: ${c.erpCode}` : null].filter(Boolean).join(' · ') || '—'}
      </span>
    </button>
  )

  return (
    <div className="relative w-full" ref={boxRef}>
      {label && <span className="mb-1 block text-xs font-medium">{label}</span>}
      {!compact ? (
        // the selected customer (or the search trigger)
        selected ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">
                {selected.name}
                {selected.lastName ? ` ${selected.lastName}` : ''}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {[selected.phone, selected.city, selected.erpCode ? `کد: ${selected.erpCode}` : null]
                  .filter(Boolean)
                  .join(' · ') || '—'}
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 shrink-0"
              onClick={() => onPick(null)}
              title="حذف انتخاب"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        ) : null
      ) : null}
      <div className={compact ? '' : selected ? 'mt-1.5' : ''}>
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={q}
            onFocus={() => setOpen(true)}
            onChange={(e) => {
              setQ(e.target.value)
              setOpen(true)
            }}
            placeholder={placeholder}
            className="h-9 pr-8 pl-9"
            data-testid="picker-input"
          />
          {q && (
            <button
              type="button"
              onClick={() => setQ('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              aria-label="پاک کردن"
              data-testid="picker-clear"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
      {open && (
        <div className="absolute right-0 z-40 mt-1 w-full min-w-72 rounded-lg border bg-popover p-1.5 shadow-lg" data-testid="picker-pop">
          {/* field selector — the SAME shared field list */}
          <div className="flex items-center justify-between px-1 pb-1">
            <button
              type="button"
              className="text-[10px] text-muted-foreground underline"
              onClick={() => setFieldsOpen((v) => !v)}
              data-testid="picker-fields-btn"
            >
              فیلدهای جستجو: {fields.length === CUSTOMER_SEARCH_FIELD_KEYS.length ? 'همه' : fields.length.toLocaleString('fa-IR')}
            </button>
            {fields.length !== CUSTOMER_SEARCH_FIELD_KEYS.length && (
              <button
                type="button"
                className="text-[10px] text-muted-foreground underline"
                onClick={() => setFields([...CUSTOMER_SEARCH_FIELD_KEYS])}
              >
                همهٔ فیلدها
              </button>
            )}
          </div>
          {fieldsOpen && (
            <div className="max-h-40 overflow-auto rounded border bg-background p-1">
              {CUSTOMER_SEARCH_FIELDS.map((f) => (
                <label key={f.key} className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 hover:bg-muted/50">
                  <Checkbox
                    checked={fields.includes(f.key)}
                    onCheckedChange={(v) =>
                      setFields((cur) => (v ? [...cur, f.key] : cur.filter((k) => k !== f.key)))
                    }
                  />
                  <span className="text-[11px]">{f.label}</span>
                </label>
              ))}
            </div>
          )}
          <div className="max-h-64 overflow-auto">
            {loading && <p className="p-2 text-center text-xs text-muted-foreground">در حال جستجو…</p>}
            {error && <p className="p-2 text-center text-xs text-red-700 dark:text-red-400">{error}</p>}
            {!loading && !error && rows.length === 0 && (
              <p className="p-2 text-center text-xs text-muted-foreground" data-testid="picker-empty">
                {searched ? 'مشتری‌ای با این جستجو پیدا نشد — عبارت یا فیلدهای جستجو را تغییر دهید' : 'برای جستجوی مشتری تایپ کنید'}
              </p>
            )}
            {!loading && !error && rows.map((c) => row(c))}
          </div>
          {pages > 1 && (
            <div className="flex items-center justify-between border-t px-1 pt-1 text-[10px] text-muted-foreground">
              <Button variant="ghost" size="sm" className="h-6" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} data-testid="picker-prev">
                قبلی
              </Button>
              <span data-testid="picker-status">صفحهٔ {page.toLocaleString('fa-IR')} از {pages.toLocaleString('fa-IR')} · {total.toLocaleString('fa-IR')} نتیجه</span>
              <Button variant="ghost" size="sm" className="h-6" disabled={page >= pages} onClick={() => setPage((p) => p + 1)} data-testid="picker-next">
                بعدی
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
