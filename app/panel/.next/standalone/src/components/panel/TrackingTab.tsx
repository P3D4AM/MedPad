'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { BatteryCharging, MapPin, Navigation, RefreshCw, Route, ShieldCheck, Signal } from 'lucide-react'
import { useToast } from '@/hooks/use-toast'
import { faDateTime } from '@/lib/realtime'
// Leaflet must stay client-only (window at import time) — RouteMapClient
// is the dynamic ssr:false wrapper, same pattern as MapViewClient
import RouteMap from './RouteMapClient'

/**
 * phase 3 — «وضعیت زندهٔ» tracking tab.
 *
 * Three panels:
 *  1. LIVE STATUS (per marketer): last valid coordinates + record time,
 *     fresh/stale badge (a location older than trackMaxAgeSec is NEVER
 *     shown as live), connection/receipt status, the app's self-reported
 *     permission/service/battery snapshot, ping counts. Polled every 30s.
 *  2. ROUTE HISTORY dialog: tracked route (polyline) + check-in markers
 *     (distinct layer) + last-known marker (distinct) + legend — the three
 *     coordinate kinds stay visually separated by design.
 *  3. TRACKING POLICY form: the six admin settings (enabled, move/still
 *     intervals, motion threshold, stale age, retention) — saved through
 *     the SAME /api/admin/settings route (range-validated server side and
 *     written to the audit log there).
 *
 * Honest-display rules baked into this file:
 *  - intervals are TARGETS: the header says so; the badge column shows
 *    actual receipt times, never promised rates.
 *  - tracking disabled → connection column says «خاموش (سیاست)» instead
 *    of pretending the device is offline.
 */

interface Ping {
  lat: number
  lng: number
  accuracy: number | null
  recordedAt: string
  receivedAt?: string
}

interface TrackStatusRow {
  employeeId: string
  locationPermission: string
  backgroundLocation: string
  serviceRunning: boolean
  batteryUnrestricted: boolean
  appVersion: string | null
  lastReportAt: string
}

interface LiveRow {
  employee: { id: string; username: string; name: string; phone: string | null; active: boolean }
  lastPing: Ping | null
  fresh: boolean
  connection: 'disabled' | 'no-report' | 'sending' | 'stale-report'
  status: TrackStatusRow | null
  last24h: number
  total: number
}

interface Policy {
  enabled: boolean
  maxAgeSec: number
  moveIntervalSec: number
  stillIntervalSec: number
  motionThresholdM: number
  retentionDays: number
}

const PERM_LABEL: Record<string, string> = {
  fine: 'دقیق',
  coarse: 'تقریبی',
  denied: 'ردشده',
  unknown: 'نامشخص',
}
const BG_LABEL: Record<string, string> = {
  granted: 'داده‌شده',
  denied: 'ردشده',
  unavailable: 'ناموجود',
  unknown: 'نامشخص',
}


