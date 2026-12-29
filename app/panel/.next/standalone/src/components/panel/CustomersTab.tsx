'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Checkbox } from '@/components/ui/checkbox'
import {
  ArrowRight, CalendarCheck, Layers, MapPin, Package, Pencil, Plus, RefreshCw, Search, StickyNote, Unlink, UserRound, X,
} from 'lucide-react'
import MapViewClient, { type MapPoint } from './MapViewClient'
import CityPicker from './CityPicker'
import CustomerProfile from './CustomerProfile'
import type { Customer, Employee } from '@/lib/types'
import { faDate, faDateTime } from '@/lib/realtime'
import { findIranCity, IRAN_CITIES } from '@/lib/iran-cities'
import { CUSTOMER_SEARCH_FIELDS, CUSTOMER_SEARCH_FIELD_KEYS, DEFAULT_SEARCH_FIELDS } from '@/lib/customer-search-fields'
import { loadSearchState, saveSearchState } from '@/lib/search-state'

/** Customer row as served by GET /api/customers (Customer-360 extension). */
interface CustomerRow extends Customer {
  lastName?: string | null
  title?: string | null
  specialty?: string | null
  managerName?: string | null
  phone2?: string | null
  district?: string | null
  postalCode?: string | null
  notes?: string | null
  active?: boolean
  lastVisitAt?: string | null
  purchaseTotal?: number
  lastPurchaseAt?: string | null
}

const emptyForm = {
  name: '',
  lastName: '',
  type: 'doctor',
  title: '',
  specialty: '',
  managerName: '',
  address: '',
  phone: '',
  phone2: '',
  city: '', // package 8 — offline dataset (city, province) pair
  province: '',
  district: '',
  postalCode: '',
  notes: '',
  // Phase 5 (geo): structured refs — empty string = not sent (untouched
  // on edit); picked value = explicit admin choice → geoStatus complete
  geoNeighborhoodId: '',
  geoStreetId: '',
  lat: 0,
  lng: 0,
  radius: 150,
  active: true,
}

// package 7 — result of a bulk assign/unassign (exact counters, no false
// success: every outcome is shown to the admin)
interface BulkResult {
  action: 'assign' | 'unassign'
  created?: number
  already?: number
  removed?: number
  missing?: number
  failed?: { employeeName?: string; customerName?: string; reason: string }[]
}

const typeFa = (t: string) => (t === 'doctor' ? 'پزشک' : t === 'pharmacy' ? 'داروخانه' : t === 'clinic' ? 'کلینیک' : 'سایر')

