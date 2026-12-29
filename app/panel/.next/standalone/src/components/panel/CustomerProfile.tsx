'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent } from '@/components/ui/card'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  Briefcase, Building2, CalendarCheck, Camera, DoorOpen, FileText, Image as ImageIcon, Link2, MapPin, Package,
  Pencil, Phone, RefreshCw, Stethoscope, Trash2, Unlink, UserRound, X,
} from 'lucide-react'
import AudioPlayer from './AudioPlayer'
import HolooKardexDialog from './HolooKardexDialog'
import CustomerSearchPicker, { type PickedCustomer } from './CustomerSearchPicker'
import type { Customer, Employee } from '@/lib/types'
import { faDate, faDateTime, faTime } from '@/lib/realtime'

/**
 * Customer 360 (phase 1) — the admin's complete customer profile.
 *
 * Structure (mission §6.2, reference design):
 *   header   — identity, type, status, contact, city/district, reps, map
 *   summary  — total purchase · order count · last purchase · last visit
 *   tabs     — اطلاعات پایه | پزشکان/کلینیک‌ها | سوابق خرید | تاریخچه ویزیت | یادداشت‌ها
 *
 * Everything renders REAL data with explicit empty states:
 *  * purchases carry their SOURCE (manual/holoo) — until the future Holoo
 *    adapter writes rows, the tab shows the honest «اتصال برقرار نشده» note;
 *  * visits come from real Visit/Checkin rows (notes, edit-history badges,
 *    per-file voice players through the EXISTING token-authenticated route);
 *  * links are the typed physician↔clinic many-to-many, managed here.
 */

interface PurchaseItem { id: string; productName: string; productCode?: string | null; brand?: string | null; qty: number; unitPrice: number; total: number; discount?: number | null }
interface Purchase {
  id: string; source: string; externalId?: string | null; invoiceNo?: string | null
  date: string; paymentStatus?: string | null; discount?: number | null; notes?: string | null
  items: PurchaseItem[]
}
interface LinkRow {
  id: string; note?: string | null; active?: boolean; createdAt: string
  counterpart: { id: string; name: string; type: string; city?: string | null; phone?: string | null; active?: boolean }
}
interface VisitRow {
  id: string; startAt: string; endAt?: string | null; open: boolean; deviationMin?: number | null
  employee: { id: string; name: string }
  checkin?: {
    id: string; note?: string | null; createdAt: string
    _count?: { noteVersions: number }
    voiceFiles?: { id: string; path: string }[]
    photos?: { id: string; path: string; mime: string }[]
  } | null
  checkout?: {
    id: string; note?: string | null; createdAt: string
    _count?: { noteVersions: number }
    voiceFiles?: { id: string; path: string }[]
    photos?: { id: string; path: string; mime: string }[]
  } | null
  plannedVisit?: { id: string; scheduledAt: string; priority: string; status: string } | null
}
interface ProfileData {
  ok: boolean
  customer: Customer & {
    lastName?: string | null; title?: string | null; specialty?: string | null
    managerName?: string | null; phone2?: string | null; district?: string | null
    postalCode?: string | null; notes?: string | null; active?: boolean; erpCode?: string | null
    _count?: { checkins: number; visits: number; plannedVisits: number; purchases: number }
  }
  links: { physicians: LinkRow[]; clinics: LinkRow[] }
  purchaseSummary: {
    total: number; last30: number; last90: number; last365: number
    orderCount: number; avgOrder: number | null; lastPurchaseAt: string | null; maxOrder: number | null
  }
  purchases: Purchase[]
  visits: VisitRow[]
  purchaseSourceNote: string
  // ── Holoo integration (phase 1): the accounting mirror (null when the
  // customer is not linked — explicit empty state, never fabricated)
  erpAccount?: {
    erpCode: string; code: string | null; name: string
    mandeh: number; credit: number; active: boolean
    bedSarfasl?: string | null; besSarfasl?: string | null
    city: string | null; ostan: string | null; syncedAt: string
  } | null
  erpPayments?: Array<{ code: string | null; name: string | null; price: number; date: string; mandeh: number | null }>
}

const fa = (n: number) => n.toLocaleString('fa-IR')
const typeFa = (t: string) => t === 'doctor' ? 'پزشک' : t === 'pharmacy' ? 'داروخانه' : t === 'clinic' ? 'کلینیک' : 'سایر'
const paymentFa = (p?: string | null) => p === 'paid' ? 'پرداخت‌شده' : p === 'unpaid' ? 'پرداخت‌نشده' : p === 'partial' ? 'پرداخت جزئی' : null
const purchaseNet = (p: Purchase) => p.items.reduce((s, it) => s + (it.total || 0), 0) - (p.discount || 0)

function visitDurationMin(v: VisitRow): number | null {
  if (!v.endAt) return null
  const ms = new Date(v.endAt).getTime() - new Date(v.startAt).getTime()
  return ms > 0 ? Math.round(ms / 60000) : null
}

