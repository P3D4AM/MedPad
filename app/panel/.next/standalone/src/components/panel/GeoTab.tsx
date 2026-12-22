'use client'

/**
 * Phase 5 (geo / فاز پنج) — the panel's «جغرافیا و محلات» tab.
 *
 * Four surfaces, one tab (all admin session, all real data):
 *  1. خلاصه — zone/neighborhood/street counts + «ثبت موقت» (geo
 *     incomplete) and unassigned counters.
 *  2. در انتظار تکمیل — the «نیازمند تکمیل اطلاعات جغرافیایی» worklist:
 *     every customer with geoStatus='incomplete'. The completion dialog
 *     preselects the nearest neighborhood from the customer's own map
 *     coordinates («تشخیص خودکار از مختصات» — labeled an APPROXIMATION),
 *     the admin confirms neighborhood + street, and the save lifts the
 *     assignment gate (PUT /api/customers/[id]).
 *  3. گزارش‌های جغرافیایی — customers per zone/neighborhood, unassigned,
 *     per-rep workload & density, and 30-day coverage comparison.
 *  4. مرور دادهٔ جغرافیایی — the zone→neighborhood tree with per-node
 *     customer counts and provenance (source + date on every node), plus
 *     add-neighborhood/add-street with server-side dedup (normalized
 *     names — «کوي سلمان» can never become a second node).
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useToast } from '@/hooks/use-toast'
import {
  AlertTriangle, CheckCircle2, ChevronDown, ChevronLeft, Loader2, MapPin, Plus,
} from 'lucide-react'

interface GeoHood {
  id: string; name: string; zoneId: string | null
  lat: number | null; lng: number | null
  source: string | null; sourceDate: string | null
  customerCount: number; incompleteCount: number; unassignedCount: number
}
interface GeoZone {
  id: string; name: string; code: string | null
  source: string | null; sourceDate: string | null
  neighborhoods: GeoHood[]
}
interface GeoTree {
  ok: true
  city: { id: string; name: string; code: string | null; source: string | null; sourceDate: string | null } | null
  zones: GeoZone[]
  cityLess: GeoHood[]
  streets: { id: string; name: string; code: string | null; source: string | null; sourceDate: string | null }[]
  totals: { total: number; incomplete: number; unassigned: number; neighborhoods: number; streets: number } | null
}
interface ReportZone {
  id: string | null; name: string; code: string | null
  total: number; assigned: number; unassigned: number; incomplete: number
  coverage: number | null
  neighborhoods: { id: string; name: string; total: number; assigned: number; unassigned: number; incomplete: number; coverage: number | null }[]
}
interface GeoReport {
  ok: true
  city: { id: string; name: string } | null
  zones: ReportZone[]
  unassigned: { id: string; name: string; neighborhood: string | null; zone: string | null; geoStatus: string | null }[]
  workload: { id: string; name: string; username: string; customers: number; zones: number; neighborhoods: number; density: number | null }[]
  streets: { id: string; name: string; count: number }[]
}
interface CustomerRowLite {
  id: string; name: string; type: string; city: string | null
  lat: number; lng: number
  geoNeighborhoodId: string | null; geoStreetId: string | null
  geoStatus: string | null; geoSource: string | null
}

export default function GeoTab({ refreshKey, onNavigate }: { refreshKey: number; onNavigate?: (k: string) => void }) {
  const { toast } = useToast()
  const [tree, setTree] = useState<GeoTree | null>(null)
  const [report, setReport] = useState<GeoReport | null>(null)
  const [customers, setCustomers] = useState<CustomerRowLite[]>([])
  const [busy, setBusy] = useState(false)
  const [expandedZone, setExpandedZone] = useState<string | null>(null)
  // completion dialog state
  const [completing, setCompleting] = useState<CustomerRowLite | null>(null)
  const [pickZone, setPickZone] = useState('')
  const [pickHood, setPickHood] = useState('')
  const [pickStreet, setPickStreet] = useState('')
  const [autoHint, setAutoHint] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // add-node dialog state
  const [adding, setAdding] = useState<{ type: 'neighborhood' | 'street'; parentId: string; parentName: string } | null>(null)
  const [newName, setNewName] = useState('')
  const [view, setView] = useState<'reports' | 'browse'>('reports')

  const load = useCallback(async () => {
    setBusy(true)
    try {
      const [t, r, c] = await Promise.all([
        fetch('/api/panel/geo/tree?city=' + encodeURIComponent('مشهد'), { cache: 'no-store' }),
        fetch('/api/panel/geo/report?city=' + encodeURIComponent('مشهد'), { cache: 'no-store' }),
        fetch('/api/customers', { cache: 'no-store' }),
      ])
      if (t.ok) setTree((await t.json()) as GeoTree)
      if (r.ok) setReport((await r.json()) as GeoReport)
      if (c.ok) {
        const j = (await c.json()) as { customers: CustomerRowLite[] }
        setCustomers(j.customers ?? [])
      }
    } catch {
      toast({ title: 'خطا در دریافت دادهٔ جغرافیایی' })
    } finally {
      setBusy(false)
    }
  }, [toast])

  useEffect(() => { void load() }, [load, refreshKey])

  const incomplete = useMemo(
    () => customers.filter((c) => c.geoStatus === 'incomplete'),
    [customers],
  )
  const allHoods = useMemo(() => {
    if (!tree) return [] as GeoHood[]
    return [...tree.zones.flatMap((z) => z.neighborhoods), ...tree.cityLess]
  }, [tree])

  /** open the completion dialog; preselect the nearest neighborhood from the customer's own coordinates */
  const openComplete = useCallback(async (c: CustomerRowLite) => {
    setCompleting(c)
    setPickHood(c.geoNeighborhoodId ?? '')
    setPickStreet(c.geoStreetId ?? '')
    setAutoHint(null)
    const hood = allHoods.find((h) => h.id === c.geoNeighborhoodId)
    setPickZone(hood?.zoneId ?? '')
    if (c.lat && c.lng) {
      try {
        const res = await fetch(
          `/api/panel/geo/resolve?city=${encodeURIComponent('مشهد')}&lat=${c.lat}&lng=${c.lng}`,
          { cache: 'no-store' },
        )
        if (res.ok) {
          const j = (await res.json()) as { hits: { id: string; name: string; zoneName: string | null; distanceM: number }[] }
          if (j.hits?.length) {
            const best = j.hits[0]
            setAutoHint(`نزدیک‌ترین محله از مختصات نقشه: «${best.name}»${best.zoneName ? ` (${best.zoneName})` : ''} — حدود ${best.distanceM.toLocaleString('fa-IR')} متر (تقریب نقطهٔ نزدیک، نه مرز رسمی)`)
            if (!c.geoNeighborhoodId) {
              const h = allHoods.find((x) => x.id === best.id)
              if (h) { setPickHood(h.id); setPickZone(h.zoneId ?? '') }
            }
          } else {
            setAutoHint('هیچ محله‌ای در شعاع تشخیص این مختصات پیدا نشد — محله را دستی انتخاب کنید')
          }
        }
      } catch { /* hint is best-effort */ }
    }
  }, [allHoods])

  const saveComplete = useCallback(async () => {
    if (!completing) return
    if (!pickHood) { toast({ title: 'انتخاب محله برای تکمیل لازم است' }); return }
    setSaving(true)
    try {
      const res = await fetch(`/api/customers/${completing.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ geoNeighborhoodId: pickHood, geoStreetId: pickStreet === '__none' ? null : (pickStreet || null) }),
      })
      const j = (await res.json()) as { ok: boolean; error?: string }
      if (!res.ok || !j.ok) {
        toast({ title: 'خطا در تکمیل', description: j.error ?? String(res.status) })
        return
      }
      toast({ title: `اطلاعات جغرافیایی «${completing.name}» تکمیل شد — تخصیص نهایی آزاد شد` })
      setCompleting(null)
      void load()
    } finally {
      setSaving(false)
    }
  }, [completing, pickHood, pickStreet, toast, load])

  const saveNode = useCallback(async () => {
    if (!adding) return
    if (!newName.trim()) { toast({ title: 'نام را وارد کنید' }); return }
    setSaving(true)
    try {
      const res = await fetch('/api/panel/geo/nodes', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: adding.type, parentId: adding.parentId, name: newName.trim() }),
      })
      const j = (await res.json()) as { ok: boolean; error?: string }
      if (!res.ok || !j.ok) {
        toast({ title: 'ثبت نشد', description: j.error ?? String(res.status) })
        return
      }
      toast({ title: `«${newName.trim()}» ثبت شد` })
      setAdding(null); setNewName('')
      void load()
    } finally {
      setSaving(false)
    }
  }, [adding, newName, toast, load])

  const hoodsOfZone = useMemo(() => {
    const m = new Map<string, GeoHood[]>()
    for (const z of tree?.zones ?? []) m.set(z.id, z.neighborhoods)
    return m
  }, [tree])

  const cityStreets = tree?.streets ?? []

  if (busy && !tree) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground p-8">
        <Loader2 className="h-4 w-4 animate-spin" /> در حال دریافت دادهٔ جغرافیایی…
      </div>
    )
  }
  if (tree && !tree.city) {
    return (
      <Card><CardContent className="p-6 text-sm text-muted-foreground">
        دادهٔ جغرافیایی ساختاریافته‌ای برای هیچ شهری ثبت نشده است.
      </CardContent></Card>
    )
  }

  return (
    <div className="space-y-4">
      {/* ── summary ── */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Card><CardContent className="p-4">
          <div className="text-xs text-muted-foreground">محدوده‌های شهری</div>
          <div className="text-2xl font-bold">{(tree?.zones.length ?? 0).toLocaleString('fa-IR')}</div>
          <div className="text-[11px] text-muted-foreground">مرزبندی ۱۳گانه + ثامن</div>
        </CardContent></Card>
        <Card><CardContent className="p-4">
          <div className="text-xs text-muted-foreground">محله‌ها</div>
          <div className="text-2xl font-bold">{(tree?.totals?.neighborhoods ?? 0).toLocaleString('fa-IR')}</div>
          <div className="text-[11px] text-muted-foreground">با مختصات: {allHoods.filter((h) => h.lat != null).length.toLocaleString('fa-IR')}</div>
        </CardContent></Card>
        <Card><CardContent className="p-4">
          <div className="text-xs text-muted-foreground">خیابان‌های اصلی</div>
          <div className="text-2xl font-bold">{(tree?.totals?.streets ?? 0).toLocaleString('fa-IR')}</div>
        </CardContent></Card>
        <Card><CardContent className="p-4">
          <div className="text-xs text-muted-foreground">ثبت موقت (ناقص)</div>
          <div className="text-2xl font-bold text-amber-600 dark:text-amber-400">{incomplete.length.toLocaleString('fa-IR')}</div>
          <div className="text-[11px] text-muted-foreground">در انتظار تکمیل → تخصیص قفل</div>
        </CardContent></Card>
        <Card><CardContent className="p-4">
          <div className="text-xs text-muted-foreground">تخصیص‌نیافتهٔ مشهد</div>
          <div className="text-2xl font-bold">{(report?.zones.reduce((s, z) => s + z.unassigned, 0) ?? 0).toLocaleString('fa-IR')}</div>
        </CardContent></Card>
      </div>

      {/* ── worklist: در انتظار تکمیل ── */}
      <Card>
        <CardHeader className="pb-2"><CardTitle className="flex items-center gap-2 text-base">
          <AlertTriangle className="h-4 w-4 text-amber-500" />
          در انتظار تکمیل اطلاعات جغرافیایی
          <Badge variant="secondary">{incomplete.length.toLocaleString('fa-IR')}</Badge>
        </CardTitle></CardHeader>
        <CardContent>
          {incomplete.length === 0 ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <CheckCircle2 className="h-4 w-4 text-green-600" /> موردی در انتظار تکمیل نیست.
            </div>
          ) : (
            <Table>
              <TableHeader><TableRow>
                <TableHead>مشتری</TableHead><TableHead>محلهٔ تشخیص‌داده‌شده</TableHead>
                <TableHead>منبع</TableHead><TableHead></TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {incomplete.slice(0, 50).map((c) => {
                  const hood = allHoods.find((h) => h.id === c.geoNeighborhoodId)
                  const zone = hood ? (tree?.zones.find((z) => z.id === hood.zoneId)?.name ?? null) : null
                  return (
                    <TableRow key={c.id}>
                      <TableCell className="font-medium">{c.name}</TableCell>
                      <TableCell>
                        {hood ? `${hood.name}${zone ? ` — ${zone}` : ''}` : <span className="text-muted-foreground">بدون تشخیص (خارج از شعاع یا بدون مختصات)</span>}
                      </TableCell>
                      <TableCell>
                        <Badge variant={c.geoSource === 'auto' ? 'outline' : 'secondary'}>
                          {c.geoSource === 'auto' ? 'تشخیص خودکار از مختصات' : '—'}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-left">
                        <Button size="sm" variant="outline" onClick={() => void openComplete(c)}>
                          <MapPin className="ml-1 h-3.5 w-3.5" /> تکمیل
                        </Button>
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* view switch */}
      <div className="flex gap-2">
        <Button size="sm" variant={view === 'reports' ? 'default' : 'outline'} onClick={() => setView('reports')}>گزارش‌های جغرافیایی</Button>
        <Button size="sm" variant={view === 'browse' ? 'default' : 'outline'} onClick={() => setView('browse')}>مرور دادهٔ جغرافیایی</Button>
        <Button size="sm" variant="ghost" onClick={() => void load()} disabled={busy}>
          <Loader2 className={`ml-1 h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} /> تازه‌سازی
        </Button>
      </div>

      {view === 'reports' && report && (
        <>
          {/* per-zone report */}
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-base">
              مشتریان به تفکیک محدوده (مقایسهٔ پوشش ۳۰ روزه)
            </CardTitle></CardHeader>
            <CardContent>
              <Table>
                <TableHeader><TableRow>
                  <TableHead>محدوده</TableHead><TableHead className="text-center">مشتریان</TableHead>
                  <TableHead className="text-center">تخصیص‌یافته</TableHead><TableHead className="text-center">تخصیص‌نیافته</TableHead>
                  <TableHead className="text-center">ثبت موقت</TableHead><TableHead className="text-center">پوشش ۳۰ روزه</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {report.zones.map((z) => (
                    <TableRow key={z.id ?? 'none'}>
                      <TableCell className="font-medium">
                        {z.name}
                        {z.id && (
                          <Button variant="ghost" size="sm" className="mr-1 h-6 px-1.5"
                            onClick={() => { setExpandedZone(expandedZone === z.id ? null : z.id); setView('browse') }}>
                            <ChevronLeft className="h-3.5 w-3.5" /> محله‌ها
                          </Button>
                        )}
                      </TableCell>
                      <TableCell className="text-center">{z.total.toLocaleString('fa-IR')}</TableCell>
                      <TableCell className="text-center">{z.assigned.toLocaleString('fa-IR')}</TableCell>
                      <TableCell className="text-center">{z.unassigned.toLocaleString('fa-IR')}</TableCell>
                      <TableCell className="text-center">{z.incomplete > 0 ? <span className="text-amber-600 dark:text-amber-400 font-bold">{z.incomplete.toLocaleString('fa-IR')}</span> : '۰'}</TableCell>
                      <TableCell className="text-center">{z.coverage == null ? '—' : `${z.coverage.toLocaleString('fa-IR')}٪`}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          {/* workload */}
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-base">
              بار کاری و تراکم مدرپ‌ها در مشهد
            </CardTitle></CardHeader>
            <CardContent>
              {report.workload.length === 0 ? (
                <div className="text-sm text-muted-foreground">هنوز تخصیصی در مشهد ثبت نشده است.</div>
              ) : (
                <Table>
                  <TableHeader><TableRow>
                    <TableHead>مدرپ</TableHead><TableHead className="text-center">مشتریان مشهد</TableHead>
                    <TableHead className="text-center">محدوده‌ها</TableHead><TableHead className="text-center">محله‌ها</TableHead>
                    <TableHead className="text-center">تراکم (مشتری/محدوده)</TableHead>
                  </TableRow></TableHeader>
                  <TableBody>
                    {report.workload.map((w) => (
                      <TableRow key={w.id}>
                        <TableCell className="font-medium">{w.name}</TableCell>
                        <TableCell className="text-center">{w.customers.toLocaleString('fa-IR')}</TableCell>
                        <TableCell className="text-center">{w.zones.toLocaleString('fa-IR')}</TableCell>
                        <TableCell className="text-center">{w.neighborhoods.toLocaleString('fa-IR')}</TableCell>
                        <TableCell className="text-center">{w.density == null ? '—' : w.density.toLocaleString('fa-IR')}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          {/* unassigned */}
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-base">
              تخصیص‌نیافته‌ها به تفکیک محله
              <Badge variant="secondary" className="mr-2">{report.unassigned.length.toLocaleString('fa-IR')}</Badge>
            </CardTitle></CardHeader>
            <CardContent>
              {report.unassigned.length === 0 ? (
                <div className="text-sm text-muted-foreground">همهٔ مشتریان مشهد تخصیص دارند.</div>
              ) : (
                <div className="max-h-72 overflow-auto">
                  <Table>
                    <TableHeader><TableRow>
                      <TableHead>مشتری</TableHead><TableHead>محله</TableHead><TableHead>محدوده</TableHead>
                    </TableRow></TableHeader>
                    <TableBody>
                      {report.unassigned.map((u) => (
                        <TableRow key={u.id}>
                          <TableCell className="font-medium">{u.name}</TableCell>
                          <TableCell>{u.neighborhood ?? <span className="text-muted-foreground">—</span>}</TableCell>
                          <TableCell>{u.zone ?? <span className="text-muted-foreground">—</span>}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
              {onNavigate && (
                <Button variant="outline" size="sm" className="mt-3" onClick={() => onNavigate('customers')}>
                  مدیریت تخصیص‌ها در تب مشتریان
                </Button>
              )}
            </CardContent>
          </Card>

          {/* street report */}
          {report.streets.length > 0 && (
            <Card>
              <CardHeader className="pb-2"><CardTitle className="text-base">
                مشتریان به تفکیک خیابان (خیابان‌های دارای مشتری)
              </CardTitle></CardHeader>
              <CardContent>
                <div className="max-h-60 overflow-auto">
                  <Table>
                    <TableHeader><TableRow>
                      <TableHead>خیابان</TableHead><TableHead className="text-center">مشتریان</TableHead>
                    </TableRow></TableHeader>
                    <TableBody>
                      {report.streets.map((s) => (
                        <TableRow key={s.id}>
                          <TableCell className="font-medium">{s.name}</TableCell>
                          <TableCell className="text-center">{s.count.toLocaleString('fa-IR')}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </CardContent>
            </Card>
          )}
        </>
      )}

      {view === 'browse' && tree && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">دادهٔ ساختاریافتهٔ جغرافیای مشهد</CardTitle>
            <p className="text-xs text-muted-foreground mt-1">
              منبع هر گره درج شده (مصوبه مرزبندی ۱۳گانهٔ شورای شهر مشهد + دادهٔ OpenStreetMap با تاریخ استخراج) — مختصات محله‌ها «مرکز تقریبی» است، نه مرز رسمی.
            </p>
          </CardHeader>
          <CardContent className="space-y-2">
            {tree.zones.map((z) => {
              const open = expandedZone === z.id
              const totalCustomers = z.neighborhoods.reduce((s, h) => s + h.customerCount, 0)
              return (
                <div key={z.id} className="rounded-lg border">
                  <button
                    className="flex w-full items-center gap-2 p-3 text-right"
                    onClick={() => setExpandedZone(open ? null : z.id)}
                  >
                    <ChevronDown className={`h-4 w-4 transition-transform ${open ? '' : '-rotate-90'}`} />
                    <span className="font-medium">{z.name}</span>
                    <Badge variant="secondary">{z.neighborhoods.length.toLocaleString('fa-IR')} محله</Badge>
                    {totalCustomers > 0 && <Badge>{totalCustomers.toLocaleString('fa-IR')} مشتری</Badge>}
                    <span className="mr-auto text-[11px] text-muted-foreground">{z.code}</span>
                  </button>
                  {open && (
                    <div className="border-t px-3 pb-3">
                      <div className="max-h-80 overflow-auto pt-2">
                        <Table>
                          <TableHeader><TableRow>
                            <TableHead>محله</TableHead><TableHead className="text-center">مشتریان</TableHead>
                            <TableHead className="text-center">ناقص</TableHead><TableHead className="text-center">تخصیص‌نیافته</TableHead>
                            <TableHead>مختصات</TableHead><TableHead>منبع</TableHead>
                          </TableRow></TableHeader>
                          <TableBody>
                            {z.neighborhoods.map((h) => (
                              <TableRow key={h.id}>
                                <TableCell className="font-medium">{h.name}</TableCell>
                                <TableCell className="text-center">{h.customerCount.toLocaleString('fa-IR')}</TableCell>
                                <TableCell className="text-center">{h.incompleteCount > 0 ? <span className="text-amber-600 dark:text-amber-400">{h.incompleteCount.toLocaleString('fa-IR')}</span> : '—'}</TableCell>
                                <TableCell className="text-center">{h.unassignedCount > 0 ? h.unassignedCount.toLocaleString('fa-IR') : '—'}</TableCell>
                                <TableCell className="text-[11px] text-muted-foreground">{h.lat != null ? `${h.lat.toFixed(3)}، ${h.lng?.toFixed(3)}` : '—'}</TableCell>
                                <TableCell className="max-w-56 truncate text-[11px] text-muted-foreground" title={h.source ?? ''}>{h.source ?? '—'}</TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                      <Button variant="outline" size="sm" className="mt-2"
                        onClick={() => { setAdding({ type: 'neighborhood', parentId: z.id, parentName: z.name }); setNewName('') }}>
                        <Plus className="ml-1 h-3.5 w-3.5" /> افزودن محله به {z.name}
                      </Button>
                    </div>
                  )}
                </div>
              )
            })}
            {/* zone-less neighborhoods */}
            {tree.cityLess.length > 0 && (
              <div className="rounded-lg border border-dashed">
                <div className="flex items-center gap-2 p-3">
                  <span className="font-medium">بدون محدوده (فقط OpenStreetMap)</span>
                  <Badge variant="secondary">{tree.cityLess.length.toLocaleString('fa-IR')} محله</Badge>
                </div>
                <div className="border-t px-3 pb-3 pt-2 text-sm text-muted-foreground">
                  {tree.cityLess.map((h) => h.name).join('، ')}
                </div>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 pt-2">
              <Button variant="outline" size="sm"
                onClick={() => { setAdding({ type: 'neighborhood', parentId: tree.city!.id, parentName: 'شهرداری مشهد (بدون محدوده)' }); setNewName('') }}>
                <Plus className="ml-1 h-3.5 w-3.5" /> افزودن محلهٔ بدون محدوده
              </Button>
              <Button variant="outline" size="sm"
                onClick={() => { setAdding({ type: 'street', parentId: tree.city!.id, parentName: 'خیابان‌های مشهد' }); setNewName('') }}>
                <Plus className="ml-1 h-3.5 w-3.5" /> افزودن خیابان
              </Button>
              <span className="text-xs text-muted-foreground">
                {cityStreets.length.toLocaleString('fa-IR')} خیابان اصلی ثبت شده
              </span>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── completion dialog ── */}
      <Dialog open={!!completing} onOpenChange={(v) => !v && setCompleting(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>تکمیل اطلاعات جغرافیایی — {completing?.name}</DialogTitle>
          </DialogHeader>
          {autoHint && (
            <div className="rounded-md bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900 p-2.5 text-xs leading-5">
              {autoHint}
            </div>
          )}
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label>محدوده</Label>
              <Select value={pickZone} onValueChange={(v) => { setPickZone(v); setPickHood('') }}>
                <SelectTrigger><SelectValue placeholder="انتخاب محدوده" /></SelectTrigger>
                <SelectContent>
                  {(tree?.zones ?? []).map((z) => (
                    <SelectItem key={z.id} value={z.id}>{z.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>محله *</Label>
              <Select value={pickHood} onValueChange={setPickHood}>
                <SelectTrigger><SelectValue placeholder="انتخاب محله" /></SelectTrigger>
                <SelectContent>
                  {(pickZone ? (hoodsOfZone.get(pickZone) ?? []) : allHoods).map((h) => (
                    <SelectItem key={h.id} value={h.id}>{h.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>خیابان (اختیاری)</Label>
              <Select value={pickStreet} onValueChange={setPickStreet}>
                <SelectTrigger><SelectValue placeholder="بدون خیابان" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="__none">بدون خیابان</SelectItem>
                  {cityStreets.map((s) => (
                    <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCompleting(null)}>انصراف</Button>
            <Button onClick={() => void saveComplete()} disabled={saving || !pickHood}>
              {saving && <Loader2 className="ml-1 h-4 w-4 animate-spin" />} تأیید و رفع قفل تخصیص
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── add-node dialog ── */}
      <Dialog open={!!adding} onOpenChange={(v) => !v && setAdding(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              افزودن {adding?.type === 'neighborhood' ? 'محله' : 'خیابان'} — {adding?.parentName}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label>نام</Label>
            <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="نام دقیق و رسمی" />
            <p className="text-[11px] text-muted-foreground">
              نام‌ها هنگام ثبت نرمال‌سازی می‌شوند (ي/ی، ك/ک، فاصله‌ها) — تکراری‌ها با پیام مشخص رد می‌شوند.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAdding(null)}>انصراف</Button>
            <Button onClick={() => void saveNode()} disabled={saving || !newName.trim()}>
              {saving && <Loader2 className="ml-1 h-4 w-4 animate-spin" />} ثبت
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