export default function CustomersTab({ refreshKey }: { refreshKey: number }) {
  const [rows, setRows] = useState<CustomerRow[]>([])
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState<CustomerRow | null>(null)
  const [profileId, setProfileId] = useState<string | null>(null)
  const [editing, setEditing] = useState<CustomerRow | null>(null)
  const [creating, setCreating] = useState(false)
  const [form, setForm] = useState(emptyForm)
  const [pickMode, setPickMode] = useState<{ customerId: string; name: string } | null>(null)
  const [saving, setSaving] = useState(false)
  // Phase 5 (geo) — structured geography for the selected city (مشهد today):
  // neighborhoods (with zone names for grouped labels) + main streets
  const [geoHoods, setGeoHoods] = useState<{ id: string; name: string; zone: string | null }[]>([])
  const [geoStreets, setGeoStreets] = useState<{ id: string; name: string }[]>([])
  const [geoCity, setGeoCity] = useState<string | null>(null)
  const [geoHint, setGeoHint] = useState<string | null>(null)
  // Customer 360 — search + filters (mission §6.1)
  // Phase 18 (mission §2/§4): the state is the SHARED persisted search
  // state — the tab hydrates from sessionStorage on mount (returning from
  // the /search results page restores query + filters + position) and
  // writes it on every change, so Enter can carry the EXACT same search
  // into the standalone results page.
  const restored = useMemo(() => loadSearchState(), [])
  const [query, setQuery] = useState(restored.query)
  const [fType, setFType] = useState<string>(restored.fType)
  const [fActive, setFActive] = useState<string>(restored.fActive)
  const [fEmp, setFEmp] = useState<string>(restored.fEmp)
  const [fCity, setFCity] = useState<string>(restored.fCity)
  // ── Phase 15.7 — SERVER-SIDE search state (pagination/sort/fields).
  // The full-customer-list fetch is GONE: the tab requests exactly one
  // page of results from the shared /api/customers/search endpoint
  // (Phase 18: 150 ms debounce + AbortController — stale responses are
  // dropped; the previous page STAYS visible while the next loads).
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(restored.page)
  const [pageSize, setPageSize] = useState(restored.pageSize)
  const [pages, setPages] = useState(1)
  const [sort, setSort] = useState<string>(restored.sort)
  const [order, setOrder] = useState<'asc' | 'desc'>(restored.order)
  const [searchFields, setSearchFields] = useState<string[]>(restored.fields)
  const [fieldsOpen, setFieldsOpen] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [tookMs, setTookMs] = useState<number | null>(null)
  const [unassignedTotal, setUnassignedTotal] = useState(0)
  const abortRef = useRef<AbortController | null>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Phase 18 (mission §2) — duplicate-request guard: the exact key of the
  // last SEARCH request. Identical views (same params + page) are skipped
  // unless forced (explicit refresh / post-mutation re-fetch). A FAILED
  // request clears the key so the retry is never blocked.
  const lastReqKeyRef = useRef<string | null>(null)
  // package 7 — bulk select + bulk dialog + result
  const [selectMode, setSelectMode] = useState(false)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkAction, setBulkAction] = useState<'assign' | 'unassign'>('assign')
  const [bulkAll, setBulkAll] = useState(false)
  const [bulkEmps, setBulkEmps] = useState<Set<string>>(new Set())
  const [employees, setEmployees] = useState<Employee[]>([])
  const [bulkBusy, setBulkBusy] = useState(false)
  const [bulkResult, setBulkResult] = useState<BulkResult | null>(null)
  // package 8 — imperative map re-center (bump key to re-focus same coords)
  const [focus, setFocus] = useState<{ lat: number; lng: number; zoom?: number; key: number } | null>(null)

  // owner request — SINGLE-customer assignment management (assign/revoke
  // per rep, complements the existing bulk operations)
  const [assignTarget, setAssignTarget] = useState<CustomerRow | null>(null)
  const [assignEmps, setAssignEmps] = useState<Set<string>>(new Set())
  const [assignBusy, setAssignBusy] = useState(false)

  const router = useRouter()

  /** Phase 18 (mission §4) — Enter opens the STANDALONE results page
   *  (/search) carrying the exact current search: query + fields +
   *  filters + sort + pageSize. The shared state is persisted (see the
   *  effect above) so the results page starts from THIS view. An EMPTY
   * query never opens the page (mission: «اگر عبارت جستجو خالی باشد،
   *  Enter نباید صفحهٔ نتایج باز کند»). */
  function openResultsPage() {
    if (!query.trim()) return
    saveSearchState({ query, fields: searchFields, fType, fActive, fEmp, fCity, sort, order, pageSize, page, ts: 0 })
    router.push('/search')
  }

  function openAssign(c: CustomerRow) {
    setAssignTarget(c)
    setAssignEmps(new Set((c.assignments ?? []).map((a) => a.employee.id)))
  }

  /** owner request — save the single-customer assignment set: create the
   *  missing pairs (POST /api/assignments) and revoke the removed ones
   *  (DELETE /api/assignments) one by one; the result dialog lists every
   *  outcome honestly (same no-false-success rule as the bulk route). */
  async function saveAssign() {
    if (!assignTarget) return
    setAssignBusy(true)
    const results: string[] = []
    try {
      const target = new Set(assignEmps)
      const current = new Set((assignTarget.assignments ?? []).map((a) => a.employee.id))
      for (const empId of target) {
        if (current.has(empId)) continue
        const emp = employees.find((e) => e.id === empId)
        try {
          const res = await fetch('/api/assignments', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ employeeId: empId, customerId: assignTarget.id }),
          })
          const data = await res.json().catch(() => null)
          if (data?.ok) results.push(`✅ ${emp?.name ?? empId} — منتسب شد`)
          else results.push(`⚠ ${emp?.name ?? empId} — ${data?.error || 'خطا در انتساب'}`)
        } catch {
          results.push(`⚠ ${emp?.name ?? empId} — خطای شبکه`)
        }
      }
      for (const empId of current) {
        if (target.has(empId)) continue
        const emp = employees.find((e) => e.id === empId)
        try {
          const res = await fetch(
            `/api/assignments?employeeId=${encodeURIComponent(empId)}&customerId=${encodeURIComponent(assignTarget.id)}`,
            { method: 'DELETE' },
          )
          const data = await res.json().catch(() => null)
          if (data?.ok) results.push(`✅ ${emp?.name ?? empId} — انتساب لغو شد`)
          else results.push(`⚠ ${emp?.name ?? empId} — ${data?.error || 'خطا در لغو انتساب'}`)
        } catch {
          results.push(`⚠ ${emp?.name ?? empId} — خطای شبکه`)
        }
      }
      await doSearch(undefined, true)
      setAssignTarget(null)
      alert(`«${assignTarget.name}»:\n\n${results.join('\n') || 'تغییری اعمال نشد'}`)
    } finally {
      setAssignBusy(false)
    }
  }

  // ── Phase 15.7 — the SERVER-SIDE paginated search (the old full-list
  //    fetch + client-side filtering is REPLACED). One page per request,
  //    debounced (Phase 18: 150 ms) with AbortController-stale-response
  //    guards; the previous results REMAIN while the new page loads.
  //    Phase 18 (mission §2): the duplicate-request guard skips an
  //    IDENTICAL view (same params + page) unless forced — every keystroke
  //    that changes nothing is not a request.
  const doSearch = useCallback(
    async (overridePage?: number, force?: boolean) => {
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
      if (!force && reqKey === lastReqKeyRef.current) return // identical view — already served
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
        // a NEWER request superseded this one — drop the stale answer
        if (ac !== abortRef.current) return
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
        if ((e as Error)?.name === 'AbortError') { // superseded — fine
          return
        }
        lastReqKeyRef.current = null // never block the retry of a failed view
        setSearchError('خطا در ارتباط هنگام جستجوی مشتریان')
      } finally {
        if (ac === abortRef.current) setLoading(false)
      }
    },
    [query, searchFields, page, pageSize, sort, order, fType, fActive, fEmp, fCity],
  )

  // debounced auto-search on ANY filter/search input change (NOT page —
  // page clicks are instant). Filter changes reset to page 1.
  // Phase 18 (mission §2): the debounce is 150 ms (was 300) — the search
  // fires from the FIRST typed character (no minimum length) while the
  // previous results stay on screen.
  // Phase 15.7 audit §1.1: the FIRST run of this effect (component mount)
  // must NOT schedule a second search — the page effect above already
  // fetched the initial page. Without the guard the tab fired a duplicate
  // request ~300 ms after every mount.
  const filterEffectRanRef = useRef(false)
  useEffect(() => {
    if (!filterEffectRanRef.current) {
      filterEffectRanRef.current = true
      return
    }
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => {
      if (page !== 1) {
        setPage(1) // triggers the page effect below, which searches
      } else {
        void doSearch(1)
      }
    }, 150)
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, searchFields, fType, fActive, fEmp, fCity, pageSize, sort, order])

  // page navigation — instant (no debounce)
  useEffect(() => {
    void doSearch()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page])

  // external refresh (a customer was saved/edited elsewhere) — re-fetch
  // the CURRENT view (page + filters preserved), FORCED (bypasses the
  // duplicate-request guard: the data changed even if the view is
  // identical). Skipped on first mount — the page effect already did the
  // initial fetch.
  const mountedRef = useRef(false)
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true
      return
    }
    void doSearch(undefined, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey])

  // Phase 18 (mission §2/§4) — persist the shared search state on every
  // change: Enter carries this exact view into the standalone results
  // page, and returning to the tab restores it. Cheap (sessionStorage
  // write, no network).
  useEffect(() => {
    saveSearchState({ query, fields: searchFields, fType, fActive, fEmp, fCity, sort, order, pageSize, page, ts: 0 })
  }, [query, searchFields, fType, fActive, fEmp, fCity, sort, order, pageSize, page])

  // one-time loads: employees + geo tree + the unassigned count (never
  // the whole customer list)
  useEffect(() => {
    ;(async () => {
      try {
        const [e, u] = await Promise.all([
          fetch('/api/employees', { cache: 'no-store' }).then((r) => r.json()),
          fetch('/api/customers/search?unassigned=1&pageSize=25', { cache: 'no-store' }).then((r) => r.json()),
        ])
        if (e.ok) setEmployees(e.employees)
        if (u.ok) setUnassignedTotal(u.total ?? 0)
      } catch { /* optional evidence only */ }
      try {
        const t = await fetch('/api/panel/geo/tree?city=' + encodeURIComponent('مشهد'), { cache: 'no-store' }).then((r) => r.json())
        if (t.ok && t.city) {
          setGeoCity(t.city.name)
          setGeoHoods([
            ...t.zones.flatMap((z: { id: string; name: string; neighborhoods: { id: string; name: string }[] }) =>
              z.neighborhoods.map((h) => ({ id: h.id, name: h.name, zone: z.name }))),
            ...t.cityLess.map((h: { id: string; name: string }) => ({ id: h.id, name: h.name, zone: null })),
          ])
          setGeoStreets(t.streets ?? [])
        }
      } catch { /* geo pickers are optional — never break the tab */ }
    })()
  }, [refreshKey])

  // the city filter list comes from the OFFLINE Iran dataset (the same
  // dataset every customer write validates against — complete and stable,
  // independent of the current page's rows)
  const cities = useMemo(() => {
    const s = new Set<string>()
    IRAN_CITIES.forEach((c) => s.add(c.city))
    return [...s].sort((a, b) => a.localeCompare(b, 'fa'))
  }, [])

  // the current page's rows ARE the list — no client-side filtering left
  const filtered = rows

  // mission 12 / item 1 — unassigned customers get a DISTINCT marker
  // (assigned stay primary blue): the admin sees at a glance which customers
  // still need an assignment decision. The popup also names the state.
  const unassignedCount = unassignedTotal
  const points: MapPoint[] = filtered.map((c) => ({
    id: c.id,
    name: c.name,
    lat: c.lat,
    lng: c.lng,
    radius: c.radius,
    color: !c.assignments || c.assignments.length === 0 ? '#64748b' : undefined,
    unassigned: !c.assignments || c.assignments.length === 0,
  }))

  function openEdit(c: CustomerRow) {
    setEditing(c)
    setForm({
      name: c.name,
      lastName: c.lastName || '',
      type: c.type,
      title: c.title || '',
      specialty: c.specialty || '',
      managerName: c.managerName || '',
      address: c.address || '',
      phone: c.phone || '',
      phone2: c.phone2 || '',
      city: c.city || '',
      province: c.province || '',
      district: c.district || '',
      postalCode: c.postalCode || '',
      notes: c.notes || '',
      geoNeighborhoodId: (c as { geoNeighborhoodId?: string | null }).geoNeighborhoodId || '',
      geoStreetId: (c as { geoStreetId?: string | null }).geoStreetId || '',
      lat: c.lat,
      lng: c.lng,
      radius: c.radius,
      active: c.active !== false,
    })
  }

  function openCreate() {
    setCreating(true)
    const p = selected ?? rows[0]
    setForm({
      ...emptyForm,
      lat: p ? p.lat + 0.002 : 35.72,
      lng: p ? p.lng + 0.002 : 51.4,
    })
  }

  // package 8 — city selected in the create/edit dialog. In CREATE mode the
  // form coordinates move to the city center (an honest, clearly-labelled
  // default — the admin still pins the exact spot on the map; we NEVER
  // fabricate coordinates). In EDIT mode the customer's real pin stays put.
  function onCityChange(city: string, province: string) {
    if (!city || !province) {
      setForm((f) => ({ ...f, city: '', province: '' }))
      return
    }
    const hit = findIranCity(city, province)
    setForm((f) => {
      const next = { ...f, city, province }
      if (creating && hit) {
        next.lat = hit.lat
        next.lng = hit.lng
      }
      return next
    })
    if (creating && hit) {
      setFocus({ lat: hit.lat, lng: hit.lng, zoom: 13, key: Date.now() })
    }
  }

  // package 8 — enter pick-on-map: CLOSE the dialog (fixes the pre-existing
  // dead button — the modal overlay used to block every map click) and focus
  // the map on the city center (create) or the customer's pin (edit).
  function enterPickMode() {
    const target = creating ? { lat: form.lat, lng: form.lng } : editing!
    setPickMode({ customerId: creating ? '__new__' : editing!.id, name: form.name || 'مشتری جدید' })
    setEditing(null)
    setCreating(false)
    setFocus({ lat: target.lat, lng: target.lng, zoom: 14, key: Date.now() })
  }

  /** Save with the Customer-360 duplicate protocol: a 409 asks the admin
   *  (modal with the existing row's identity); confirming re-sends with
   *  force=true. Everything else surfaces verbatim. */
  async function save(force = false) {
    setSaving(true)
    try {
      const url = creating ? '/api/customers' : `/api/customers/${editing!.id}`
      // Phase 5 (geo): send the geo refs ONLY when at least one is picked —
      // an untouched picker must never act as an explicit clear.
      const payload: Record<string, unknown> = { ...form, force }
      if (!form.geoNeighborhoodId && !form.geoStreetId) {
        delete payload.geoNeighborhoodId
        delete payload.geoStreetId
      }
      const res = await fetch(url, {
        method: creating ? 'POST' : 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json().catch(() => ({ ok: false, error: 'پاسخ نامعتبر سرور' }))
      if (data.ok) {
        setEditing(null)
        setCreating(false)
        await doSearch(undefined, true)
      } else if (res.status === 409 && data.duplicate && !force) {
        if (confirm(`${data.error}\n\nبا وجود این ذخیره شود؟`)) {
          setSaving(false)
          await save(true)
          return
        }
      } else {
        alert(data.error || 'خطا در ذخیره')
      }
    } finally {
      setSaving(false)
    }
  }

  // package 7 — bulk assign / unassign (exact per-pair outcome reporting)
  function toggleChecked(id: string) {
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function openBulk(action: 'assign' | 'unassign') {
    if (checked.size === 0) return
    setBulkAction(action)
    setBulkAll(false)
    setBulkEmps(new Set())
    setBulkOpen(true)
  }

  async function runBulk() {
    setBulkBusy(true)
    try {
      const res = await fetch('/api/assignments/bulk', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: bulkAction,
          customerIds: [...checked],
          employeeIds: [...bulkEmps],
          allEmployees: bulkAction === 'unassign' && bulkAll,
        }),
      })
      const data = await res.json().catch(() => ({ ok: false, error: 'پاسخ نامعتبر سرور' }))
      if (data.ok) {
        setBulkOpen(false)
        setBulkResult({
          action: bulkAction,
          created: data.created,
          already: data.already,
          removed: data.removed,
          missing: data.missing,
          failed: data.failed ?? [],
        })
        setSelectMode(false)
        setChecked(new Set())
        await doSearch(undefined, true)
      } else {
        alert(data.error || 'خطا در عملیات گروهی')
      }
    } finally {
      setBulkBusy(false)
    }
  }

  // ── PROFILE MODE — the full-width Customer-360 dossier ──
  if (profileId) {
    return (
      <div className="space-y-3">
        <Button variant="ghost" size="sm" onClick={() => setProfileId(null)}>
          <ArrowRight className="h-4 w-4" /> بازگشت به فهرست
        </Button>
        <CustomerProfile
          customerId={profileId}
          onClose={() => setProfileId(null)}
          onEdit={(c) => { const row = rows.find((r) => r.id === c.id) ?? null; if (row) { setProfileId(null); openEdit(row) } }}
          onPickOnMap={(c) => { setProfileId(null); setPickMode({ customerId: c.id, name: c.name }); setFocus({ lat: c.lat, lng: c.lng, zoom: 15, key: Date.now() }) }}
        />
      </div>
    )
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_420px]">
      {/* Map + pick hint */}
      {/* mission 12 / item 11 — `isolate` (isolation: isolate) turns this
          wrapper into its own stacking context: Leaflet's panes carry
          z-index 200–1000, which (without an isolating ancestor) compete
          at the ROOT level and used to paint ABOVE the shadcn Dialog
          (z-50 in its body-level portal) — the customer dialog appeared
          pressed UNDER the map. With the wrapper isolated, the whole map
          (panes included) stacks at 0 and every modal — register/edit
          customer, bulk assign — floats ABOVE it with its overlay working;
          no global z-index is touched and the map is unchanged after
          close. */}
      <div className="isolate space-y-2">
        {pickMode && (
          <div className="rounded-lg bg-warning/15 px-3 py-2 text-sm text-warning-foreground">
            روی نقشه کلیک کنید تا موقعیت «{pickMode.name}» جابه‌جا شود
            <Button variant="ghost" size="sm" className="mr-2 h-7" onClick={() => setPickMode(null)}>
              لغو
            </Button>
          </div>
        )}
        {/* mission 12 / item 1 — map legend: the unassigned state is visible
            and explained, never just a different colour the admin must guess */}
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-primary" /> تخصیص‌یافته
          </span>
          <span className="flex items-center gap-1">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-muted-foreground/60" /> بدون تخصیص
          </span>
          {unassignedCount > 0 && (
            <span className="rounded bg-warning/15 px-1.5 py-0.5 text-warning-foreground">
              {unassignedCount.toLocaleString('fa-IR')} مشتری در انتظار تخصیص
            </span>
          )}
        </div>
        <MapViewClient
          points={points}
          pickMode={pickMode}
          focus={focus}
          center={selected ? [selected.lat, selected.lng] : undefined}
          zoom={selected ? 15 : 12}
          onPick={async (lat, lng) => {
            if (!pickMode) return
            // creating new customer → back into the dialog with the picked spot
            if (pickMode.customerId === '__new__') {
              setForm((f) => ({ ...f, lat, lng }))
              setPickMode(null)
              setCreating(true) // reopen the dialog — form state survived
              return
            }
            setSaving(true)
            try {
              const res = await fetch(`/api/customers/${pickMode.customerId}`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ lat, lng }),
              })
              const data = await res.json().catch(() => null)
              if (res.ok && data?.ok) {
                setPickMode(null)
                await doSearch(undefined, true)
                // reopen the edit dialog on the freshly-persisted row
                if (data.customer) openEdit(data.customer)
              } else {
                alert(data?.error || 'خطا در جابه‌جایی موقعیت مشتری')
              }
            } finally {
              setSaving(false)
            }
          }}
        />
      </div>

      {/* List */}
      <div className="space-y-2">
        {/* Customer 360 — search + filter bar. Phase 15.7: the search is
            SERVER-SIDE (AJAX, 300 ms debounce, field picker, server
            pagination + sort) — the browser receives only the current
            page, never the whole table. */}
        <div className="space-y-2 rounded-xl border bg-card p-2.5">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  // Phase 18 (mission §4) — Enter opens the standalone
                  // results page; empty query → nothing (mission rule)
                  if (e.key === 'Enter') openResultsPage()
                }}
                placeholder="جستجو در نام و نام خانوادگی (پیش‌فرض) — برای موبایل/آدرس/کد هلو از دکمهٔ «فیلدها» انتخاب کنید — با Enter صفحهٔ نتایج"
                className="h-9 pr-8 pl-9"
                data-testid="cust-search-input"
              />
              {loading && (
                <span className="absolute left-8 top-1/2 -translate-y-1/2 text-[10px] text-muted-foreground">در حال جستجو…</span>
              )}
              {query && (
                <button onClick={() => setQuery('')} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground" aria-label="پاک کردن جستجو" data-testid="cust-search-clear">
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {/* ── the FIELD PICKER: Phase 19 — default = name + lastName
                (mission: «فیلدهای جستجو… پیش‌فرض نام و نام خانوادگی»);
                multi-select, each field an INDEPENDENT toggle — every
                selected field is searched, none ignored; one-click resets
                to the default pair or to all fields. The same field list
                the new-visit picker uses (single shared definition). */}
            <div className="relative">
              <Button
                variant="outline"
                size="sm"
                className="h-9 whitespace-nowrap"
                onClick={() => setFieldsOpen((v) => !v)}
                title="فیلدهای جستجو"
                data-testid="cust-fields-btn"
              >
                فیلدها
                <Badge variant="secondary" className="ml-1">
                  {searchFields.length === CUSTOMER_SEARCH_FIELD_KEYS.length
                    ? 'همه'
                    : searchFields.length.toLocaleString('fa-IR')}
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
                    <label key={f.key} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 hover:bg-muted/50" data-testid={`cust-field-${f.key}`}>
                      <Checkbox
                        checked={searchFields.includes(f.key)}
                        onCheckedChange={(v) => {
                          setSearchFields((cur) =>
                            v ? [...cur, f.key] : cur.filter((k) => k !== f.key),
                          )
                        }}
                      />
                      <span className="text-xs">{f.label}</span>
                    </label>
                  ))}
                  <p className="mt-1 border-t pt-1.5 text-[10px] leading-4 text-muted-foreground">
                    پیش‌فرض: نام + نام خانوادگی. هر فیلد مستقل روشن/خاموش می‌شود و اگر چند فیلد انتخاب کنید، جستجو در همهٔ آن‌ها انجام می‌شود (هیچ‌کدام نادیده گرفته نمی‌شود). اطلاعات تماسی که فقط از سمت هلو آمده (تلفن/موبایل/آدرس/شهر/استان/کد پستی آینه‌ای) هم جستجو می‌شود. اگر هیچ فیلدی انتخاب نباشد، جستجو در همهٔ فیلدها انجام می‌شود.
                  </p>
                </div>
              )}
            </div>
          </div>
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
            {cities.length > 0 && (
              <select value={fCity} onChange={(e) => setFCity(e.target.value)} className="h-8 max-w-32 rounded-lg border border-input bg-background px-2 text-xs" aria-label="شهر">
                <option value="all">همهٔ شهرها</option>
                {cities.map((ct) => (
                  <option key={ct} value={ct}>{ct}</option>
                ))}
              </select>
            )}
            {/* Phase 15.7 — server-side sort + page size */}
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
              {[25, 50, 100, 200].map((n) => (
                <option key={n} value={n}>{n.toLocaleString('fa-IR')} در صفحه</option>
              ))}
            </select>
            <span className="ml-auto self-center text-[11px] text-muted-foreground" title="server-side pagination — این صفحه از کل نتایج منطبق" data-testid="cust-summary">
              {total > 0 ? `${((page - 1) * pageSize + 1).toLocaleString('fa-IR')}–${Math.min(page * pageSize, total).toLocaleString('fa-IR')} از ${total.toLocaleString('fa-IR')}` : '0'}
              {tookMs !== null && ` · ${tookMs.toLocaleString('fa-IR')}ms`}
            </span>
          </div>
          {searchError && (
            <p className="text-xs text-red-700 dark:text-red-400">{searchError}</p>
          )}
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {!selectMode ? (
            <>
              <Button size="sm" className="bg-primary hover:bg-primary/90" onClick={openCreate}>
                <Plus className="h-4 w-4" /> مشتری جدید
              </Button>
              <Button variant="outline" size="sm" onClick={() => { setSelectMode(true); setChecked(new Set()) }} title="انتخاب چند مشتری برای عملیات گروهی">
                <Layers className="h-4 w-4" /> عملیات گروهی
              </Button>
              <Button variant="outline" size="sm" onClick={() => void doSearch(undefined, true)} disabled={loading}>
                <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              </Button>
            </>
          ) : (
            <>
              <Button
                size="sm"
                className="bg-primary hover:bg-primary/90"
                disabled={checked.size === 0}
                onClick={() => openBulk('assign')}
              >
                انتساب گروهی…
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="text-destructive hover:text-destructive"
                disabled={checked.size === 0}
                onClick={() => openBulk('unassign')}
              >
                لغو انتساب گروهی…
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setChecked(new Set(filtered.map((r) => r.id)))}
                disabled={filtered.length === 0}
                title="با صفحه‌بندی سرور-سایت، انتخاب همه فقط همین صفحه را انتخاب می‌کند"
              >
                انتخاب این صفحه
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="h-8 w-8 p-0"
                onClick={() => { setSelectMode(false); setChecked(new Set()) }}
                title="خروج از حالت انتخاب"
              >
                <X className="h-4 w-4" />
              </Button>
              <span className="text-sm text-muted-foreground mr-auto">
                {checked.size.toLocaleString('fa-IR')} مشتری انتخاب‌شده
              </span>
            </>
          )}
        </div>
        <ScrollArea className="h-[56vh] rounded-xl border">
          <div className={`divide-y mp-scroll transition-opacity ${loading ? 'opacity-60' : ''}`}>
            {/* Phase 18 (mission §2): the previous results STAY visible while
                the next page loads — the area dims instead of emptying. */}
            {loading && filtered.length === 0 && (
              <p className="p-8 text-center text-sm text-muted-foreground">در حال بارگذاری…</p>
            )}
            {filtered.length === 0 && !loading && (
              <p className="p-8 text-center text-sm text-muted-foreground" data-testid="cust-empty">
                {total === 0 && !query && fType === 'all' && fActive === 'all' && fCity === 'all' && fEmp === 'all'
                  ? 'هنوز مشتری‌ای ثبت نشده است'
                  : 'نتیجه‌ای با این جستجو/فیلترها یافت نشد'}
              </p>
            )}
            {filtered.map((c) => (
              <div
                key={c.id}
                onClick={() => (selectMode ? toggleChecked(c.id) : setProfileId(c.id))}
                data-testid="cust-row"
                className={`cursor-pointer p-3 transition-colors hover:bg-muted/60 ${
                  selectMode && checked.has(c.id)
                    ? 'bg-primary/10'
                    : selected?.id === c.id
                      ? 'bg-primary/10'
                      : ''
                }`}
              >
                <div className="flex items-center gap-2">
                  {selectMode && (
                    <Checkbox
                      checked={checked.has(c.id)}
                      onCheckedChange={() => toggleChecked(c.id)}
                      onClick={(e) => e.stopPropagation()}
                      aria-label={`انتخاب ${c.name}`}
                    />
                  )}
                  <Badge variant="secondary" className="shrink-0">{typeFa(c.type)}</Badge>
                  {/* mission 12 / item 1 — explicit unassigned state on the row */}
                  {(!c.assignments || c.assignments.length === 0) && (
                    <Badge className="shrink-0 bg-warning/15 text-warning-foreground hover:bg-warning/15">بدون تخصیص</Badge>
                  )}
                  {/* Phase 5 (geo) — «ثبت موقت» badge: geography awaits completion */}
                  {(c as { geoStatus?: string | null }).geoStatus === 'incomplete' && (
                    <Badge className="shrink-0 bg-amber-500/15 text-amber-700 dark:text-amber-400 hover:bg-amber-500/15">ثبت موقت جغرافیایی</Badge>
                  )}
                  {c.active === false && (
                    <Badge variant="destructive" className="shrink-0">غیرفعال</Badge>
                  )}
                  <span className="flex-1 truncate font-medium">
                    {c.name}{c.lastName ? ` ${c.lastName}` : ''}
                  </span>
                  {(() => {
                    const nh = geoHoods.find((h) => h.id === (c as { geoNeighborhoodId?: string | null }).geoNeighborhoodId)
                    return nh ? (
                      <span className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground md:inline" title={nh.zone || undefined}>
                        {nh.name}
                      </span>
                    ) : null
                  })()}
                  {c.city && (
                    <span className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground sm:inline" title={c.province || undefined}>
                      {c.city}
                    </span>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    onClick={(e) => {
                      e.stopPropagation()
                      openAssign(c)
                    }}
                    title="مدیریت تخصیص (انتساب/لغو به مدرپ‌ها)"
                  >
                    <UserRound className="h-4 w-4 text-primary" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    onClick={(e) => {
                      e.stopPropagation()
                      setPickMode({ customerId: c.id, name: c.name })
                    }}
                    title="جابه‌جایی روی نقشه"
                  >
                    <MapPin className="h-4 w-4 text-primary" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8"
                    onClick={(e) => {
                      e.stopPropagation()
                      openEdit(c)
                    }}
                    title="ویرایش"
                  >
                    <Pencil className="h-4 w-4 text-primary" />
                  </Button>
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
                    <span>
                      مدرپ: {c.assignments.map((a) => a.employee.name).join('، ')}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </ScrollArea>
        {/* ── Phase 15.7 — the SERVER-SIDE pagination bar: page numbers,
            prev/next, page-count + total; nothing here re-loads the whole
            document — each click is one bounded AJAX page request. */}
        {pages > 1 || total > pageSize ? (
          <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs">
            <Button variant="outline" size="sm" className="h-7" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} data-testid="cust-page-prev">
              صفحهٔ قبلی
            </Button>
            {Array.from({ length: Math.min(7, pages) }, (_, i) => {
              // a 7-slot window around the current page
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
            <Button variant="outline" size="sm" className="h-7" disabled={page >= pages} onClick={() => setPage((p) => Math.min(pages, p + 1))} data-testid="cust-page-next">
              صفحهٔ بعدی
            </Button>
            <span className="text-muted-foreground" data-testid="cust-pages-label">
              صفحهٔ {page.toLocaleString('fa-IR')} از {pages.toLocaleString('fa-IR')} · مجموع {total.toLocaleString('fa-IR')} مشتری
            </span>
          </div>
        ) : null}
        {selected && !selectMode && (
          <p className="text-xs text-muted-foreground flex items-center gap-1">
            <StickyNote className="h-3 w-3" />
            آخرین به‌روزرسانی: {faDateTime(selected.updatedAt)} — همین مقدار مبنای سینک LWW با اپ است — برای پروندهٔ کامل روی مشتری کلیک کنید
          </p>
        )}
      </div>

      {/* package 7 — bulk assign/unassign dialog */}
      <Dialog open={bulkOpen} onOpenChange={(o) => !o && setBulkOpen(false)}>
        <DialogContent dir="rtl" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {bulkAction === 'assign' ? 'انتساب گروهی' : 'لغو انتساب گروهی'} — {checked.size.toLocaleString('fa-IR')} مشتری
            </DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <p className="text-sm text-muted-foreground">
              {bulkAction === 'assign'
                ? 'مشتری‌های انتخاب‌شده به همهٔ مدرپ‌های علامت‌خورده اختصاص می‌یابند. انتساب‌های موجود دوباره ایجاد نمی‌شوند.'
                : 'انتساب مشتری‌های انتخاب‌شده از مدرپ‌های علامت‌خورده حذف می‌شود. سوابق بازدید و چک‌این حفظ می‌شوند.'}
            </p>
            {bulkAction === 'unassign' && (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={bulkAll}
                  onCheckedChange={(v) => setBulkAll(v === true)}
                />
                حذف از همهٔ مدرپ‌ها (بدون انتخاب تک‌تک)
              </label>
            )}
            {!bulkAll && (
              <div className="space-y-1">
                <Label>مدرپ‌ها</Label>
                <ScrollArea className="h-40 rounded-lg border p-2">
                  <div className="space-y-1.5">
                    {employees.filter((e) => e.active || bulkAction === 'unassign').length === 0 && (
                      <p className="p-2 text-sm text-muted-foreground">مدرپی وجود ندارد</p>
                    )}
                    {employees
                      .filter((e) => e.active || bulkAction === 'unassign')
                      .map((e) => (
                        <label key={e.id} className="flex items-center gap-2 rounded p-1.5 text-sm hover:bg-muted/60 cursor-pointer">
                          <Checkbox
                            checked={bulkEmps.has(e.id)}
                            onCheckedChange={() =>
                              setBulkEmps((prev) => {
                                const next = new Set(prev)
                                if (next.has(e.id)) next.delete(e.id)
                                else next.add(e.id)
                                return next
                              })
                            }
                          />
                          <span className="flex-1">{e.name}</span>
                          {!e.active && <Badge variant="destructive">غیرفعال</Badge>}
                          <span className="text-xs text-muted-foreground" dir="ltr">{e.username}</span>
                        </label>
                      ))}
                  </div>
                </ScrollArea>
                <p className="text-xs text-muted-foreground">
                  {bulkEmps.size > 0
                    ? `${(checked.size * bulkEmps.size).toLocaleString('fa-IR')} عملیات انجام می‌شود`
                    : 'حداقل یک مدرپ انتخاب کنید'}
                </p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBulkOpen(false)}>
              انصراف
            </Button>
            <Button
              className={bulkAction === 'assign' ? 'bg-primary hover:bg-primary/90' : 'bg-destructive hover:bg-destructive'}
              onClick={runBulk}
              disabled={bulkBusy || (!bulkAll && bulkEmps.size === 0)}
            >
              {bulkBusy ? 'در حال انجام…' : bulkAction === 'assign' ? 'انتساب گروهی' : 'لغو انتساب'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* package 7 — bulk result (exact counters; partial failures listed) */}
      <Dialog open={bulkResult !== null} onOpenChange={(o) => !o && setBulkResult(null)}>
        <DialogContent dir="rtl" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>نتیجهٔ عملیات گروهی</DialogTitle>
          </DialogHeader>
          {bulkResult && (
            <div className="grid gap-2 text-sm">
              {bulkResult.action === 'assign' ? (
                <>
                  <p>✅ {bulkResult.created?.toLocaleString('fa-IR') ?? 0} انتساب جدید ایجاد شد</p>
                  {(bulkResult.already ?? 0) > 0 && (
                    <p className="text-muted-foreground">↺ {bulkResult.already?.toLocaleString('fa-IR')} مورد از قبل موجود بود (دوباره‌سازی نشد)</p>
                  )}
                </>
              ) : (
                <>
                  <p>✅ {bulkResult.removed?.toLocaleString('fa-IR') ?? 0} انتساب حذف شد</p>
                  {(bulkResult.missing ?? 0) > 0 && (
                    <p className="text-muted-foreground">↺ {bulkResult.missing?.toLocaleString('fa-IR')} مورد وجود نداشت</p>
                  )}
                </>
              )}
              {bulkResult.failed && bulkResult.failed.length > 0 && (
                <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-2">
                  <p className="font-medium text-destructive">
                    ⚠ {bulkResult.failed.length.toLocaleString('fa-IR')} مورد با خطا مواجه شد:
                  </p>
                  <ul className="mt-1 list-disc pr-4 text-xs text-destructive">
                    {bulkResult.failed.slice(0, 10).map((f, i) => (
                      <li key={i}>
                        {f.employeeName ? `${f.employeeName} ← ` : ''}
                        {f.customerName ? `«${f.customerName}»` : f.reason.includes('مشتری') ? 'مشتری حذف‌شده' : ''} — {f.reason}
                      </li>
                    ))}
                    {bulkResult.failed.length > 10 && (
                      <li>… و {bulkResult.failed.length - 10} مورد دیگر</li>
                    )}
                  </ul>
                </div>
              )}
              <p className="text-xs text-muted-foreground">سوابق بازدید، چک‌این و فایل‌های صوتی همیشه محفوظ می‌مانند.</p>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setBulkResult(null)}>
              بستن
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* owner request — SINGLE-customer assignment dialog (assign/revoke
          per rep; the bulk operations above stay unchanged) */}
      <Dialog open={assignTarget !== null} onOpenChange={(o) => !o && setAssignTarget(null)}>
        <DialogContent dir="rtl" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>مدیریت تخصیص — {assignTarget?.name}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <p className="text-sm text-muted-foreground">
              مدرپ‌های علامت‌خورده این مشتری را دارند. با علامت‌زدن/برداشتن، انتساب‌ها بلافاصله پس از ذخیره اعمال یا لغو می‌شوند. سوابق بازدید و چک‌این همیشه محفوظ می‌مانند.
            </p>
            <div className="space-y-1">
              <Label>مدرپ‌ها</Label>
              <ScrollArea className="h-48 rounded-lg border p-2">
                <div className="space-y-1.5">
                  {employees.length === 0 && (
                    <p className="p-2 text-sm text-muted-foreground">مدرپی وجود ندارد</p>
                  )}
                  {employees.map((e) => (
                    <label
                      key={e.id}
                      className="flex cursor-pointer items-center gap-2 rounded p-1.5 text-sm hover:bg-muted/60"
                    >
                      <Checkbox
                        checked={assignEmps.has(e.id)}
                        onCheckedChange={() =>
                          setAssignEmps((prev) => {
                            const next = new Set(prev)
                            if (next.has(e.id)) next.delete(e.id)
                            else next.add(e.id)
                            return next
                          })
                        }
                      />
                      <span className="flex-1">{e.name}</span>
                      {!e.active && <Badge variant="destructive">غیرفعال</Badge>}
                      <span className="text-xs text-muted-foreground" dir="ltr">{e.username}</span>
                    </label>
                  ))}
                </div>
              </ScrollArea>
              <p className="text-xs text-muted-foreground">
                {assignEmps.size > 0
                  ? `${assignEmps.size.toLocaleString('fa-IR')} مدرپ انتخاب شده`
                  : 'بدون تخصیص (مشتری بدون مدرپ)'}
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAssignTarget(null)}>
              انصراف
            </Button>
            <Button className="bg-primary hover:bg-primary/90" onClick={saveAssign} disabled={assignBusy}>
              {assignBusy ? 'در حال ذخیره…' : 'ذخیرهٔ تخصیص‌ها'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit / Create dialog — Customer-360 extended form */}
      <Dialog open={editing !== null || creating} onOpenChange={(o) => !o && (setEditing(null), setCreating(false))}>
        <DialogContent dir="rtl" className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{creating ? 'افزودن مشتری' : 'ویرایش مشتری'}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>نام *</Label>
                <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label>نام خانوادگی</Label>
                <Input value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} placeholder="فقط برای پزشک" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>نوع *</Label>
                <Select value={form.type} onValueChange={(v) => setForm({ ...form, type: v })}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="doctor">پزشک</SelectItem>
                    <SelectItem value="pharmacy">داروخانه</SelectItem>
                    <SelectItem value="clinic">کلینیک</SelectItem>
                    <SelectItem value="other">سایر</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>تلفن</Label>
                <Input dir="ltr" className="text-left" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
              </div>
            </div>
            {/* person-only fields */}
            {form.type === 'doctor' && (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label>عنوان حرفه‌ای</Label>
                  <Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="مثلاً دکتر" />
                </div>
                <div className="space-y-1">
                  <Label>تخصص</Label>
                  <Input value={form.specialty} onChange={(e) => setForm({ ...form, specialty: e.target.value })} placeholder="مثلاً قلب" />
                </div>
              </div>
            )}
            {/* clinic-only field */}
            {form.type === 'clinic' && (
              <div className="space-y-1">
                <Label>مسئول خرید</Label>
                <Input value={form.managerName} onChange={(e) => setForm({ ...form, managerName: e.target.value })} />
              </div>
            )}
            <div className="space-y-1">
              <Label>تلفن دوم</Label>
              <Input dir="ltr" className="text-left" value={form.phone2} onChange={(e) => setForm({ ...form, phone2: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label>آدرس</Label>
              <Input value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} />
            </div>
            <div className="grid grid-cols-2 gap-3">
              {/* package 8 — offline searchable city picker ((city, province) pair) */}
              <div className="space-y-1">
                <Label>شهر</Label>
                <CityPicker city={form.city} province={form.province} onChange={onCityChange} />
              </div>
              <div className="space-y-1">
                <Label>منطقه</Label>
                <Input value={form.district} onChange={(e) => setForm({ ...form, district: e.target.value })} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>کد پستی</Label>
                <Input dir="ltr" className="text-left" value={form.postalCode} onChange={(e) => setForm({ ...form, postalCode: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label>شعاع (متر)</Label>
                <Input dir="ltr" className="text-left" type="number" value={form.radius} onChange={(e) => setForm({ ...form, radius: parseInt(e.target.value || '150', 10) })} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>عرض (lat)</Label>
                <Input dir="ltr" className="text-left" type="number" step="any" value={form.lat} onChange={(e) => setForm({ ...form, lat: parseFloat(e.target.value) })} />
              </div>
              <div className="space-y-1">
                <Label>طول (lng)</Label>
                <Input dir="ltr" className="text-left" type="number" step="any" value={form.lng} onChange={(e) => setForm({ ...form, lng: parseFloat(e.target.value) })} />
              </div>
            </div>
            {/* Phase 5 (geo) — structured neighborhood/street pickers.
                Rendered ONLY when the customer's city has structured data
                (مشهد today). Empty = not sent; a pick is an EXPLICIT admin
                choice → geoStatus 'complete' (never blocks assignment). */}
            {geoCity && form.city === geoCity && (
              <div className="space-y-2 rounded-md border border-dashed p-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-muted-foreground">جغرافیای ساختاریافته (محله / خیابان)</span>
                  <Button type="button" variant="ghost" size="sm"
                    onClick={async () => {
                      setGeoHint(null)
                      try {
                        const r = await fetch('/api/panel/geo/resolve?city=' + encodeURIComponent(form.city) + '&lat=' + form.lat + '&lng=' + form.lng, { cache: 'no-store' })
                        const j = await r.json()
                        if (j.ok && j.hits?.length) {
                          const best = j.hits[0]
                          setGeoHint('نزدیک‌ترین محله از مختصات نقشه: «' + best.name + '» — حدود ' + best.distanceM.toLocaleString('fa-IR') + ' متر (تقریب)')
                          if (best.id) setForm((f) => ({ ...f, geoNeighborhoodId: best.id }))
                        } else {
                          setGeoHint('در شعاع تشخیص این مختصات محله‌ای پیدا نشد — دستی انتخاب کنید')
                        }
                      } catch { setGeoHint('تشخیص خودکار ممکن نشد') }
                    }}>
                    <MapPin className="ml-1 h-3.5 w-3.5" /> تشخیص از موقعیت نقشه
                  </Button>
                </div>
                {geoHint && <div className="text-[11px] text-muted-foreground bg-muted/50 rounded p-1.5">{geoHint}</div>}
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label>محله</Label>
                    <Select value={form.geoNeighborhoodId || '__none'} onValueChange={(v) => setForm((f) => ({ ...f, geoNeighborhoodId: v === '__none' ? '' : v }))}>
                      <SelectTrigger><SelectValue placeholder="انتخاب نشده" /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none">انتخاب نشده</SelectItem>
                        {geoHoods.map((h) => (
                          <SelectItem key={h.id} value={h.id}>{h.zone ? h.zone + ' — ' + h.name : h.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label>خیابان</Label>
                    <Select value={form.geoStreetId || '__none'} onValueChange={(v) => setForm((f) => ({ ...f, geoStreetId: v === '__none' ? '' : v }))}>
                      <SelectTrigger><SelectValue placeholder="انتخاب نشده" /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__none">انتخاب نشده</SelectItem>
                        {geoStreets.map((st) => (
                          <SelectItem key={st.id} value={st.id}>{st.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              </div>
            )}
            <div className="space-y-1">
              <Label>یادداشت‌های مشتری</Label>
              <Input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="یادداشت عمومی پروندهٔ مشتری" />
            </div>
            {/* edit-only: logical deactivate (history NEVER touched) */}
            {editing && (
              <label className="flex items-center gap-2 rounded-lg border bg-muted/40 p-2.5 text-sm">
                <Checkbox
                  checked={form.active}
                  onCheckedChange={(v) => setForm({ ...form, active: v === true })}
                />
                <span>
                  مشتری فعال است
                  <span className="block text-xs text-muted-foreground">
                    غیرفعال‌سازی فقط نمایش را محدود می‌کند — سوابق بازدید، خرید و فایل‌های صوتی همیشه محفوظ می‌مانند
                  </span>
                </span>
              </label>
            )}
            {creating && form.city && (
              <p className="text-[11px] leading-4 text-muted-foreground">
                مختصات فعلی تقریبی مرکز «{form.city}» است — برای دقت، روی نقشه کلیک کنید.
              </p>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={enterPickMode}
            >
              <MapPin className="h-4 w-4 text-primary" />
              انتخاب موقعیت با کلیک روی نقشه
            </Button>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => (setEditing(null), setCreating(false))}>
              انصراف
            </Button>
            <Button className="bg-primary hover:bg-primary/90" onClick={() => save()} disabled={saving}>
              {saving ? 'در حال ذخیره…' : 'ذخیره'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
