'use client'

/**
 * phase 4 — the UNIFIED settings section (11 pre-defined categories).
 *
 * Structure comes from lib/settings-meta.ts (the same module the server
 * re-exports) — a new setting lands in its category by construction.
 *
 * Design rules from the comprehensive instruction, all implemented here:
 *  - «سرور مرجع نهایی است» — every value shown/saved goes through
 *    /api/admin/settings (server-side range validation + audit).
 *  - «تفکیک تنظیمات محلی کاربر از سیاست مدیر» — browser-local settings
 *    (theme, notification permission) render in a visually separate
 *    «تنظیمات این مرورگر» card; they never mix with server policy.
 *  - «تفکیک ذخیره‌شده از اعمال‌شده روی دستگاه» — the tracking category
 *    shows the device-ack summary (how many reporting devices CONFIRMED
 *    they run the saved policy; last ack time) — a save is never implied
 *    to have reached the field.
 *  - «حسابرسی تغییرات مهم» — the change-history list (old → new, time,
 *    actor) with a CONTROLLED ROLLBACK button per numeric change: it
 *    PUTs the old value back through the same validated+audited route.
 *  - «خطاها دیده شوند» — validation errors from the server render in
 *    Persian next to the form; nothing fails silently.
 *  - «حذف آیکون‌های تکراری/بدون کارکرد» — browser-permission control
 *    lives HERE now (explicit user action), not as a stray header icon.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { useToast } from '@/hooks/use-toast'
import { faDateTime } from '@/lib/realtime'
import { SETTINGS_CATEGORIES, SETTING_FIELDS } from '@/lib/settings-meta'
import CityPicker from './CityPicker'
import ThemeToggle from './ThemeToggle'
import type { PanelConfigInfo } from '@/lib/types'
import {
  Bell,
  BellRing,
  CheckCircle2,
  Clock,
  Database,
  DoorOpen,
  FileClock,
  Globe2,
  History,
  Info,
  MapPin,
  Navigation,
  RefreshCw,
  Save,
  ShieldCheck,
  Smartphone,
  TestTube2,
  Trash2,
} from 'lucide-react'

const CATEGORY_ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  general: Info,
  application: Smartphone,
  tracking: Navigation,
  notifications: Bell,
  'customers-geo': MapPin,
  'visit-plan': FileClock,
  assignment: DoorOpen,
  sync: RefreshCw,
  diagnostics: TestTube2,
  security: ShieldCheck,
  retention: Database,
}

interface AdminSettingsPayload {
  ok: boolean
  settings: Record<string, number>
  defaultCity: { city: string; province: string } | null
  deviceAck?: { reporting: number; matched: number; stale: number; lastAckAt: string | null }
  auditHistory?: { id: string; detail: string; actor: string; createdAt: string }[]
  push?: { subscriptions: number; vapidReady: boolean }
}

/** parse «key: old → new» pairs out of an audit detail line */
function parseAuditChanges(detail: string): { key: string; oldV: string; newV: string }[] {
  const out: { key: string; oldV: string; newV: string }[] = []
  const body = detail.replace(/^به‌روزرسانی تنظیمات:?(\s*\(بدون تغییر مقدار\))?:?\s*/, '')
  for (const part of body.split('،')) {
    const m = part.trim().match(/^([A-Za-z0-9_]+):\s*(.+?)\s*→\s*(.+)$/)
    if (m) out.push({ key: m[1], oldV: m[2], newV: m[3] })
  }
  return out
}