export default function TrackingTab({ refreshKey }: { refreshKey: number }) {
  const { toast } = useToast()
  const [rows, setRows] = useState<LiveRow[] | null>(null)
  const [policy, setPolicy] = useState<Policy | null>(null)
  const [serverTime, setServerTime] = useState<string>('')
  // policy form state
  const [form, setForm] = useState({
    trackEnabled: '1',
    trackMoveIntervalSec: '45',
    trackStillIntervalSec: '240',
    trackMotionThresholdM: '40',
    trackMaxAgeSec: '900',
    trackRetentionDays: '30',
  })
  const [saving, setSaving] = useState(false)
  const [policyOpen, setPolicyOpen] = useState(false)
  // route dialog state
  const [routeFor, setRouteFor] = useState<LiveRow | null>(null)
  const [routeHours, setRouteHours] = useState('24')
  const [routeData, setRouteData] = useState<{
    points: { lat: number; lng: number; recordedAt: string }[]
    capped: boolean
    checkins: { id: string; kind: string; lat: number | null; lng: number | null; createdAt: string; customer?: { name: string } | null }[]
    lastPing: Ping | null
  } | null>(null)
  const [routeLoading, setRouteLoading] = useState(false)
  const timer = useRef<ReturnType<typeof setInterval> | null>(null)

  const loadStatus = useCallback(() => {
    fetch('/api/panel/tracking', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) {
          setRows(d.rows)
          setPolicy(d.policy)
          setServerTime(d.serverTime)
        }
      })
      .catch(() => {})
  }, [])

  // initial + on refresh + 30s poll («وضعیت اتصال و دریافت داده»)
  useEffect(() => {
    loadStatus()
    if (timer.current) clearInterval(timer.current)
    timer.current = setInterval(loadStatus, 30_000)
    return () => {
      if (timer.current) clearInterval(timer.current)
    }
  }, [refreshKey, loadStatus])

  // open policy form with the CURRENT values (from /api/admin/settings —
  // the same source the save writes to)
  useEffect(() => {
    if (!policyOpen) return
    fetch('/api/admin/settings', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) {
          setForm({
            trackEnabled: String(d.settings.trackEnabled ?? 1),
            trackMoveIntervalSec: String(d.settings.trackMoveIntervalSec ?? 45),
            trackStillIntervalSec: String(d.settings.trackStillIntervalSec ?? 240),
            trackMotionThresholdM: String(d.settings.trackMotionThresholdM ?? 40),
            trackMaxAgeSec: String(d.settings.trackMaxAgeSec ?? 900),
            trackRetentionDays: String(d.settings.trackRetentionDays ?? 30),
          })
        }
      })
      .catch(() => {})
  }, [policyOpen])

  const savePolicy = async () => {
    setSaving(true)
    try {
      const res = await fetch('/api/admin/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          trackEnabled: Number(form.trackEnabled),
          trackMoveIntervalSec: Number(form.trackMoveIntervalSec),
          trackStillIntervalSec: Number(form.trackStillIntervalSec),
          trackMotionThresholdM: Number(form.trackMotionThresholdM),
          trackMaxAgeSec: Number(form.trackMaxAgeSec),
          trackRetentionDays: Number(form.trackRetentionDays),
        }),
      })
      const d = await res.json()
      if (!res.ok || !d.ok) throw new Error(d.error || 'خطا در ذخیرهٔ تنظیمات')
      toast({ title: 'تنظیمات ردیابی ذخیره شد', description: 'تغییرات با به‌روزرسانی بعدی اپ اعمال می‌شود.' })
      setPolicyOpen(false)
      loadStatus()
    } catch (e) {
      toast({ title: 'ذخیره نشد', description: e instanceof Error ? e.message : 'خطای نامشخص', variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }

  // route history fetch (re-runs when the dialog target or range changes)
  useEffect(() => {
    if (!routeFor) return
    setRouteLoading(true)
    setRouteData(null)
    const from = new Date(Date.now() - Number(routeHours) * 3600 * 1000).toISOString()
    fetch(`/api/panel/tracking/history?employeeId=${encodeURIComponent(routeFor.employee.id)}&from=${encodeURIComponent(from)}`, { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok) setRouteData({ points: d.points, capped: d.capped, checkins: d.checkins, lastPing: d.lastPing })
      })
      .catch(() => {})
      .finally(() => setRouteLoading(false))
  }, [routeFor, routeHours])

  const connBadge = (c: LiveRow['connection']) => {
    switch (c) {
      case 'sending': return <Badge className="bg-emerald-100 text-emerald-800 hover:bg-emerald-100">در حال ارسال</Badge>
      case 'stale-report': return <Badge className="bg-warning/15 text-warning hover:bg-warning/15">گزارش نمی‌رسد</Badge>
      case 'disabled': return <Badge className="bg-muted text-muted-foreground hover:bg-muted">خاموش (سیاست)</Badge>
      default: return <Badge className="bg-muted text-muted-foreground hover:bg-muted">بی‌گزارش</Badge>
    }
  }

  return (
    <div className="space-y-4" data-testid="tracking-tab">
      {/* policy summary strip */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Navigation className="h-4 w-4 text-primary" />
            وضعیت زندهٔ ردیابی
          </CardTitle>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setPolicyOpen(true)} data-testid="tracking-policy-btn">
              <ShieldCheck className="ml-1 h-4 w-4" />
              تنظیمات ردیابی
            </Button>
            <Button variant="outline" size="sm" onClick={loadStatus}>
              <RefreshCw className="ml-1 h-4 w-4" />
              به‌روزرسانی
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-2">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {policy ? (
              <>
                <span>وضعیت: {policy.enabled ? <b className="text-emerald-700">فعال</b> : <b className="text-muted-foreground">خاموش</b>}</span>
                <span>هدف هنگام حرکت: هر {policy.moveIntervalSec.toLocaleString('fa-IR')} ثانیه</span>
                <span>هدف هنگام سکون: هر {policy.stillIntervalSec.toLocaleString('fa-IR')} ثانیه</span>
                <span>آستانهٔ تشخیص حرکت: {policy.motionThresholdM.toLocaleString('fa-IR')} متر</span>
                <span>حداکثر عمر موقعیت: {Math.round(policy.maxAgeSec / 60).toLocaleString('fa-IR')} دقیقه</span>
                <span>نگهداری داده: {policy.retentionDays.toLocaleString('fa-IR')} روز</span>
              </>
            ) : (
              <span>…</span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            این زمان‌بندی‌ها هدف اپ هستند، نه تضمین نرخ واقعی GPS — محدودیت‌های اندروید (ذخیرهٔ باتری، Doze) ممکن است فاصله‌ها را بیشتر کند؛ ستون زمان‌ها زمان واقعی دریافت است.
            {serverTime ? ` آخرین به‌روزرسانی: ${faDateTime(serverTime)}` : ''}
          </p>
        </CardContent>
      </Card>

      {/* live table */}
      <Card>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-sm" data-testid="tracking-table">
              <thead>
                <tr className="border-b bg-muted/50 text-right text-xs text-muted-foreground">
                  <th className="p-3 font-medium">بازاریاب</th>
                  <th className="p-3 font-medium">آخرین مختصات معتبر</th>
                  <th className="p-3 font-medium">زمان ثبت</th>
                  <th className="p-3 font-medium">وضعیت موقعیت</th>
                  <th className="p-3 font-medium">وضعیت اتصال</th>
                  <th className="p-3 font-medium">مجوز / سرویس / باتری</th>
                  <th className="p-3 font-medium">۲۴ ساعت</th>
                  <th className="p-3 font-medium">مسیر</th>
                </tr>
              </thead>
              <tbody>
                {(rows ?? []).map((r) => (
                  <tr key={r.employee.id} className="border-b last:border-0">
                    <td className="p-3">
                      <div className="font-medium">
                        {r.employee.name}
                        {!r.employee.active && <Badge className="mr-1 bg-muted text-muted-foreground hover:bg-muted">غیرفعال</Badge>}
                      </div>
                      <div className="text-xs text-muted-foreground">@{r.employee.username}</div>
                    </td>
                    <td className="p-3 font-mono text-xs" data-testid={`coords-${r.employee.id}`}>
                      {r.lastPing
                        ? `${r.lastPing.lat.toFixed(5)}، ${r.lastPing.lng.toFixed(5)}`
                        : <span className="text-muted-foreground">—</span>}
                    </td>
                    <td className="p-3 text-xs">
                      {r.lastPing ? faDateTime(r.lastPing.recordedAt) : <span className="text-muted-foreground">—</span>}
                    </td>
                    <td className="p-3">
                      {r.lastPing ? (
                        r.fresh
                          ? <Badge className="bg-emerald-100 text-emerald-800 hover:bg-emerald-100">تازه</Badge>
                          : <Badge className="bg-slate-200 text-slate-700 hover:bg-slate-200">قدیمی</Badge>
                      ) : (
                        <Badge className="bg-muted text-muted-foreground hover:bg-muted">بدون موقعیت</Badge>
                      )}
                    </td>
                    <td className="p-3">{connBadge(r.connection)}</td>
                    <td className="p-3">
                      <div className="flex flex-wrap gap-1">
                        <Badge variant="outline" title="مجوز موقعیت اپ">
                          <MapPin className="ml-1 h-3 w-3" />
                          {r.status ? PERM_LABEL[r.status.locationPermission] ?? r.status.locationPermission : '—'}
                        </Badge>
                        <Badge variant="outline" title="مجوز موقعیت پس‌زمینه">
                          {r.status ? BG_LABEL[r.status.backgroundLocation] ?? r.status.backgroundLocation : '—'}
                        </Badge>
                        <Badge variant="outline" title="سرویس ردیابی روی گوشی">
                          <Signal className="ml-1 h-3 w-3" />
                          {r.status ? (r.status.serviceRunning ? 'روشن' : 'خاموش') : '—'}
                        </Badge>
                        <Badge variant="outline" title="محدودیت باتری">
                          <BatteryCharging className="ml-1 h-3 w-3" />
                          {r.status ? (r.status.batteryUnrestricted ? 'آزاد' : 'محدود') : '—'}
                        </Badge>
                      </div>
                      {r.status?.appVersion && (
                        <div className="mt-1 text-xs text-muted-foreground">اپ {r.status.appVersion}</div>
                      )}
                    </td>
                    <td className="p-3 text-center">{r.last24h.toLocaleString('fa-IR')}</td>
                    <td className="p-3">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setRouteHours('24')
                          setRouteFor(r)
                        }}
                        data-testid={`route-btn-${r.employee.id}`}
                      >
                        <Route className="ml-1 h-4 w-4" />
                        نمایش مسیر
                      </Button>
                    </td>
                  </tr>
                ))}
                {rows !== null && rows.length === 0 && (
                  <tr>
                    <td colSpan={8} className="p-6 text-center text-muted-foreground">
                      کارمندی ثبت نشده است.
                    </td>
                  </tr>
                )}
                {rows === null && (
                  <tr>
                    <td colSpan={8} className="p-6 text-center text-muted-foreground">
                      در حال دریافت…
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      {/* route history dialog */}
      <Dialog open={!!routeFor} onOpenChange={(o) => !o && setRouteFor(null)}>
        <DialogContent className="max-w-3xl" data-testid="route-dialog">
          <DialogHeader>
            <DialogTitle>مسیر {routeFor?.employee.name}</DialogTitle>
            <DialogDescription>
              مسیر ثبت‌شده، مختصات چک‌این‌ها و آخرین موقعیت — سه لایهٔ مجزا.
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2">
            <Select value={routeHours} onValueChange={setRouteHours}>
              <SelectTrigger className="w-32">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="24">۲۴ ساعت اخیر</SelectItem>
                <SelectItem value="48">۴۸ ساعت اخیر</SelectItem>
                <SelectItem value="168">۷ روز اخیر</SelectItem>
              </SelectContent>
            </Select>
            {routeLoading && <span className="text-xs text-muted-foreground">در حال دریافت…</span>}
            {routeData?.capped && (
              <span className="text-xs text-warning">نمایش به ۲٬۰۰۰ نقطهٔ آخر محدود شد</span>
            )}
            {routeData && routeData.points.length === 0 && !routeLoading && (
              <span className="text-xs text-muted-foreground">در این بازه موقعیتی ثبت نشده است.</span>
            )}
          </div>
          {routeData && <RouteMap points={routeData.points} checkins={routeData.checkins} lastPing={routeData.lastPing} />}
        </DialogContent>
      </Dialog>

      {/* policy form dialog */}
      <Dialog open={policyOpen} onOpenChange={setPolicyOpen}>
        <DialogContent className="max-w-lg" data-testid="tracking-policy-dialog">
          <DialogHeader>
            <DialogTitle>تنظیمات ردیابی</DialogTitle>
            <DialogDescription>
              سیاست ردیابی همهٔ اپ‌ها. اپ آخرین تنظیم معتبر را آفلاین نگه می‌دارد و با اتصال دوباره آن را دریافت می‌کند.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="flex items-center justify-between rounded-lg border p-3">
              <div>
                <Label>ردیابی فعال باشد</Label>
                <p className="text-xs text-muted-foreground">خاموش کردن ردیابی، درخواست موقعیت اپ را متوقف می‌کند (اعلان مجاورت نیز متوقف می‌شود)؛ چک‌این‌ها با موقعیت لحظه‌ای خود کار می‌کنند.</p>
              </div>
              <Switch
                checked={form.trackEnabled === '1'}
                onCheckedChange={(v) => setForm((f) => ({ ...f, trackEnabled: v ? '1' : '0' }))}
                data-testid="track-enabled-switch"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label htmlFor="move">هدف ارسال هنگام حرکت (ثانیه)</Label>
                <Input id="move" inputMode="numeric" value={form.trackMoveIntervalSec}
                  onChange={(e) => setForm((f) => ({ ...f, trackMoveIntervalSec: e.target.value }))} data-testid="track-move-input" />
                <p className="text-xs text-muted-foreground">۱۵ تا ۶۰۰ ثانیه</p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="still">هدف ارسال هنگام سکون (ثانیه)</Label>
                <Input id="still" inputMode="numeric" value={form.trackStillIntervalSec}
                  onChange={(e) => setForm((f) => ({ ...f, trackStillIntervalSec: e.target.value }))} data-testid="track-still-input" />
                <p className="text-xs text-muted-foreground">۶۰ تا ۳۶۰۰ ثانیه</p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="motion">آستانهٔ تشخیص حرکت (متر)</Label>
                <Input id="motion" inputMode="numeric" value={form.trackMotionThresholdM}
                  onChange={(e) => setForm((f) => ({ ...f, trackMotionThresholdM: e.target.value }))} data-testid="track-motion-input" />
                <p className="text-xs text-muted-foreground">۵ تا ۵۰۰ متر</p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="maxage">حداکثر عمر موقعیت (ثانیه)</Label>
                <Input id="maxage" inputMode="numeric" value={form.trackMaxAgeSec}
                  onChange={(e) => setForm((f) => ({ ...f, trackMaxAgeSec: e.target.value }))} data-testid="track-maxage-input" />
                <p className="text-xs text-muted-foreground">۶۰ تا ۲۱٬۶۰۰ ثانیه — قدیمی‌تر از این، موقعیت «قدیمی» نمایش داده می‌شود</p>
              </div>
              <div className="space-y-1 col-span-2">
                <Label htmlFor="retention">مدت نگهداری موقعیت‌های دریافت‌شده (روز)</Label>
                <Input id="retention" inputMode="numeric" value={form.trackRetentionDays}
                  onChange={(e) => setForm((f) => ({ ...f, trackRetentionDays: e.target.value }))} data-testid="track-retention-input" />
                <p className="text-xs text-muted-foreground">۷ تا ۳۶۵ روز — قدیمی‌تر از این، موقعیت‌های دریافت‌شده پاک می‌شوند (دادهٔ ارسال‌نشدهٔ اپ هرگز پاک نمی‌شود)</p>
              </div>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setPolicyOpen(false)}>انصراف</Button>
            <Button onClick={savePolicy} disabled={saving} data-testid="track-save-btn">
              {saving ? 'در حال ذخیره…' : 'ذخیره'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