export default function CustomerProfile({
  customerId, onClose, onEdit, onPickOnMap,
}: {
  customerId: string
  onClose: () => void
  onEdit?: (c: ProfileData['customer']) => void
  onPickOnMap?: (c: ProfileData['customer']) => void
}) {
  const [data, setData] = useState<ProfileData | null>(null)
  const [loading, setLoading] = useState(true)
  const [period, setPeriod] = useState<'all' | '365' | '90' | '30'>('all')
  // link dialog state
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkNote, setLinkNote] = useState('')
  const [linkTarget, setLinkTarget] = useState<string>('')
  // Phase 15.7 audit §1.4/1.5 — the candidate source is the SHARED AJAX
  // search picker (server-side type filter + pagination + search), NOT
  // the old full-list fetch of GET /api/customers (the whole table).
  const [linkPick, setLinkPick] = useState<PickedCustomer | null>(null)
  const [linkBusy, setLinkBusy] = useState(false)
  // Phase 15.2 — the live Kardex statement dialog
  const [kardexOpen, setKardexOpen] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch(`/api/customers/${customerId}/profile`, { cache: 'no-store' })
      const d = await res.json()
      if (d.ok) setData(d)
    } finally {
      setLoading(false)
    }
  }, [customerId])

  useEffect(() => { load() }, [load])

  async function createLink() {
    if (!linkTarget || !data) return
    setLinkBusy(true)
    try {
      const isClinic = data.customer.type === 'clinic'
      const body = isClinic
        ? { clinicId: data.customer.id, physicianId: linkTarget, note: linkNote }
        : { clinicId: linkTarget, physicianId: data.customer.id, note: linkNote }
      const res = await fetch('/api/customer-links', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const d = await res.json().catch(() => null)
      if (res.ok && d?.ok) {
        setLinkOpen(false); setLinkNote(''); setLinkTarget(''); setLinkPick(null)
        await load()
      } else {
        alert(d?.error || 'خطا در ایجاد ارتباط')
      }
    } finally {
      setLinkBusy(false)
    }
  }

  async function removeLink(id: string) {
    if (!confirm('این ارتباط حذف شود؟ (سوابق بازدید و خرید هر دو طرف دست‌نخورده می‌مانند)')) return
    const res = await fetch(`/api/customer-links/${id}`, { method: 'DELETE' })
    if (res.ok) await load()
  }

  const filteredPurchases = useMemo(() => {
    if (!data) return []
    if (period === 'all') return data.purchases
    const cutoff = Date.now() - Number(period) * 24 * 3600 * 1000
    return data.purchases.filter((p) => new Date(p.date).getTime() >= cutoff)
  }, [data, period])

  if (loading && !data) {
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    )
  }
  if (!data?.ok || !data.customer) {
    return (
      <div className="flex h-64 flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        پرونده بارگذاری نشد
        <Button variant="outline" size="sm" onClick={load}><RefreshCw className="h-4 w-4" /> تلاش دوباره</Button>
      </div>
    )
  }

  const c = data.customer
  const isClinic = c.type === 'clinic'
  const fullName = [c.name, c.lastName].filter(Boolean).join(' ')
  const summary = data.purchaseSummary
  const repNames = (c.assignments ?? []).map((a) => a.employee.name)
  const lastVisitAt = data.visits[0]?.startAt ?? null

  return (
    <div className="space-y-4">
      {/* ── profile header ── */}
      <Card className="border/60 overflow-hidden">
        <div className="h-1.5 bg-gradient-to-l from-primary via-brand2 to-primary/40" />
        <CardContent className="p-4 sm:p-5">
          <div className="flex flex-wrap items-start gap-4">
            <div className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl text-xl font-black text-white ${isClinic ? 'bg-gradient-to-br from-primary to-brand2' : 'bg-gradient-to-br from-brand2 to-chart-5'}`}>
              {fullName.slice(0, 2)}
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-extrabold leading-tight">{fullName}</h2>
                <Badge variant="secondary">{typeFa(c.type)}</Badge>
                {c.active === false && <Badge variant="destructive">غیرفعال</Badge>}
                {(!c.assignments || c.assignments.length === 0) && <Badge className="bg-warning/15 text-warning">بدون تخصیص</Badge>}
              </div>
              <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                {c.title && <span>{c.title}{c.specialty ? ` — ${c.specialty}` : ''}</span>}
                {c.phone && <span className="flex items-center gap-1"><Phone className="h-3 w-3" /><span className="num" dir="ltr">{c.phone}</span></span>}
                {c.phone2 && <span className="flex items-center gap-1"><Phone className="h-3 w-3" /><span className="num" dir="ltr">{c.phone2}</span></span>}
                {c.managerName && <span>مسئول خرید: {c.managerName}</span>}
                {(c.city || c.district) && (
                  <span className="flex items-center gap-1"><MapPin className="h-3 w-3" />{[c.city, c.district].filter(Boolean).join('، ')}</span>
                )}
                {repNames.length > 0 && <span>مدرپ: {repNames.join('، ')}</span>}
              </div>
              {c.address && <p className="mt-1 text-xs text-muted-foreground">{c.address}</p>}
            </div>
            <div className="flex shrink-0 flex-wrap gap-1.5">
              {onPickOnMap && (
                <Button variant="outline" size="sm" onClick={() => onPickOnMap(c)}>
                  <MapPin className="h-4 w-4 text-primary" /> موقعیت
                </Button>
              )}
              {onEdit && (
                <Button variant="outline" size="sm" onClick={() => onEdit(c)}>
                  <Pencil className="h-4 w-4 text-primary" /> ویرایش
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={load} disabled={loading}>
                <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* ── summary cards (REAL aggregates; explicit empties) ── */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          { label: 'مجموع خرید', value: summary.orderCount ? fa(Math.round(summary.total)) : '—', icon: Package, chip: 'primary' },
          { label: 'تعداد سفارش', value: fa(summary.orderCount), icon: Briefcase, chip: 'brand2' },
          { label: 'آخرین خرید', value: summary.lastPurchaseAt ? faDate(summary.lastPurchaseAt) : '—', icon: CalendarCheck, chip: 'chart-4' },
          { label: 'آخرین ویزیت', value: lastVisitAt ? faDateTime(lastVisitAt) : '—', icon: DoorOpen, chip: 'success' },
        ].map((s) => (
          <Card key={s.label} className="border/60">
            <CardContent className="p-4">
              <span className="icon-chip" style={{ ['--chip' as string]: `var(--${s.chip})` }}>
                <s.icon className="h-5 w-5" />
              </span>
              <p className="mt-2.5 truncate text-lg font-extrabold leading-none">{s.value}</p>
              <p className="mt-1 text-xs text-muted-foreground">{s.label}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* ── tabs ── */}
      <Tabs defaultValue="info" dir="rtl">
        <TabsList className="flex w-full flex-wrap justify-start gap-1 h-auto bg-muted/60 p-1">
          <TabsTrigger value="info" className="rounded-lg data-[state=active]:bg-card data-[state=active]:shadow-sm">اطلاعات پایه</TabsTrigger>
          <TabsTrigger value="links" className="rounded-lg data-[state=active]:bg-card data-[state=active]:shadow-sm">
            {isClinic ? 'پزشکان این کلینیک' : 'کلینیک‌های این پزشک'}
            {(isClinic ? data.links.physicians : data.links.clinics).length > 0 && (
              <span className="mr-1 rounded-full bg-primary/15 px-1.5 text-[10px] text-primary">
                {fa((isClinic ? data.links.physicians : data.links.clinics).length)}
              </span>
            )}
          </TabsTrigger>
          <TabsTrigger value="purchases" className="rounded-lg data-[state=active]:bg-card data-[state=active]:shadow-sm">سوابق خرید</TabsTrigger>
          <TabsTrigger value="visits" className="rounded-lg data-[state=active]:bg-card data-[state=active]:shadow-sm">
            تاریخچه ویزیت
            {data.visits.length > 0 && (
              <span className="mr-1 rounded-full bg-primary/15 px-1.5 text-[10px] text-primary">{fa(data.visits.length)}</span>
            )}
          </TabsTrigger>
          <TabsTrigger value="notes" className="rounded-lg data-[state=active]:bg-card data-[state=active]:shadow-sm">یادداشت‌ها</TabsTrigger>
        </TabsList>

        {/* tab: basic info */}
        <TabsContent value="info" className="mt-3">
          <Card className="border/60">
            <CardContent className="p-4">
              <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
                {[
                  ['نام', c.name],
                  ['نام خانوادگی', c.lastName],
                  ['نوع مشتری', typeFa(c.type)],
                  ['عنوان حرفه‌ای', c.title],
                  ['تخصص', c.specialty],
                  ['مسئول خرید', c.managerName],
                  ['تلفن اصلی', c.phone],
                  ['تلفن دوم', c.phone2],
                  ['استان', c.province],
                  ['شهر', c.city],
                  ['منطقه', c.district],
                  ['کد پستی', c.postalCode],
                  ['آدرس', c.address],
                  ['شعاع جغرافیایی', c.radius ? `${fa(c.radius)} متر` : null],
                ].filter(([, v]) => v !== null && v !== undefined && String(v).length > 0).map(([k, v]) => (
                  <div key={String(k)}>
                    <dt className="text-[11px] text-muted-foreground">{k}</dt>
                    <dd className="mt-0.5 break-words text-sm font-medium">{String(v)}</dd>
                  </div>
                ))}
                <div>
                  <dt className="text-[11px] text-muted-foreground">تاریخ ثبت</dt>
                  <dd className="mt-0.5 text-sm font-medium">{faDateTime(c.createdAt)}</dd>
                </div>
                <div>
                  <dt className="text-[11px] text-muted-foreground">آخرین به‌روزرسانی (LWW)</dt>
                  <dd className="mt-0.5 text-sm font-medium">{faDateTime(c.updatedAt)}</dd>
                </div>
              </dl>
            </CardContent>
          </Card>
        </TabsContent>

        {/* tab: links (physician ↔ clinic many-to-many) */}
        <TabsContent value="links" className="mt-3">
          <Card className="border/60">
            <CardContent className="p-4">
              <div className="mb-3 flex items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">
                  {isClinic ? 'پزشک‌هایی که در این کلینیک فعالیت می‌کنند' : 'کلینیک‌هایی که این پزشک در آن‌ها فعالیت می‌کند'}
                  {' — '}یک پزشک می‌تواند در چند کلینیک و یک کلینیک چند پزشک داشته باشد.
                </p>
                <Button size="sm" className="bg-primary hover:bg-primary/90" onClick={() => setLinkOpen(true)}>
                  <Link2 className="h-4 w-4" /> {isClinic ? 'افزودن پزشک' : 'افزودن کلینیک'}
                </Button>
              </div>
              <ScrollArea className="max-h-72 rounded-lg">
                <div className="divide-y mp-scroll">
                  {(isClinic ? data.links.physicians : data.links.clinics).length === 0 && (
                    <p className="p-6 text-center text-sm text-muted-foreground">
                      {isClinic ? 'هنوز پزشکی به این کلینیک متصل نشده است' : 'هنوز کلینیکی برای این پزشک ثبت نشده است'}
                    </p>
                  )}
                  {(isClinic ? data.links.physicians : data.links.clinics).map((l) => (
                    <div key={l.id} className="flex items-center gap-3 p-3">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-brand2/15 text-brand2">
                        {isClinic ? <Stethoscope className="h-4 w-4" /> : <Building2 className="h-4 w-4" />}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">{l.counterpart.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {typeFa(l.counterpart.type)}
                          {l.counterpart.city ? ` — ${l.counterpart.city}` : ''}
                          {l.note ? ` — ${l.note}` : ''}
                        </p>
                      </div>
                      {l.counterpart.active === false && <Badge variant="secondary">غیرفعال</Badge>}
                      <Button variant="ghost" size="icon" className="h-8 w-8 text-destructive hover:text-destructive" title="حذف ارتباط" onClick={() => removeLink(l.id)}>
                        <Unlink className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              </ScrollArea>
            </CardContent>
          </Card>
        </TabsContent>

        {/* tab: purchases */}
        <TabsContent value="purchases" className="mt-3 space-y-3">
          {/* honest provenance banner — mission §4.3 */}
          <div className="rounded-xl border border-dashed bg-muted/40 px-4 py-2.5 text-xs text-muted-foreground">
            <Package className="ml-1 inline h-3.5 w-3.5" />
            {data.purchaseSourceNote} — منبع هر رکورد کنار آن نمایش داده می‌شود.
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            {[
              ['مجموع کل', summary.total], ['۳۰ روز اخیر', summary.last30],
              ['۹۰ روز اخیر', summary.last90], ['یک سال اخیر', summary.last365],
            ].map(([k, v]) => (
              <Card key={String(k)} className="border/60">
                <CardContent className="p-3">
                  <p className="num text-base font-extrabold leading-none">
                    {summary.orderCount ? fa(Math.round(Number(v))) : '—'}
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">{String(k)}</p>
                </CardContent>
              </Card>
            ))}
            <Card className="border/60">
              <CardContent className="p-3">
                <p className="num text-base font-extrabold leading-none">
                  {summary.avgOrder !== null ? fa(Math.round(summary.avgOrder)) : '—'}
                </p>
                <p className="mt-1 text-[11px] text-muted-foreground">میانگین هر سفارش</p>
              </CardContent>
            </Card>
          </div>

          {/* ── Holoo integration (phase 1): the accounting mirror — balance,
              credit and the latest payments from the synced Holoo data.
              Explicit empty state when the customer is not linked. ── */}
          {data.erpAccount ? (
            <Card className="border/60">
              <CardContent className="space-y-2 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-bold">اطلاعات مالی هلو</span>
                  <Badge variant="outline">کد هلو: <span className="num" dir="ltr">{data.erpAccount.code ?? data.erpAccount.erpCode}</span></Badge>
                  {(data.erpAccount.bedSarfasl ?? data.erpAccount.besSarfasl) && (
                    <Badge variant="outline" title={data.erpAccount.bedSarfasl ? 'سرفصل بدهکار' : 'سرفصل بستانکار'}>
                      سرفصل: <span className="num" dir="ltr">{data.erpAccount.bedSarfasl ?? data.erpAccount.besSarfasl}</span>
                    </Badge>
                  )}
                  {!data.erpAccount.active && <Badge variant="secondary">غیرفعال در هلو</Badge>}
                  <span className="mr-auto text-[11px] text-muted-foreground">همگام‌سازی: {faDateTime(data.erpAccount.syncedAt)}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="outline" className="h-7" onClick={() => setKardexOpen(true)}>
                    <FileText className="ml-1 size-3" />
                    صورت‌حساب زندهٔ هلو (کاردکس)
                  </Button>
                  <span className="text-[11px] text-muted-foreground">ماندهٔ لحظه‌ای و گردش کامل از سرویس هلو</span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="rounded-lg border p-2.5">
                    <p className={`num text-base font-extrabold ${data.erpAccount.mandeh > 0 ? 'text-destructive' : 'text-success'}`}>
                      {fa(Math.round(data.erpAccount.mandeh))}
                    </p>
                    <p className="text-[11px] text-muted-foreground">مانده حساب (هلو)</p>
                  </div>
                  <div className="rounded-lg border p-2.5">
                    <p className="num text-base font-extrabold">{fa(Math.round(data.erpAccount.credit))}</p>
                    <p className="text-[11px] text-muted-foreground">اعتبار (هلو)</p>
                  </div>
                </div>
                {(data.erpPayments?.length ?? 0) > 0 && (
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-muted-foreground">آخرین پرداخت‌ها (از هلو):</p>
                    <div className="max-h-40 space-y-1 overflow-y-auto">
                      {data.erpPayments!.slice(0, 10).map((p, i) => (
                        <div key={`${p.code ?? i}-${i}`} className="flex items-center gap-2 rounded-md bg-muted/50 px-2 py-1 text-xs">
                          <span>{faDate(p.date)}</span>
                          {p.name && <span className="text-muted-foreground">{p.name}</span>}
                          <span className="num mr-auto font-bold">{fa(Math.round(p.price))}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>
          ) : (
            <p className="rounded-lg border border-dashed p-2.5 text-center text-xs text-muted-foreground">
              این مشتری هنوز به هلو متصل نشده است — پس از فعال‌سازی سینک هلو، اطلاعات مالی اینجا نمایش داده می‌شود.
            </p>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            {([['all', 'همه'], ['365', 'یک سال'], ['90', '۹۰ روز'], ['30', '۳۰ روز']] as const).map(([k, label]) => (
              <button
                key={k}
                onClick={() => setPeriod(k)}
                className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                  period === k ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground hover:bg-muted'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {filteredPurchases.length === 0 ? (
            <Card className="border/60">
              <CardContent className="flex flex-col items-center gap-2 p-8 text-center text-sm text-muted-foreground">
                <Package className="h-8 w-8 opacity-30" />
                {data.purchases.length === 0
                  ? 'هنوز خریدی برای این مشتری ثبت نشده است'
                  : 'در این بازه زمانی خریدی ثبت نشده است'}
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-2">
              {filteredPurchases.map((p) => (
                <Card key={p.id} className="border/60">
                  <CardContent className="p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="icon-chip" style={{ ['--chip' as string]: 'var(--chart-4)' }}>
                        <Package className="h-4 w-4" />
                      </span>
                      <span className="text-sm font-bold">{faDate(p.date)}</span>
                      {p.invoiceNo && <Badge variant="secondary">فاکتور <span className="num" dir="ltr">{p.invoiceNo}</span></Badge>}
                      {paymentFa(p.paymentStatus) && (
                        <Badge className={p.paymentStatus === 'paid' ? 'bg-success/15 text-success' : p.paymentStatus === 'unpaid' ? 'bg-destructive/15 text-destructive' : 'bg-warning/15 text-warning'}>
                          {paymentFa(p.paymentStatus)}
                        </Badge>
                      )}
                      <Badge variant="outline">{p.source === 'holoo' ? 'هلو' : 'دستی'}</Badge>
                      <span className="num mr-auto text-sm font-extrabold">{fa(Math.round(purchaseNet(p)))}</span>
                    </div>
                    {(p.notes || p.discount) && (
                      <p className="mt-1.5 text-xs text-muted-foreground">
                        {p.notes}
                        {p.discount ? `${p.notes ? ' — ' : ''}تخفیف فاکتور: ${fa(p.discount)}` : ''}
                      </p>
                    )}
                    {p.items.length > 0 && (
                      <div className="mt-2 overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="border-b text-muted-foreground">
                              <th className="py-1.5 pr-2 text-right font-medium">محصول</th>
                              <th className="py-1.5 text-right font-medium">کد</th>
                              <th className="py-1.5 text-right font-medium">برند</th>
                              <th className="py-1.5 text-right font-medium">تعداد</th>
                              <th className="py-1.5 text-right font-medium">قیمت واحد</th>
                              <th className="py-1.5 text-right font-medium">مبلغ کل</th>
                            </tr>
                          </thead>
                          <tbody>
                            {p.items.map((it) => (
                              <tr key={it.id} className="border-b last:border-0">
                                <td className="py-1.5 pr-2 font-medium">{it.productName}</td>
                                <td className="py-1.5" dir="ltr">{it.productCode || '—'}</td>
                                <td className="py-1.5">{it.brand || '—'}</td>
                                <td className="num py-1.5">{fa(it.qty)}</td>
                                <td className="num py-1.5">{fa(it.unitPrice)}</td>
                                <td className="num py-1.5 font-bold">{fa(it.total)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </TabsContent>

        {/* tab: visit history (REAL visits, newest first) */}
        <TabsContent value="visits" className="mt-3">
          <Card className="border/60">
            <CardContent className="p-0">
              <ScrollArea className="max-h-[60vh] rounded-lg">
                <div className="divide-y mp-scroll">
                  {data.visits.length === 0 && (
                    <p className="p-8 text-center text-sm text-muted-foreground">هنوز ویزیتی برای این مشتری ثبت نشده است</p>
                  )}
                  {data.visits.map((v) => {
                    const dur = visitDurationMin(v)
                    const notes = [v.checkin?.note, v.checkout?.note].filter(Boolean)
                    const voices = [
                      ...(v.checkin?.voiceFiles ?? []).map((f) => ({ f, when: v.checkin!.createdAt })),
                      ...(v.checkout?.voiceFiles ?? []).map((f) => ({ f, when: v.checkout!.createdAt })),
                    ]
                    const photos = [
                      ...(v.checkin?.photos ?? []).map((f) => ({ f, when: v.checkin!.createdAt })),
                      ...(v.checkout?.photos ?? []).map((f) => ({ f, when: v.checkout!.createdAt })),
                    ]
                    const edited = (v.checkin?._count?.noteVersions ?? 0) + (v.checkout?._count?.noteVersions ?? 0) > 0
                    return (
                      <div key={v.id} className="p-4">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="icon-chip" style={{ ['--chip' as string]: 'var(--success)' }}>
                            <DoorOpen className="h-4 w-4" />
                          </span>
                          <span className="text-sm font-bold">{faDate(v.startAt)}</span>
                          <span className="text-xs text-muted-foreground">
                            {faTime(v.startAt)}{v.endAt ? ` تا ${faTime(v.endAt)}` : ''}
                          </span>
                          <Badge variant="secondary">{v.employee.name}</Badge>
                          {v.open
                            ? <Badge className="bg-success/15 text-success">در جریان</Badge>
                            : dur !== null && <Badge variant="secondary">{fa(dur)} دقیقه</Badge>}
                          {v.plannedVisit && <Badge variant="outline">برنامه‌دار</Badge>}
                          {v.deviationMin != null && (
                            <Badge variant="outline" className={v.deviationMin > 0 ? 'border-warning/50 text-warning' : ''}>
                              {v.deviationMin > 0 ? `${fa(v.deviationMin)} دقیقه تأخیر` : `${fa(Math.abs(v.deviationMin))} دقیقه زودتر`}
                            </Badge>
                          )}
                        </div>
                        {notes.length > 0 && (
                          <div className="mt-2 space-y-1 text-sm">
                            {notes.map((n, i) => (
                              <p key={i} className="whitespace-pre-wrap text-foreground/90">
                                {n}
                                {edited && <span className="mr-1.5 align-middle text-[10px] text-muted-foreground">(ویرایش‌شده)</span>}
                              </p>
                            ))}
                          </div>
                        )}
                        {voices.length > 0 && (
                          <div className="mt-2 space-y-1.5">
                            {voices.map(({ f }) => (
                              <AudioPlayer key={f.id} src={`/api/media/${f.path}`} tid={`cp-${f.id}`} />
                            ))}
                          </div>
                        )}
                        {photos.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {photos.map(({ f }) => (
                              <a
                                key={f.id}
                                href={`/api/media/${f.path}`}
                                target="_blank"
                                rel="noreferrer"
                                title="تصویر چک‌این/چک‌اوت — کلیک برای اندازهٔ کامل"
                              >
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img
                                  src={`/api/media/${f.path}`}
                                  alt="تصویر رویداد"
                                  className="h-20 w-20 rounded-lg border object-cover"
                                  data-testid={`visit-photo-${f.id}`}
                                />
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </ScrollArea>
            </CardContent>
          </Card>
        </TabsContent>

        {/* tab: notes */}
        <TabsContent value="notes" className="mt-3">
          {/* mission part 3 (dev.11) — the ACTIVITY section: quick notes +
              the image gallery live HERE (no need to enter the edit form);
              the legacy static profile-note stays below it. */}
          <CustomerActivitySection customerId={customerId} />
          <Card className="border/60">
            <CardContent className="p-4">
              <p className="mb-1 text-xs font-medium text-muted-foreground">یادداشت مشخصات (فرم ویرایش)</p>
              {c.notes ? (
                <p className="whitespace-pre-wrap text-sm leading-6">{c.notes}</p>
              ) : (
                <p className="p-4 text-center text-sm text-muted-foreground">
                  یادداشتی در مشخصات ثبت نشده — از «ویرایش» می‌توانید اضافه کنید
                </p>
              )}
              {onEdit && (
                <Button variant="outline" size="sm" className="mt-3" onClick={() => onEdit(c)}>
                  <Pencil className="h-4 w-4 text-primary" /> ویرایش مشخصات
                </Button>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* link dialog */}
      <Dialog open={linkOpen} onOpenChange={(o) => !o && setLinkOpen(false)}>
        <DialogContent dir="rtl" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{isClinic ? 'افزودن پزشک به این کلینیک' : 'اتصال این پزشک به کلینیک'}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="space-y-1">
              <Label>{isClinic ? 'پزشک' : 'کلینیک'}</Label>
              {/* Phase 15.7 audit — the SHARED AJAX search picker replaces the
                  old full-list <select> (GET /api/customers fetched the whole
                  table). Server-side type filter + pagination + search; the
                  delivered pick carries the REAL customer id. */}
              <CustomerSearchPicker
                compact
                selected={linkPick}
                onPick={(c) => {
                  setLinkPick(c)
                  setLinkTarget(c?.id ?? '')
                }}
                extraQuery={`type=${isClinic ? 'doctor' : 'clinic'}`}
                placeholder={isClinic ? 'جستجوی پزشک…' : 'جستجوی کلینیک…'}
              />
            </div>
            <div className="space-y-1">
              <Label>توضیح ارتباط (اختیاری)</Label>
              <Input value={linkNote} onChange={(e) => setLinkNote(e.target.value)} placeholder="مثلاً: شنبه‌ها و دوشنبه‌ها" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setLinkOpen(false)}>انصراف</Button>
            <Button className="bg-primary hover:bg-primary/90" onClick={createLink} disabled={linkBusy || !linkTarget}>
              {linkBusy ? 'در حال ذخیره…' : 'ایجاد ارتباط'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Phase 15.2 — the live Holoo Kardex statement dialog */}
      <HolooKardexDialog
        customerId={customerId}
        open={kardexOpen}
        onClose={() => setKardexOpen(false)}
      />
    </div>
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// CustomerActivitySection (mission part 3, dev.11) — the quick notes + the
// image gallery of a customer profile. Everything a rep needs to record
// about a customer WITHOUT opening the edit form: a lightweight note
// composer (author + timestamp + edit/delete), and the gallery (upload
// with optional caption, grid, full-size view, delete). All through the
// activity APIs (/api/customers/[id]/notes + /api/customers/[id]/images)
// — the SAME rows the Android app writes and reads (one source).
// ─────────────────────────────────────────────────────────────────────────────

interface ActivityNote {
  id: string
  body: string
  authorType: string
  authorName: string | null
  editedAt: string | null
  editedBy: string | null
  createdAt: string
}

interface ActivityImage {
  id: string
  url: string
  caption: string | null
  size: number | null
  authorName: string | null
  createdAt: string
}

function CustomerActivitySection({ customerId }: { customerId: string }) {
  const [notes, setNotes] = useState<ActivityNote[]>([])
  const [images, setImages] = useState<ActivityImage[]>([])
  const [nText, setNText] = useState('')
  const [nBusy, setNBusy] = useState(false)
  const [nError, setNError] = useState<string | null>(null)
  const [imgBusy, setImgBusy] = useState(false)
  const [imgError, setImgError] = useState<string | null>(null)
  const [viewImage, setViewImage] = useState<ActivityImage | null>(null)
  const [editId, setEditId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const fileRef = useRef<HTMLInputElement | null>(null)

  const load = useCallback(async () => {
    try {
      const [n, i] = await Promise.all([
        fetch(`/api/customers/${customerId}/notes`, { cache: 'no-store' }).then((r) => r.json()),
        fetch(`/api/customers/${customerId}/images`, { cache: 'no-store' }).then((r) => r.json()),
      ])
      if (n.ok) setNotes(n.notes ?? [])
      if (i.ok) setImages(i.images ?? [])
    } catch { /* the section shows its own empty state */ }
  }, [customerId])

  useEffect(() => { load() }, [load])

  async function addNote() {
    const body = nText.trim()
    if (!body || nBusy) return
    setNBusy(true); setNError(null)
    try {
      const res = await fetch(`/api/customers/${customerId}/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      })
      const d = await res.json().catch(() => null)
      if (res.ok && d?.ok) { setNText(''); await load() }
      else setNError(d?.error ?? 'خطا در ثبت یادداشت')
    } catch { setNError('خطا در ارتباط') } finally { setNBusy(false) }
  }

  async function saveEdit(id: string) {
    const body = editText.trim()
    if (!body) return
    try {
      const res = await fetch(`/api/notes/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      })
      const d = await res.json().catch(() => null)
      if (res.ok && d?.ok) { setEditId(null); setEditText(''); await load() }
      else setNError(d?.error ?? 'خطا در ویرایش')
    } catch { setNError('خطا در ارتباط') }
  }

  async function delNote(id: string) {
    if (!confirm('این یادداشت حذف شود؟')) return
    try {
      const res = await fetch(`/api/notes/${id}`, { method: 'DELETE' })
      if (res.ok) await load()
    } catch { setNError('خطا در ارتباط') }
  }

  async function uploadImages(files: FileList | null) {
    if (!files?.length || imgBusy) return
    setImgBusy(true); setImgError(null)
    try {
      for (const f of Array.from(files)) {
        const fd = new FormData()
        fd.append('image', f)
        const res = await fetch(`/api/customers/${customerId}/images`, { method: 'POST', body: fd })
        const d = await res.json().catch(() => null)
        if (!(res.ok && d?.ok)) { setImgError(d?.error ?? `خطا در ارسال «${f.name}»`); break }
      }
      await load()
    } catch { setImgError('خطا در ارتباط هنگام ارسال تصویر') } finally {
      setImgBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  async function delImage(id: string) {
    if (!confirm('این تصویر حذف شود؟')) return
    try {
      const res = await fetch(`/api/images/${id}`, { method: 'DELETE' })
      if (res.ok) await load()
    } catch { setImgError('خطا در ارتباط') }
  }

  return (
    <Card className="mb-3 border/60">
      <CardContent className="p-4">
        {/* ── quick note composer ── */}
        <p className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
          <FileText className="h-4 w-4 text-primary" /> یادداشت سریع
        </p>
        <textarea
          value={editId ? editText : nText}
          onChange={(e) => (editId ? setEditText(e.target.value) : setNText(e.target.value))}
          placeholder="یادداشت جدید دربارهٔ این مشتری… (نویسنده و زمان ثبت خودکار ذخیره می‌شود)"
          className="min-h-16 w-full rounded-md border border-input bg-transparent p-2 text-sm leading-6"
          dir="rtl"
        />
        {nError && <p className="mt-1 text-xs text-red-700 dark:text-red-400">{nError}</p>}
        <div className="mt-2 flex items-center gap-2">
          {editId ? (
            <>
              <Button size="sm" className="bg-primary hover:bg-primary/90" disabled={nBusy || !editText.trim()} onClick={() => saveEdit(editId)}>ذخیرهٔ ویرایش</Button>
              <Button size="sm" variant="outline" onClick={() => { setEditId(null); setEditText('') }}>انصراف</Button>
            </>
          ) : (
            <Button size="sm" className="bg-primary hover:bg-primary/90" disabled={nBusy || !nText.trim()} onClick={addNote}>
              {nBusy ? 'در حال ثبت…' : 'ثبت یادداشت جدید'}
            </Button>
          )}
        </div>

        {/* ── notes history (newest first) ── */}
        <div className="mt-3 space-y-2">
          {notes.length === 0 && (
            <p className="py-2 text-center text-xs text-muted-foreground">هنوز یادداشتی ثبت نشده است</p>
          )}
          {notes.map((n) => (
            <div key={n.id} className="rounded-lg border bg-muted/30 p-2.5">
              {editId === n.id ? (
                <textarea
                  value={editText}
                  onChange={(e) => setEditText(e.target.value)}
                  className="min-h-16 w-full rounded-md border border-input bg-transparent p-2 text-sm leading-6"
                  dir="rtl"
                />
              ) : (
                <p className="whitespace-pre-wrap text-sm leading-6">{n.body}</p>
              )}
              <div className="mt-1.5 flex items-center justify-between gap-2">
                <span className="text-[10px] text-muted-foreground">
                  {n.authorName ?? '—'} · {faDateTime(n.createdAt)}
                  {n.editedAt ? ` (ویرایش ${faDateTime(n.editedAt)}${n.editedBy ? ` توسط ${n.editedBy}` : ''})` : ''}
                </span>
                {editId !== n.id && (
                  <span className="flex items-center gap-1">
                    <button type="button" className="rounded p-1 text-muted-foreground hover:text-primary" title="ویرایش"
                      onClick={() => { setEditId(n.id); setEditText(n.body) }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button type="button" className="rounded p-1 text-muted-foreground hover:text-destructive" title="حذف"
                      onClick={() => delNote(n.id)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>

        {/* ── the gallery ── */}
        <div className="mt-4 border-t pt-3">
          <div className="mb-2 flex items-center justify-between">
            <p className="flex items-center gap-1.5 text-sm font-semibold">
              <ImageIcon className="h-4 w-4 text-primary" /> تصاویر پرونده
              {images.length > 0 && (
                <span className="rounded-full bg-primary/15 px-1.5 text-[10px] text-primary">{fa(images.length)}</span>
              )}
            </p>
            <div className="flex items-center gap-2">
              <input
                ref={fileRef}
                type="file"
                accept="image/jpeg,image/png,image/webp,image/heic"
                multiple
                className="hidden"
                onChange={(e) => uploadImages(e.target.files)}
              />
              <Button size="sm" variant="outline" disabled={imgBusy} onClick={() => fileRef.current?.click()}>
                <Camera className="h-4 w-4 text-primary" /> {imgBusy ? 'در حال ارسال…' : 'افزودن تصویر'}
              </Button>
            </div>
          </div>
          {imgError && <p className="mb-2 text-xs text-red-700 dark:text-red-400">{imgError}</p>}
          {images.length === 0 ? (
            <p className="py-3 text-center text-xs text-muted-foreground">
              تصویری ثبت نشده — «افزودن تصویر» تصویر‌های جدید را با تاریخ و نویسنده ثبت می‌کند
            </p>
          ) : (
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-5">
              {images.map((im) => (
                <div key={im.id} className="group relative overflow-hidden rounded-lg border bg-muted/40">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={im.url}
                    alt={im.caption ?? 'تصویر پروندهٔ مشتری'}
                    className="h-24 w-full cursor-pointer object-cover"
                    onClick={() => setViewImage(im)}
                  />
                  <button
                    type="button"
                    className="absolute left-1 top-1 rounded bg-background/80 p-1 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:text-destructive"
                    title="حذف تصویر"
                    onClick={() => delImage(im.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                  <div className="px-1 py-0.5">
                    <p className="truncate text-[9px] leading-3 text-muted-foreground">
                      {im.caption || faDate(im.createdAt)}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* ── full-size image view ── */}
        {viewImage && (
          <div
            className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/80 p-4"
            onClick={() => setViewImage(null)}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={viewImage.url} alt={viewImage.caption ?? ''} className="max-h-[75vh] max-w-full rounded-lg object-contain" />
            <p className="mt-2 text-xs text-white/80" dir="rtl">
              {viewImage.caption ? `${viewImage.caption} · ` : ''}
              {viewImage.authorName ? `${viewImage.authorName} · ` : ''}
              {faDateTime(viewImage.createdAt)}
            </p>
            <div className="mt-2 flex gap-2">
              <a
                href={viewImage.url}
                download
                className="rounded-md border border-white/30 px-3 py-1.5 text-xs text-white hover:bg-white/10"
                onClick={(e) => e.stopPropagation()}
              >
                دانلود
              </a>
              <button type="button" className="rounded-md border border-white/30 px-3 py-1.5 text-xs text-white hover:bg-white/10">
                بستن
              </button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