export default function SettingsTab({ cfg }: { cfg: PanelConfigInfo }) {
  const { toast } = useToast()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [data, setData] = useState<AdminSettingsPayload | null>(null)
  // editable numeric drafts (string inputs; '' while loading)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [defCity, setDefCity] = useState('')
  const [defProvince, setDefProvince] = useState('')
  // push setup state (browser-local, but coordinated with the server)
  const [pushBusy, setPushBusy] = useState(false)
  const [pushState, setPushState] = useState<'unsupported' | 'insecure' | 'denied' | 'prompt' | 'granted'>('prompt')
  const [pushSubscribed, setPushSubscribed] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const res = await fetch('/api/admin/settings', { cache: 'no-store' })
      if (res.status === 401) {
        setLoadError('نشست منقضی شده است — دوباره وارد شوید.')
        setData(null)
        return
      }
      const j = (await res.json()) as AdminSettingsPayload
      if (!j.ok) throw new Error('failed')
      setData(j)
      const d: Record<string, string> = {}
      for (const [k, v] of Object.entries(j.settings)) d[k] = String(v)
      setDrafts(d)
      setDefCity(j.defaultCity?.city ?? '')
      setDefProvince(j.defaultCity?.province ?? '')
    } catch {
      setLoadError('بارگذاری تنظیمات ناموفق بود.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  // push availability probe (browser capability — local, never server state)
  useEffect(() => {
    const secure = typeof window !== 'undefined' && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')
    const capable = typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
    if (!capable) setPushState('unsupported')
    else if (!secure) setPushState('insecure')
    else setPushState(Notification.permission === 'granted' ? 'granted' : Notification.permission === 'denied' ? 'denied' : 'prompt')
    // existing subscription for THIS browser
    if (capable && secure) {
      navigator.serviceWorker.ready
        .then((reg) => reg.pushManager.getSubscription())
        .then((sub) => setPushSubscribed(!!sub))
        .catch(() => {})
    }
  }, [])

  const dirty = useMemo(() => {
    if (!data) return false
    for (const [k, v] of Object.entries(drafts)) {
      if (String(data.settings[k] ?? '') !== v) return true
    }
    if ((data.defaultCity?.city ?? '') !== defCity) return true
    if ((data.defaultCity?.province ?? '') !== defProvince) return true
    return false
  }, [data, drafts, defCity, defProvince])

  /** PUT an explicit patch (used by BOTH the save button — full patch —
   *  and the controlled rollback — a single key). The server validates,
   *  persists and audits; the response refreshes the local state so the
   *  form never shows stale values after a save. */
  const savePatch = useCallback(
    async (patch: Record<string, unknown>) => {
      if (!data) return
      setSaving(true)
      setSaveError('')
      try {
        const res = await fetch('/api/admin/settings', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        })
        const j = (await res.json()) as AdminSettingsPayload & { error?: string }
        if (!res.ok || !j.ok) {
          setSaveError(j.error || 'ذخیره ناموفق بود.')
          toast({ title: 'خطا در ذخیرهٔ تنظیمات', description: j.error || undefined, variant: 'destructive' })
          return
        }
        setData(j)
        const d: Record<string, string> = {}
        for (const [k, v] of Object.entries(j.settings)) d[k] = String(v)
        setDrafts(d)
        toast({ title: 'تنظیمات ذخیره شد' })
      } catch {
        setSaveError('ارتباط با سرور برقرار نشد.')
      } finally {
        setSaving(false)
      }
    },
    [data, toast],
  )

  const save = useCallback(() => {
    if (!data) return
    const patch: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(drafts)) {
      if (k === 'defaultCity') continue
      patch[k] = v === '' ? null : Number(v)
    }
    patch.defaultCity = defCity ? { city: defCity, province: defProvince } : null
    return savePatch(patch)
  }, [data, drafts, defCity, defProvince, savePatch])

  /** controlled rollback: PUT ONLY the old value of one audited numeric
   *  key — nothing else is touched, and the rollback itself goes through
   *  the same validation + audit (it appears in the history right away). */
  const rollbackKey = useCallback(
    async (key: string, oldV: string) => {
      await savePatch({ [key]: Number(oldV) })
    },
    [savePatch],
  )

  // ── push subscribe / unsubscribe (browser + server) ────────────────
  const urlBase64ToUint8Array = (b64: string): Uint8Array => {
    const padding = '='.repeat((4 - (b64.length % 4)) % 4)
    const base64 = (b64 + padding).replace(/-/g, '+').replace(/_/g, '/')
    const raw = atob(base64)
    const out = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
    return out
  }

  const enablePush = useCallback(async () => {
    setPushBusy(true)
    try {
      const perm = await Notification.requestPermission()
      if (perm !== 'granted') {
        setPushState('denied')
        toast({ title: 'مجوز اعلان داده نشد', description: 'مرکز اعلان درون پنل همچنان کار می‌کند.' })
        return
      }
      setPushState('granted')
      const keyRes = await fetch('/api/push/key', { cache: 'no-store' })
      const keyJ = (await keyRes.json()) as { ok: boolean; publicKey: string | null }
      if (!keyJ.ok || !keyJ.publicKey) {
        toast({ title: 'کلید Push آماده نیست', description: 'سرور را یک بار ری‌استارت کنید و دوباره تلاش کنید.', variant: 'destructive' })
        return
      }
      const reg = await navigator.serviceWorker.register('/sw.js')
      await navigator.serviceWorker.ready
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(keyJ.publicKey) as unknown as BufferSource,
      })
      const jsub = sub.toJSON() as { endpoint?: string; keys?: { p256dh?: string; auth?: string } }
      const res = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint: jsub.endpoint, keys: jsub.keys }),
      })
      if (!res.ok) throw new Error('subscribe failed')
      setPushSubscribed(true)
      toast({ title: 'اعلان‌های Push فعال شد', description: 'حتی با بسته‌بودن مرورگر، اعلان‌های مهم می‌رسند.' })
    } catch {
      toast({ title: 'فعال‌سازی Push ناموفق بود', variant: 'destructive' })
    } finally {
      setPushBusy(false)
    }
  }, [toast])

  const disablePush = useCallback(async () => {
    setPushBusy(true)
    try {
      const reg = await navigator.serviceWorker.ready
      const sub = await reg.pushManager.getSubscription()
      if (sub) {
        const jsub = sub.toJSON() as { endpoint?: string }
        await fetch('/api/push/subscribe', {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: jsub.endpoint }),
        })
        await sub.unsubscribe()
      }
      setPushSubscribed(false)
      toast({ title: 'اعلان Push این مرورگر خاموش شد' })
    } catch {
      toast({ title: 'قطع Push ناموفق بود', variant: 'destructive' })
    } finally {
      setPushBusy(false)
    }
  }, [toast])

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-muted-foreground" data-testid="settings-loading">
        در حال بارگذاری تنظیمات…
      </div>
    )
  }
  if (loadError && !data) {
    return (
      <div className="mx-auto max-w-lg py-16 text-center">
        <p className="mb-4 text-destructive">{loadError}</p>
        <Button variant="outline" onClick={load}>
          تلاش مجدد
        </Button>
      </div>
    )
  }
  if (!data) return null

  const renderField = (key: string) => {
    if (key === 'defaultCity') {
      return (
        <div className="grid gap-2" data-testid="settings-field-defaultCity">
          <Label>شهر پیش‌فرض نقشهٔ اپ</Label>
          <CityPicker city={defCity} province={defProvince} onChange={(c, p) => { setDefCity(c); setDefProvince(p) }} />
          <p className="text-xs text-muted-foreground">
            اگر مدرپ هنوز مشتری‌ای نداشته باشد، نقشهٔ اپ روی این شهر باز می‌شود. خالی = پیش‌فرض تهران.
          </p>
        </div>
      )
    }
    const meta = SETTING_FIELDS[key]
    if (!meta) return null
    if (meta.kind === 'toggle') {
      return (
        <div className="flex items-start justify-between gap-3" data-testid={`settings-field-${key}`}>
          <div className="grid gap-1">
            <Label className="cursor-pointer" htmlFor={`sw-${key}`}>
              {meta.label}
            </Label>
            <p className="text-xs text-muted-foreground">{meta.desc}</p>
          </div>
          <Switch
            id={`sw-${key}`}
            checked={drafts[key] === '1'}
            onCheckedChange={(v) => setDrafts((d) => ({ ...d, [key]: v ? '1' : '0' }))}
          />
        </div>
      )
    }
    return (
      <div className="grid gap-2" data-testid={`settings-field-${key}`}>
        <Label>{meta.label}</Label>
        <div className="flex items-center gap-2">
          <Input
            dir="ltr"
            className="w-32 text-left"
            inputMode="numeric"
            data-testid={`settings-input-${key}`}
            value={drafts[key] ?? ''}
            onChange={(e) => setDrafts((d) => ({ ...d, [key]: e.target.value }))}
          />
          {meta.unit && <span className="text-xs text-muted-foreground">{meta.unit}</span>}
        </div>
        <p className="text-xs text-muted-foreground">
          {meta.desc} {meta.min !== undefined && meta.max !== undefined ? `· مجاز: ${meta.min} تا ${meta.max}` : ''}
        </p>
      </div>
    )
  }

  const ack = data.deviceAck
  const pushInfo = data.push

  return (
    <div className="grid gap-4 lg:grid-cols-[220px_1fr]" data-testid="settings-root">
      {/* category nav — sticky rail on desktop, chips on mobile */}
      <nav className="hidden lg:block">
        <div className="sticky top-4 grid gap-1" data-testid="settings-nav">
          {SETTINGS_CATEGORIES.map((c) => {
            const Icon = CATEGORY_ICONS[c.key] ?? Info
            return (
              <a
                key={c.key}
                href={`#settings-cat-${c.key}`}
                className="flex items-center gap-2 rounded-md px-3 py-2 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <Icon className="h-4 w-4" />
                {c.title}
              </a>
            )
          })}
        </div>
      </nav>
      <div className="flex gap-1.5 overflow-x-auto lg:hidden" data-testid="settings-nav-mobile">
        {SETTINGS_CATEGORIES.map((c) => (
          <a
            key={c.key}
            href={`#settings-cat-${c.key}`}
            className="flex shrink-0 items-center gap-1.5 rounded-full bg-card px-3 py-1.5 text-sm text-muted-foreground"
          >
            {c.title}
          </a>
        ))}
      </div>

      <div className="grid min-w-0 gap-4">
        {saveError && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive" data-testid="settings-error">
            {saveError}
          </div>
        )}

        {/* local-browser settings — VISUALLY SEPARATE from server policy */}
        <Card className="border-dashed" data-testid="settings-local-browser">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <Globe2 className="h-4 w-4" />
              تنظیمات این مرورگر
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-3 text-sm">
            <p className="text-xs text-muted-foreground">
              این تنظیمات فقط روی همین مرورگر شما است و با سیاست‌های سرور (بقیهٔ این صفحه) جدا و مستقل مدیریت می‌شود.
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-medium">ظاهر پنل (روشن/تیره/سیستمی)</div>
                <div className="text-xs text-muted-foreground">فقط نمایش همین مرورگر — روی اپ و سایر مرورگرها اثری ندارد.</div>
              </div>
              <ThemeToggle />
            </div>
          </CardContent>
        </Card>

        {SETTINGS_CATEGORIES.map((cat) => {
          const Icon = CATEGORY_ICONS[cat.key] ?? Info
          return (
            <Card key={cat.key} id={`settings-cat-${cat.key}`} className="scroll-mt-20" data-testid={`settings-cat-${cat.key}`}>
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-2 text-base">
                  <Icon className="h-4 w-4" />
                  {cat.title}
                </CardTitle>
                <p className="text-xs text-muted-foreground">{cat.hint}</p>
              </CardHeader>
              <CardContent className="grid gap-4">
                {/* category-specific read-only blocks */}
                {cat.key === 'general' && (
                  <div className="grid gap-2 text-sm" data-testid="settings-general-info">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-muted-foreground">نسخهٔ پنل</span>
                      <Badge variant="secondary" dir="ltr">{cfg.panelVersion}</Badge>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-muted-foreground">نسخهٔ اپ اندروید</span>
                      <Badge variant="secondary" dir="ltr">{cfg.apkVersion}</Badge>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-muted-foreground">حالت اتصال سوکت</span>
                      <Badge variant="secondary" dir="ltr">{cfg.socketMode === 'direct' ? 'direct :3003' : 'gateway (هم‌مبدأ)'}</Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      سرور مرجع نهایی همهٔ تنظیمات است؛ اپ فقط تنظیمات مجاز را از سرور دریافت می‌کند و آفلین آخرین تنظیم معتبر را نگه می‌دارد.
                    </p>
                  </div>
                )}

                {cat.key === 'tracking' && ack && (
                  <div
                    className={`rounded-md border px-3 py-2 text-xs ${ack.reporting === 0 ? 'border-muted bg-muted/40 text-muted-foreground' : ack.stale > 0 ? 'border-warning/40 bg-warning/10 text-foreground' : 'border-success/30 bg-success/10 text-foreground'}`}
                    data-testid="settings-device-ack"
                  >
                    <div className="mb-1 flex items-center gap-1.5 font-medium">
                      {ack.reporting > 0 && ack.stale === 0 ? <CheckCircle2 className="h-3.5 w-3.5 text-success" /> : <Clock className="h-3.5 w-3.5 text-warning" />}
                      وضعیت اعمال روی دستگاه‌ها
                    </div>
                    {ack.reporting === 0 ? (
                      <span>هنوز هیچ دستگاهی گزارش وضعیت نداده است — پس از اولین آپلود موقعیت، وضعیت اعمال اینجا نمایش داده می‌شود.</span>
                    ) : (
                      <>
                        {ack.matched} دستگاه سیاست ذخیره‌شدهٔ فعلی را تأیید کرده
                        {ack.stale > 0 && <> · {ack.stale} دستگاه هنوز روی سیاست قدیمی‌تر است (با اولین همگام‌سازی بعدی به‌روز می‌شود)</>}
                        {ack.lastAckAt && <> · آخرین تأیید: {faDateTime(ack.lastAckAt)}</>}
                      </>
                    )}
                  </div>
                )}

                {cat.key === 'notifications' && (
                  <div className="grid gap-3 rounded-md border p-3" data-testid="settings-push-box">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="font-medium">اعلان سیستمی این مرورگر</div>
                        <div className="text-xs text-muted-foreground">
                          برای اعلان‌های مهم مدیر — حتی وقتی مرورگر بسته است.
                        </div>
                      </div>
                      {pushState === 'unsupported' || pushState === 'insecure' ? (
                        <Badge variant="secondary">
                          {pushState === 'unsupported' ? 'مرورگر پشتیبانی نمی‌کند' : 'نیازمند HTTPS'}
                        </Badge>
                      ) : pushSubscribed ? (
                        <Button variant="outline" size="sm" onClick={disablePush} disabled={pushBusy}>
                          <Trash2 className="ml-1 h-3.5 w-3.5" />
                          قطع اعلان این مرورگر
                        </Button>
                      ) : (
                        <Button size="sm" onClick={enablePush} disabled={pushBusy || pushState === 'denied'}>
                          <BellRing className="ml-1 h-3.5 w-3.5" />
                          فعال‌سازی اعلان Push
                        </Button>
                      )}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {pushState === 'granted'
                        ? pushSubscribed
                          ? 'فعال — اعلان‌ها با کلیک، صفحهٔ مربوط را باز می‌کنند؛ وقتی پنل باز و در حالت تمرکز است، اعلان تکراری نمایش داده نمی‌شود.'
                          : 'مجوز اعلان داده شده؛ دکمهٔ بالا اشتراک Push را فعال می‌کند.'
                        : pushState === 'denied'
                          ? 'مجوز اعلان در تنظیمات مرورگر رد شده است — از تنظیمات خود مرورگر مجوز را بدهید و دوباره تلاش کنید. مرکز اعلان درون پنل بدون این مجوز هم کامل کار می‌کند.'
                          : pushState === 'insecure'
                            ? 'Push فقط روی HTTPS (یا localhost) کار می‌کند. مرکز اعلان درون پنل همچنان کامل کار می‌کند.'
                            : pushState === 'unsupported'
                              ? 'این مرورگر Push را پشتیبانی نمی‌کند. مرکز اعلان درون پنل همچنان کامل کار می‌کند.'
                              : 'با فعال‌سازی، مجوز اعلان از شما پرسیده می‌شود.'}
                      {pushInfo && (
                        <>
                          {' '}
                          · سرور: {pushInfo.subscriptions} اشتراک فعال {pushInfo.vapidReady ? '' : '· کلید Push هنوز آماده نیست (ری‌استارت سرور)'}
                        </>
                      )}
                    </div>
                  </div>
                )}

                {cat.key === 'customers-geo' && (
                  <ul className="grid gap-1.5 text-sm text-muted-foreground" data-testid="settings-customers-geo-info">
                    <li>· ثبت مشتری تکراری (حتی با املای متفاوت) به‌صورت خطای ۴۰۹ گزارش می‌شود؛ ثبت نهایی فقط با تأیید صریح مدیر انجام می‌شود.</li>
                    <li>· شهر و استان هنگام ثبت از دیتاست آفلاین ایران انتخاب می‌شود (بدون نیاز به اینترنت).</li>
                    <li>· مختصات مشتری روی نقشه ثبت و ذخیره می‌شود.</li>
                  </ul>
                )}

                {cat.key === 'assignment' && (
                  <ul className="grid gap-1.5 text-sm text-muted-foreground" data-testid="settings-assignment-info">
                    <li>· ثبت مشتری توسط مدرپ به‌صورت خودکار به خودش تخصیص نمی‌خورد؛ منتظر تأیید مدیر می‌ماند.</li>
                    <li>· مدرپ می‌تواند از داخل اپ «درخواست تخصیص» بفرستد؛ نتیجه در همان‌جا اعلام و در پنل ثبت می‌شود.</li>
                    <li>· چک‌این بدون تخصیص فعال به‌صورت خطای ۴۰۳ رد می‌شود (سیاست انتساب سمت سرور).</li>
                  </ul>
                )}

                {cat.key === 'sync' && (
                  <ul className="grid gap-1.5 text-sm text-muted-foreground" data-testid="settings-sync-info">
                    <li>· صف آفلاین اپ (چک‌این/چک‌اوت/مشتری/موقعیت) بدون هیچ چیزی از دست نمی‌رود؛ ارسال مجدد با شناسهٔ محلی ضدتکرار است.</li>
                    <li>· هر بستهٔ ارسال موقعیت، تنظیمات ردیابی جدید را هم همراه پاسخ برمی‌گرداند تا دستگاه بدون نیاز به نصب مجدد به‌روز شود.</li>
                  </ul>
                )}

                {cat.key === 'diagnostics' && (
                  <ul className="grid gap-1.5 text-sm text-muted-foreground" data-testid="settings-diagnostics-info">
                    <li>· گزارش رویدادهای عملیاتی دستگاه‌ها (مجوزها، سرویس مکان، باتری، نسخه) در تب «رویدادها» با فیلترهای ترکیبی قابل مشاهده است.</li>
                    <li>· وضعیت لحظه‌ای اتصال و اعمال تنظیمات هر دستگاه در تب «وضعیت زنده» نمایش داده می‌شود.</li>
                    <li>· خطاهای اعتبارسنجی هر تغییر تنظیمات در همین صفحه و به زبان فارسی نشان داده می‌شود — هیچ خطایی بی‌صدا نمی‌ماند.</li>
                  </ul>
                )}

                {cat.key === 'security' && (
                  <ul className="grid gap-1.5 text-sm text-muted-foreground" data-testid="settings-security-info">
                    <li>· نشست‌های اپ با توکن با طول عمر کنترل‌شده (دستهٔ «همگام‌سازی و اتصال») و ابطال فوری از کارت کارمند مدیریت می‌شوند.</li>
                    <li>· ارتباط عمومی غیر-HTTPS در ورود اپ با هشدار آگاهانه همراه است؛ ارتباط داخل شبکه بدون هشدار است.</li>
                    <li>· هر تغییر تنظیمات با مقدار قبلی/جدید، زمان و عمل‌کننده در حسابرسی مدیر ثبت می‌شود (فهرست پایین همین صفحه).</li>
                    <li>· داده‌های حساس (رمز، توکن) هرگز در حسابرسی یا خروجی‌ها ثبت نمی‌شوند.</li>
                  </ul>
                )}

                {/* editable fields of this category */}
                {cat.keys.map((k) => renderField(k))}
              </CardContent>
            </Card>
          )
        })}

        {/* save bar */}
        <div className="sticky bottom-3 z-10 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-background/95 p-3 shadow-lg backdrop-blur" data-testid="settings-savebar">
          <span className="text-xs text-muted-foreground">
            {dirty ? 'تغییرات ذخیره‌نشده دارید — اعمال روی دستگاه‌ها پس از ذخیره و همگام‌سازی بعدی انجام می‌شود.' : 'همهٔ تغییرات ذخیره شده است.'}
          </span>
          <div className="flex gap-2">
            <Button variant="outline" onClick={load} disabled={saving || loading}>
              بازگردانی به مقادیر ذخیره‌شده
            </Button>
            <Button className="bg-primary hover:bg-primary/90" onClick={() => save()} disabled={saving || !dirty} data-testid="settings-save">
              <Save className="ml-1 h-4 w-4" />
              {saving ? 'در حال ذخیره…' : 'ذخیرهٔ تنظیمات'}
            </Button>
          </div>
        </div>

        {/* change history + controlled rollback */}
        <Card data-testid="settings-history">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <History className="h-4 w-4" />
              تاریخچهٔ تغییرات تنظیمات
            </CardTitle>
            <p className="text-xs text-muted-foreground">
              هر تغییر با مقدار قبلی/جدید، زمان و عمل‌کننده ثبت می‌شود. «بازگردانی» مقدار قبلی را از طریق همان مسیر اعتبارسنجی‌شده برمی‌گرداند و خودش هم در همین تاریخچه ثبت می‌شود.
            </p>
          </CardHeader>
          <CardContent>
            {!data.auditHistory || data.auditHistory.length === 0 ? (
              <p className="py-4 text-center text-sm text-muted-foreground">هنوز تغییری ثبت نشده است.</p>
            ) : (
              <div className="grid gap-2">
                {data.auditHistory.map((h) => {
                  const changes = parseAuditChanges(h.detail)
                  return (
                    <div key={h.id} className="rounded-md border px-3 py-2 text-xs" data-testid="settings-history-row">
                      <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                        <span>{faDateTime(h.createdAt)}</span>
                        <span dir="ltr">{h.actor}</span>
                      </div>
                      {changes.length === 0 ? (
                        <div>{h.detail}</div>
                      ) : (
                        <div className="grid gap-1">
                          {changes.map((c, i) => {
                            const meta = SETTING_FIELDS[c.key]
                            const canRollback = !!meta && meta.kind === 'number'
                            return (
                              <div key={i} className="flex flex-wrap items-center justify-between gap-2">
                                <span>
                                  {meta ? meta.label : c.key}:{' '}
                                  <span dir="ltr" className="text-muted-foreground line-through">{c.oldV}</span>
                                  {' → '}
                                  <span dir="ltr" className="font-medium">{c.newV}</span>
                                </span>
                                {canRollback && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-6 px-2 text-xs"
                                    onClick={() => rollbackKey(c.key, c.oldV)}
                                    disabled={saving}
                                    title={`بازگردانی ${meta ? meta.label : c.key} به ${c.oldV}`}
                                  >
                                    بازگردانی به {c.oldV}
                                  </Button>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
