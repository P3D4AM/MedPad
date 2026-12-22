'use client'

/**
 * Holoo integration (phase 1) — the panel's «هلو» tab.
 *
 * Everything the owner's §8 mandated surface: enable/disable switch,
 * connection settings (password write-only + masked), REAL connection
 * test with the read-only endpoint probe results, manual sync trigger,
 * counts, per-run logs with SAFE error strings, and the synced product
 * list. The tab polls /api/admin/holoo/status so a running sync's
 * progress appears live.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useToast } from '@/hooks/use-toast'
import { faDateTime } from '@/lib/realtime'
import { AlertTriangle, Database, Loader2, Plug, RefreshCw, Save, Search } from 'lucide-react'

/** Phase 15.7 (Task 2.3) — the Persian labels of the 10 GetCustPay
 *  response classes (local copy: holoo-sync.ts is a SERVER module and
 *  must never be imported from a client component). */
const GETCUSTPAY_CLASSES_FA: Record<string, string> = {
  valid_records: 'پاسخ معتبر دارای رکورد پرداخت',
  valid_no_records: 'پاسخ معتبر بدون رکورد پرداخت',
  valid_empty_list: 'پاسخ معتبر خالی',
  empty_object: 'پاسخ خالی {} (ناشناخته)',
  null_body: 'پاسخ null',
  string_body: 'پاسخ رشته‌ای',
  unknown_structure: 'ساختار ناشناخته',
  service_error: 'خطای سرویس',
  http_error: 'خطای HTTP',
  timeout: 'مهلت پاسخ (Timeout)',
}

interface HolooSettingsPublic {
  enabled: boolean
  baseUrl: string
  dbname: string
  username: string
  syncIntervalMin: number
  /** Phase 15.5 — invoice read window (days) */
  invoiceWindowDays: number
  /** Phase 15.5 — invoice lookback (days) */
  invoiceLookbackDays: number
  /** Phase 15.5 — the invoice `type` read code (default '2' = فروش) */
  invoiceType: string
  /** Phase 15.6 — incremental sync master switch */
  incrementalEnabled: boolean
  /** Phase 15.6 — overlap days at each window edge */
  overlapDays: number
  /** Phase 15.6 — periodic full-reconciliation interval (days; 0=off) */
  reconcileDays: number
  /** Phase 17 — bounded concurrent GetCustPay requests (1|2|4) */
  paymentConcurrency: number
  /** Phase 17 — transient GetCustPay retry budget (0..2) */
  paymentRetries: number
  hasPassword: boolean
  configured: boolean
  isHttp: boolean
  passwordError: string | null
}

interface SectionView {
  status: 'success' | 'partial' | 'error' | 'not_run'
  note?: string
  /** Phase 15.6 — the retrieval strategy of this run */
  strategy?: 'full' | 'window' | 'window-fallback' | 'full-lookback' | 'incremental-windows' | 'full-accounts' | 'changed-accounts'
  startedAt: string
  finishedAt: string | null
  fetchMs: number | null
  httpStatus: number | null
  received: number | null
  valid: number | null
  duplicates: number
  checked: number
  created: number
  updated: number
  unchanged: number
  skipped: number
  recordErrors: number
  deactivated: number
  pagination?: {
    detected: boolean
    signals: string[]
    totalCount: number | null
    limit: number | null
    suspectedIncomplete: boolean
    note: string
  }
  customers?: number
  fetchErrors?: number
  /** Phase 15.5 — invoice windows (one entry per consecutive date window) */
  windows?: Array<{
    from: string
    to: string
    status: 'success' | 'error'
    httpStatus: number | null
    received: number | null
    valid: number
    fetchMs: number
    errorKind?: string
  }>
  /** Phase 15.5 — payments: Sarfasl-side selection + no-code evidence */
  sarfaslBed?: number
  sarfaslBes?: number
  noSarfasl?: number
  /** ── Phase 15.7 (Task 2.2) — the checkpoint write's own state */
  checkpoint?: 'saved' | 'checkpoint_failed'
  /** ── Phase 15.7 (Task 2.3) — GetCustPay classification counters +
   *  per-request diagnostics for the failed/unknown requests + the
   *  Sarfasl codes whose request failed (bounded lists). */
  payClasses?: Record<string, number>
  payDiag?: Array<{
    sarfasl: string
    httpStatus: number | null
    bodyType: string
    keys: string[]
    keyCount: number
    received: number | null
    extracted: number
    bodyLen: number
    klass: string
    reason: string
    customers: number
    /** Phase 17 — full per-sample metadata (mission §5.5) */
    side?: 'bed' | 'bes'
    elapsedMs?: number
    httpMs?: number
    attempts?: number
    chartHit?: 'in' | 'out' | null
    chartForm?: 'exact' | 'numeric' | null
  }>
  failedSarfasls?: string[]
  /** Phase 17 — the EXPLICIT totals (separate from the ≤40 samples) */
  payTotals?: {
    requests: number
    valid: number
    unknown: number
    emptyObject: number
    samples: number
    dropped: number
    emptyOutOfChart: number
    emptyInChart: number
    outOfChart: number
    chart: 'fetched' | 'failed'
  }
  /** Phase 17 — the measured timing statistics */
  payTiming?: {
    count: number
    httpMs: { mean: number; median: number; p90: number; p95: number; p99: number; min: number; max: number }
    totalDelayMs: number
    totalHttpMs: number
    totalProcMs: number
    concurrency: number
    retries: number
    retriedRequests: number
    duplicateDispatchBlocked: number
  }
  /** Phase 17 — the live chart-of-accounts count evidence */
  chartCount?: number
}

interface SyncLogView {
  id: string
  kind: string
  status: string
  startedAt: string
  finishedAt: string | null
  checked: number
  created: number
  updated: number
  unchanged: number
  deactivated: number
  errors: string[]
  durationMs: number | null
  errorsTotal: number | null
  errorsDropped: number | null
  heartbeatAt: string | null
  sections: Record<string, SectionView> | null
}

interface SourceStateView {
  source: 'customers' | 'products' | 'invoices' | 'payments'
  lastSuccessAt: string | null
  lastAttemptAt: string | null
  checkpoint: {
    v: 1
    windowTo?: string
    lastFullAt?: string
    lastWindowAt?: string
    lastReceived?: number
  } | null
}

interface SyncState {
  running: boolean
  /** Phase 15.6 — durable per-source incremental state (checkpoints) */
  sources: SourceStateView[]
  lastRun: SyncLogView | null
  lastSuccess: {
    startedAt: string
    finishedAt: string | null
    checked: number
    created: number
    updated: number
  } | null
  recentLogs: SyncLogView[]
  counts: {
    erpCustomers: number
    erpProducts: number
    erpPayments: number
    holooPurchases: number
    linkedCustomers: number
  }
  nextRunInSec: number | null
}

interface EndpointProbe {
  path: string
  ok: boolean
  status: number
  elapsedMs: number
  timeoutMs: number
  shape: string
  kind?: 'array' | 'wrapped' | 'single' | 'unrecognized'
  wrapper?: string | null
  count?: number
  firstRecordKeys?: string[]
  /** Phase 15.4 — the query params this probe actually sent (evidence) */
  params?: Record<string, string | number>
  errorKind?: string
  pagination?: {
    detected: boolean
    signals: string[]
    totalCount: number | null
    limit: number | null
    suspectedIncomplete: boolean
    note: string
  }
  error?: string
}

interface ProductRow {
  erpCode: string
  code: string | null
  name: string
  few: string | null
  buyPrice: number | null
  sellPrice: number | null
  group: string | null
  active: boolean
  lastSyncedAt: string
}

const KIND_FA: Record<string, string> = { initial: 'اولیه', incremental: 'افزایشی', manual: 'دستی' }

/** Task 12.2 — human labels for the probe extraction outcome. */
const PROBE_KIND_FA: Record<string, string> = {
  array: 'آرایهٔ مستقیم',
  wrapped: 'پاکت‌شده',
  single: 'یک رکورد',
  unrecognized: 'ناشناخته',
}
const STATUS_FA: Record<string, { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' }> = {
  success: { label: 'موفق', variant: 'default' },
  partial: { label: 'ناقص', variant: 'outline' },
  running: { label: 'در جریان', variant: 'secondary' },
  error: { label: 'خطا', variant: 'destructive' },
}
/** Phase 15.6 — human labels for the retrieval strategy. */
const STRATEGY_FA: Record<string, string> = {
  full: 'دریافت کامل',
  window: 'پنجرهٔ افزایشی',
  'window-fallback': 'پنجره ← کامل (پشتیبان)',
  'full-lookback': 'بازه‌های کامل تاریخ',
  'incremental-windows': 'بازه‌های افزایشی',
  'full-accounts': 'همهٔ حساب‌ها',
  'changed-accounts': 'حساب‌های تغییرکرده',
}
/** Phase 14 — per-source labels. */
const SECTION_FA: Record<string, string> = {
  customers: 'مشتریان',
  products: 'کالاها',
  invoices: 'فاکتورها',
  payments: 'پرداخت‌ها و مانده‌ها',
}
const SECTION_STATUS_FA: Record<string, { label: string; variant: 'default' | 'secondary' | 'destructive' | 'outline' }> = {
  success: { label: 'موفق', variant: 'default' },
  partial: { label: 'ناقص', variant: 'outline' },
  error: { label: 'ناموفق', variant: 'destructive' },
  not_run: { label: 'اجرا نشده', variant: 'secondary' },
}
function SectionStatusBadge({ status }: { status: string }) {
  const s = SECTION_STATUS_FA[status] ?? { label: status, variant: 'destructive' as const }
  return <Badge variant={s.variant}>{s.label}</Badge>
}
function StatusBadge({ status }: { status: string }) {
  const s = STATUS_FA[status] ?? { label: status, variant: 'destructive' as const }
  return <Badge variant={s.variant}>{s.label}</Badge>
}

function faNum(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—'
  return new Intl.NumberFormat('fa-IR').format(n)
}

function faDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return 'نامشخص'
  if (ms < 1000) return `${faNum(ms)} میلی‌ثانیه`
  return `${faNum(Math.round(ms / 100) / 10)} ثانیه`
}

export default function HolooTab() {
  const { toast } = useToast()
  const [settings, setSettings] = useState<HolooSettingsPublic | null>(null)
  const [sync, setSync] = useState<SyncState | null>(null)
  const [form, setForm] = useState({
    baseUrl: '',
    dbname: '',
    username: '',
    password: '',
    syncIntervalMin: 3,
    invoiceWindowDays: 30,
    invoiceLookbackDays: 365,
    invoiceType: '2',
    incrementalEnabled: true,
    overlapDays: 2,
    reconcileDays: 7,
    paymentConcurrency: 1,
    paymentRetries: 0,
    enabled: false,
  })
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [probes, setProbes] = useState<EndpointProbe[] | null>(null)
  const [bedBesSample, setBedBesSample] = useState<{
    sameCustomer: boolean
    customerName: string | null
    customerCode: string | null
    bedSarfasl: string
    besSarfasl: string
    note: string
  } | null>(null)
  // Phase 17 (mission §3) — the root-cause investigation battery result
  const [investigation, setInvestigation] = useState<{
    ok: boolean
    note: string
    targets: Array<{
      sarfasl: string
      role: 'empty' | 'valid-control'
      probes: Array<{
        path: string
        ok: boolean
        status: number
        elapsedMs: number
        shape: string
        kind?: string
        wrapper?: string | null
        count?: number
        bodyType?: string
        bodyLen?: number
        keyCount?: number
        keys?: string[]
        errorKind?: string
        error?: string
        params?: Record<string, string | number>
      }>
    }>
  } | null>(null)
  const [testError, setTestError] = useState<string | null>(null)
  const [products, setProducts] = useState<ProductRow[] | null>(null)
  const [productQuery, setProductQuery] = useState('')
  const [productsLoading, setProductsLoading] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const loadStatus = useCallback(async () => {
    try {
      const r = await fetch('/api/admin/holoo/status')
      if (!r.ok) return
      const j = await r.json()
      if (j.ok) {
        setSettings(j.settings)
        setSync(j.sync)
        setForm((f) =>
          f.baseUrl === '' && f.dbname === '' && f.username === '' && f.password === ''
            ? {
                baseUrl: j.settings.baseUrl,
                dbname: j.settings.dbname,
                username: j.settings.username,
                password: '',
                syncIntervalMin: j.settings.syncIntervalMin,
                invoiceWindowDays: j.settings.invoiceWindowDays ?? 30,
                invoiceLookbackDays: j.settings.invoiceLookbackDays ?? 365,
                invoiceType: j.settings.invoiceType ?? '2',
                incrementalEnabled: j.settings.incrementalEnabled ?? true,
                overlapDays: j.settings.overlapDays ?? 2,
                reconcileDays: j.settings.reconcileDays ?? 7,
                paymentConcurrency: j.settings.paymentConcurrency ?? 1,
                paymentRetries: j.settings.paymentRetries ?? 0,
                enabled: j.settings.enabled,
              }
            : f,
        )
      }
    } catch {
      /* polling must never crash the tab */
    }
  }, [])

  useEffect(() => {
    void loadStatus()
    pollRef.current = setInterval(() => void loadStatus(), 10_000)
    return () => {
      if (pollRef.current) clearInterval(pollRef.current)
    }
  }, [loadStatus])

  const save = async () => {
    setSaving(true)
    try {
      const body: Record<string, unknown> = {
        enabled: form.enabled,
        baseUrl: form.baseUrl,
        dbname: form.dbname,
        username: form.username,
        syncIntervalMin: form.syncIntervalMin,
        invoiceWindowDays: form.invoiceWindowDays,
        invoiceLookbackDays: form.invoiceLookbackDays,
        invoiceType: form.invoiceType,
        incrementalEnabled: form.incrementalEnabled,
        overlapDays: form.overlapDays,
        reconcileDays: form.reconcileDays,
        paymentConcurrency: form.paymentConcurrency,
        paymentRetries: form.paymentRetries,
      }
      if (form.password) body.password = form.password
      const r = await fetch('/api/admin/holoo/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const j = await r.json()
      if (!r.ok || !j.ok) throw new Error(j.error || 'ذخیره ناموفق بود')
      toast({ title: 'تنظیمات هلو ذخیره شد' })
      setForm((f) => ({ ...f, password: '' }))
      await loadStatus()
    } catch (e) {
      toast({ title: 'خطا در ذخیرهٔ تنظیمات', description: e instanceof Error ? e.message : String(e), variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }

  const test = async () => {
    setTesting(true)
    setProbes(null)
    setBedBesSample(null)
    setInvestigation(null)
    setTestError(null)
    try {
      const r = await fetch('/api/admin/holoo/test', { method: 'POST' })
      const j = await r.json()
      if (!r.ok || !j.ok) {
        setTestError(j.error || 'تست اتصال ناموفق بود')
        toast({ title: 'اتصال به هلو برقرار نشد', description: j.error || '', variant: 'destructive' })
        return
      }
      setProbes(j.endpoints || [])
      setBedBesSample(j.bedBesSample ?? null)
      setInvestigation(j.investigation ?? null)
      toast({ title: 'اتصال به هلو برقرار شد', description: 'نتیجهٔ کاوش Endpointها را ببینید' })
    } catch (e) {
      setTestError(e instanceof Error ? e.message : String(e))
    } finally {
      setTesting(false)
    }
  }

  const runSync = async (incremental = false) => {
    setSyncing(true)
    try {
      const r = await fetch(`/api/admin/holoo/sync${incremental ? '?kind=incremental' : ''}`, { method: 'POST' })
      const j = await r.json()
      if (!r.ok || !j.ok) {
        toast({ title: 'شروع سینک ممکن نشد', description: j.error || '', variant: 'destructive' })
        return
      }
      toast({
        title: incremental ? 'سینک افزایشی آغاز شد' : 'سینک دستی آغاز شد',
        description: incremental
          ? 'اجرای افزایشی همان مسیر زمان‌بند است (پنجره‌های ایستگاه‌دار)'
          : 'اجرای کامل — پیشرفت را از همین صفحه دنبال کنید',
      })
      setTimeout(() => void loadStatus(), 1000)
    } finally {
      setSyncing(false)
    }
  }

  /** Phase 15.6 — the AUTHORIZED checkpoint reset (admin-confirmed):
   *  deletes the durable incremental state ONLY (no business data); the
   *  next run of each reset source is a FULL fetch again. */
  const [resetting, setResetting] = useState(false)
  const resetCheckpoints = async (source?: 'customers' | 'products' | 'invoices' | 'payments') => {
    if (!window.confirm(
      source
        ? `ایستگاه افزایشی منبع «${SECTION_FA[source]}» بازنشانی شود؟ اجرای بعدی همان منبع را کامل دریافت می‌کند (دادهٔ ذخیره‌شده دست نمی‌خورد).`
        : 'ایستگاه‌های افزایشی همهٔ منابع بازنشانی شوند؟ اجرای بعدی همه‌چیز را کامل دریافت می‌کند (دادهٔ ذخیره‌شده دست نمی‌خورد).',
    )) return
    setResetting(true)
    try {
      const r = await fetch('/api/admin/holoo/reset-sync-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(source ? { source } : {}),
      })
      const j = await r.json()
      if (!r.ok || !j.ok) {
        toast({ title: 'بازنشانی ایستگاه ممکن نشد', description: j.error || '', variant: 'destructive' })
        return
      }
      toast({ title: 'ایستگاه‌های افزایشی بازنشانی شد', description: j.note || '' })
      await loadStatus()
    } catch (e) {
      toast({ title: 'بازنشانی ایستگاه ممکن نشد', description: e instanceof Error ? e.message : String(e), variant: 'destructive' })
    } finally {
      setResetting(false)
    }
  }

  const loadProducts = async () => {
    if (products !== null) {
      setProducts(null)
      return
    }
    setProductsLoading(true)
    try {
      const r = await fetch(`/api/admin/holoo/products?q=${encodeURIComponent(productQuery)}`)
      const j = await r.json()
      if (j.ok) setProducts(j.items)
      else setProducts([])
    } catch {
      setProducts([])
    } finally {
      setProductsLoading(false)
    }
  }

  if (!settings) {
    return (
      <div className="flex items-center justify-center py-20 text-muted-foreground">
        <Loader2 className="ml-2 h-4 w-4 animate-spin" /> در حال بارگذاری وضعیت هلو…
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {/* ── connection settings ─────────────────────────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <Database className="h-4 w-4" /> اتصال به هلو
            <Badge variant={settings.configured ? 'default' : 'secondary'}>
              {settings.configured ? 'تنظیمات کامل است' : 'تنظیمات ناقص'}
            </Badge>
            {settings.enabled && <Badge>سینک خودکار روشن</Badge>}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {settings.passwordError && (
            <div className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-900 dark:border-red-800 dark:bg-red-950 dark:text-red-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {settings.passwordError} — رمز ذخیره‌شده حذف نشده است؛ برای بازیابی، رمز هلو را در همین فرم دوباره وارد و ذخیره کنید.
              </span>
            </div>
          )}
          {settings.isHttp && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                آدرس فعلی HTTP (بدون رمزنگاری TLS) است — طبق دستور یکپارچه‌سازی، سرویس هلو باید فقط در شبکهٔ داخلی در دسترس باشد و
                این آدرس هرگز از بیرون فاش/منتشر نشود.
              </span>
            </div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="holoo-baseurl">آدرس سرویس (مثال: http://192.168.1.10:8080/TncHoloo/api)</Label>
              <Input
                id="holoo-baseurl"
                dir="ltr"
                value={form.baseUrl}
                onChange={(e) => setForm((f) => ({ ...f, baseUrl: e.target.value }))}
                placeholder="http://IP:8080/TncHoloo/api"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="holoo-dbname">نام پایگاه داده</Label>
              <Input id="holoo-dbname" dir="ltr" value={form.dbname} onChange={(e) => setForm((f) => ({ ...f, dbname: e.target.value }))} placeholder="Holoo1" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="holoo-username">نام کاربری</Label>
              <Input id="holoo-username" dir="ltr" value={form.username} onChange={(e) => setForm((f) => ({ ...f, username: e.target.value }))} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="holoo-password">
                رمز {settings.hasPassword ? '(ذخیره شده — خالی بگذارید تا بدون تغییر بماند)' : ''}
              </Label>
              <Input
                id="holoo-password"
                type="password"
                dir="ltr"
                value={form.password}
                onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
                placeholder={settings.hasPassword ? '••••••••' : 'رمز هلو'}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="holoo-interval">بازهٔ سینک خودکار (دقیقه، ۱ تا ۱۴۴۰)</Label>
              <Input
                id="holoo-interval"
                type="number"
                min={1}
                max={1440}
                value={form.syncIntervalMin}
                onChange={(e) => setForm((f) => ({ ...f, syncIntervalMin: Number(e.target.value) }))}
              />
            </div>
            {/* ── Phase 15.5 — the invoice read-window settings. The sync
                NEVER sends a paramless Invoice/Invoice request (that is the
                full-table scan which timed out live); these bound it. */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="holoo-inv-window">پنجرهٔ فاکتور (روز، ۱ تا ۳۶۶)</Label>
                <Input
                  id="holoo-inv-window"
                  type="number"
                  min={1}
                  max={366}
                  value={form.invoiceWindowDays}
                  onChange={(e) => setForm((f) => ({ ...f, invoiceWindowDays: Number(e.target.value) }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="holoo-inv-lookback">بازگشت فاکتور (روز، ۷ تا ۳۶۵۰)</Label>
                <Input
                  id="holoo-inv-lookback"
                  type="number"
                  min={7}
                  max={3650}
                  value={form.invoiceLookbackDays}
                  onChange={(e) => setForm((f) => ({ ...f, invoiceLookbackDays: Number(e.target.value) }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="holoo-inv-type">کد نوع فاکتور (خواندن، ۱ تا ۶)</Label>
                <Input
                  id="holoo-inv-type"
                  type="number"
                  min={1}
                  max={6}
                  value={form.invoiceType}
                  onChange={(e) => setForm((f) => ({ ...f, invoiceType: e.target.value.trim() }))}
                />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              فاکتورها همیشه در بازه‌های متوالی {faNum(form.invoiceWindowDays)}-روزه از {faNum(form.invoiceLookbackDays)} روز اخیر با کد
              نوع {form.invoiceType} خوانده می‌شوند (پیش‌فرض ۲ = فروش) — درخواست بدون فیلتر ارسال نمی‌شود.
            </p>
            {/* ── Phase 15.6 — the incremental sync knobs. The overlap
                re-covers N days at every window edge (dedup makes it
                safe); the reconcile interval forces a periodic FULL pass
                per source — the safety net while the change-date filters
                are not live-verified. */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="holoo-overlap">روزهای همپوشانی پنجره‌ها (۰ تا ۳۰)</Label>
                <Input
                  id="holoo-overlap"
                  type="number"
                  min={0}
                  max={30}
                  value={form.overlapDays}
                  onChange={(e) => setForm((f) => ({ ...f, overlapDays: Number(e.target.value) }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="holoo-reconcile">آشتی‌سازی کامل هر چند روز (۰ = غیرفعال)</Label>
                <Input
                  id="holoo-reconcile"
                  type="number"
                  min={0}
                  max={90}
                  value={form.reconcileDays}
                  onChange={(e) => setForm((f) => ({ ...f, reconcileDays: Number(e.target.value) }))}
                />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              در سینک افزایشی، هر منبع فقط از «لبهٔ ایستگاه − {faNum(form.overlapDays)} روز» تا امروز را می‌خواند؛ فیلتر تاریخ تغییر مشتری/کالا
              مستند است و هنوز روی سرویس شما تأیید زنده نشده — به همین دلیل هر {faNum(form.reconcileDays)} روز یک دریافت کامل آشتی‌سازی
              انجام می‌شود و اگر فیلتر مؤثر نباشد، چیزی از دست نمی‌رود.
            </p>
            {/* ── Phase 17 (mission §6) — the payment request shaping knobs.
                Defaults (1 و 0) keep the exact pre-17 sequential behavior;
                higher concurrency needs the owner's own capacity check. */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="holoo-pay-conc">هم‌زمانی درخواست‌های پرداخت (۱ / ۲ / ۴)</Label>
                <Input
                  id="holoo-pay-conc"
                  type="number"
                  min={1}
                  max={4}
                  step={1}
                  value={form.paymentConcurrency}
                  onChange={(e) => setForm((f) => ({ ...f, paymentConcurrency: Number(e.target.value) }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="holoo-pay-retries">تلاش مجدد خطاهای گذرا (۰ تا ۲)</Label>
                <Input
                  id="holoo-pay-retries"
                  type="number"
                  min={0}
                  max={2}
                  step={1}
                  value={form.paymentRetries}
                  onChange={(e) => setForm((f) => ({ ...f, paymentRetries: Number(e.target.value) }))}
                />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              درخواست‌های GetCustPay همیشه «یک درخواست به‌ازای هر سرفصل یکتا» می‌مانند — هم‌زمانی فقط صبرِ بین درخواست‌ها را
              هم‌پوشان می‌کند. مقدار بالاتر از ۱ را فقط پس از اطمینان از ظرفیت سرویس هلو خودتان فعال کنید؛ تلاش مجدد فقط
              برای خطای گذرا (مهلت پاسخ/شبکه) است و پاسخ {} یا نامشکل هرگز تلاش مجدد نمی‌شود و در اجرای بعدی دوباره پرسیده می‌شود.
            </p>
            <div className="flex items-center justify-between rounded-lg border p-3">
              <div className="space-y-0.5">
                <Label htmlFor="holoo-incremental">سینک افزایشی (پنجره‌های ایستگاه‌دار)</Label>
                <p className="text-xs text-muted-foreground">
                  خاموش = هر اجرا تمام داده را کامل می‌گیرد (رفتار پیش از فاز ۱۵.۶)
                </p>
              </div>
              <Switch
                id="holoo-incremental"
                checked={form.incrementalEnabled}
                onCheckedChange={(v) => setForm((f) => ({ ...f, incrementalEnabled: v }))}
              />
            </div>
            <div className="flex items-center justify-between rounded-lg border p-3">
              <div className="space-y-0.5">
                <Label htmlFor="holoo-enabled">سینک خودکار</Label>
                <p className="text-xs text-muted-foreground">هر {faNum(form.syncIntervalMin)} دقیقه (پیش‌فرض ۳)</p>
              </div>
              <Switch id="holoo-enabled" checked={form.enabled} onCheckedChange={(v) => setForm((f) => ({ ...f, enabled: v }))} />
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button onClick={save} disabled={saving}>
              {saving ? <Loader2 className="ml-2 h-4 w-4 animate-spin" /> : <Save className="ml-2 h-4 w-4" />} ذخیرهٔ تنظیمات
            </Button>
            <Button variant="outline" onClick={test} disabled={testing || !settings.configured}>
              {testing ? <Loader2 className="ml-2 h-4 w-4 animate-spin" /> : <Plug className="ml-2 h-4 w-4" />} تست اتصال واقعی
            </Button>
            <Button variant="outline" onClick={() => void runSync(false)} disabled={syncing || !settings.configured || sync?.running}>
              {sync?.running ? <Loader2 className="ml-2 h-4 w-4 animate-spin" /> : <RefreshCw className="ml-2 h-4 w-4" />} سینک دستی (کامل)
            </Button>
            <Button
              variant="outline"
              onClick={() => void runSync(true)}
              disabled={syncing || !settings.configured || sync?.running}
              title="همان مسیر زمان‌بند — پنجره‌های ایستگاه‌دار به‌جای دریافت کامل"
            >
              {sync?.running ? <Loader2 className="ml-2 h-4 w-4 animate-spin" /> : <RefreshCw className="ml-2 h-4 w-4" />} سینک افزایشی
            </Button>
          </div>
          {testError && (
            <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-xs text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200" dir="rtl">
              {testError}
            </div>
          )}
          {probes && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">کاوش فقط-خواندنی Endpointها (وضعیت واقعی سرویس شما):</p>
              {bedBesSample && (
                <div
                  className={`flex items-start gap-2 rounded-lg border p-2.5 text-xs ${
                    bedBesSample.sameCustomer
                      ? 'border-blue-300 bg-blue-50 text-blue-900 dark:border-blue-700 dark:bg-blue-950 dark:text-blue-200'
                      : 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200'
                  }`}
                  dir="rtl"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    <b>نمونهٔ Bed/Bes:</b> {bedBesSample.note}
                    <span dir="ltr" className="mt-0.5 block font-mono text-[10px]">
                      {bedBesSample.customerName ?? '—'}
                      {bedBesSample.customerCode ? ` (Code ${bedBesSample.customerCode})` : ''} · Bed {bedBesSample.bedSarfasl || '—'} · Bes {bedBesSample.besSarfasl || '—'}
                    </span>
                  </span>
                </div>
              )}
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Endpoint</TableHead>
                    <TableHead>وضعیت</TableHead>
                    <TableHead>شکل پاسخ</TableHead>
                    <TableHead>Wrapper</TableHead>
                    <TableHead>رکوردها</TableHead>
                    <TableHead>صفحه‌بندی</TableHead>
                    <TableHead>نمونه فیلدها</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {probes.map((p) => (
                    <TableRow key={p.path}>
                      <TableCell dir="ltr" className="font-mono text-xs">{p.path}</TableCell>
                      <TableCell>
                        <div className="flex flex-col gap-0.5">
                          <div className="flex items-center gap-1.5">
                            <Badge variant={p.ok ? 'default' : 'destructive'}>{p.ok ? 'OK' : 'ناموفق'}</Badge>
                            <span dir="ltr" className="text-[10px] text-muted-foreground">
                              {p.status > 0 ? `HTTP ${p.status}` : 'بدون پاسخ'} · {faNum(p.elapsedMs)}ms
                            </span>
                          </div>
                          {!p.ok && p.error && (
                            <span className="max-w-64 text-[10px] leading-4 text-red-700 dark:text-red-300">{p.error}</span>
                          )}
                          {p.ok === false && p.errorKind === 'timeout' && (
                            <span dir="rtl" className="text-[10px] text-muted-foreground">(مهلت تشخیصی: {faNum(p.timeoutMs)}ms)</span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell dir="ltr" className="max-w-44 break-all font-mono text-[10px]">{p.ok ? p.shape : '—'}</TableCell>
                      <TableCell dir="ltr" className="font-mono text-xs">
                        {p.ok ? (p.wrapper ?? '—') : '—'}
                        {p.params && (
                          <span dir="ltr" className="block text-[10px] text-muted-foreground">
                            {Object.entries(p.params)
                              .map(([k, v]) => `${k}=${String(v)}`)
                              .join('&')}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-xs">
                        {p.ok ? (
                          <span className="flex flex-col gap-0.5">
                            <span>{p.count !== undefined ? faNum(p.count) : '—'}</span>
                            {p.kind && (
                              <span className={`text-[10px] ${p.kind === 'unrecognized' ? 'font-medium text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}`}>
                                {PROBE_KIND_FA[p.kind] ?? p.kind}
                                {p.kind === 'unrecognized' ? ' — ساختار پاسخ شناسایی نشد' : ''}
                              </span>
                            )}
                          </span>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      <TableCell className="max-w-56 text-[10px] leading-4">
                        {p.ok ? (
                          p.pagination?.detected ? (
                            <span className={p.pagination.suspectedIncomplete ? 'font-medium text-amber-600 dark:text-amber-400' : 'text-muted-foreground'}>
                              {p.pagination.suspectedIncomplete ? 'احتمال ناقص بودن! ' : 'متادیتا: '}
                              {p.pagination.signals.join('، ')}
                              {p.pagination.totalCount !== null ? ` (کل: ${faNum(p.pagination.totalCount)})` : ''}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">نامشخص</span>
                          )
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      <TableCell dir="ltr" className="max-w-64 truncate font-mono text-[10px] text-muted-foreground">
                        {p.firstRecordKeys?.length ? p.firstRecordKeys.join(', ') : '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {/* ── Phase 17 (mission §3) — the root-cause investigation
                  battery result: the controlled comparison of empty-`{}`
                  codes against valid controls (GetCustPay re-ask +
                  GetSarfasl existence + one-row Kardex). */}
              {investigation && investigation.targets.length > 0 && (
                <details className="rounded-lg border p-3" open>
                  <summary className="cursor-pointer text-xs font-medium">
                    بررسی علت پاسخ‌های خالی GetCustPay — مقایسهٔ کدهای خالی با کدهای کنترل معتبر
                  </summary>
                  <p dir="rtl" className="mt-1 text-[10px] leading-4 text-muted-foreground">{investigation.note}</p>
                  <Table className="mt-2">
                    <TableHeader>
                      <TableRow>
                        <TableHead>نقش</TableHead>
                        <TableHead>Sarfasl</TableHead>
                        <TableHead>آزمون</TableHead>
                        <TableHead>نتیجه</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {investigation.targets.map((t) =>
                        t.probes.map((p, i) => (
                          <TableRow key={`${t.sarfasl}-${i}`}>
                            <TableCell className="text-[10px]">
                              {i === 0 ? (
                                t.role === 'empty'
                                  ? <Badge variant="destructive">پاسخ خالی</Badge>
                                  : <Badge variant="default">کنترل معتبر</Badge>
                              ) : ''}
                            </TableCell>
                            <TableCell dir="ltr" className="font-mono text-[10px]">{t.sarfasl}</TableCell>
                            <TableCell dir="ltr" className="font-mono text-[10px]">{p.path}</TableCell>
                            <TableCell>
                              <span dir="ltr" className="text-[10px]">
                                {p.ok ? 'OK' : `خطا${p.errorKind ? ` (${p.errorKind})` : ''}`} · HTTP {p.status || '—'} · {faNum(p.elapsedMs)}ms
                                {p.ok ? ` · ${p.bodyType ?? '?'} · len ${faNum(p.bodyLen ?? 0)}` : ''}
                                {p.keyCount !== undefined ? ` · keys ${faNum(p.keyCount)}${p.keys?.length ? `(${p.keys.join(', ')})` : ''}` : ''}
                                {p.count !== undefined ? ` · count ${faNum(p.count)}` : ''}
                                {p.wrapper ? ` · wrapper ${p.wrapper}` : ''}
                              </span>
                              {p.error && <span dir="rtl" className="block text-[10px] text-red-700 dark:text-red-300">{p.error}</span>}
                            </TableCell>
                          </TableRow>
                        )),
                      )}
                    </TableBody>
                  </Table>
                  <p dir="rtl" className="mt-1 text-[10px] leading-4 text-muted-foreground">
                    تفسیر: اگر برای کدِ خالی، «GetSarfasl?code» هم تهی بود آن کد به‌عنوان سرفصل حساب وجود ندارد؛ اگر پُر بود و کاردکس رکورد داشت،
                    حساب موجود است ولی این گزارش داده‌ای برایش ندارد. کدهای کنترل باید در هر سه آزمون رفتار متفاوت و سالم نشان دهند.
                  </p>
                </details>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── sync status ─────────────────────────────────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="flex items-center gap-2 text-base">
            <RefreshCw className="h-4 w-4" /> وضعیت سینک
            {sync?.running && (
              <Badge variant="default" className="animate-pulse">در حال اجرا…</Badge>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            {[
              { k: 'مشتریان هلو', v: sync?.counts.erpCustomers },
              { k: 'کالاهای هلو', v: sync?.counts.erpProducts },
              { k: 'پرداخت‌ها', v: sync?.counts.erpPayments },
              { k: 'فاکتورهای هلو', v: sync?.counts.holooPurchases },
              { k: 'مشتریان متصل', v: sync?.counts.linkedCustomers },
            ].map((c) => (
              <div key={c.k} className="rounded-lg border p-3 text-center">
                <p className="text-lg font-bold">{faNum(c.v ?? 0)}</p>
                <p className="text-xs text-muted-foreground">{c.k}</p>
              </div>
            ))}
          </div>
          {sync?.lastRun && (
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">
                آخرین اجرا ({KIND_FA[sync.lastRun.kind] ?? sync.lastRun.kind}): {faDateTime(sync.lastRun.startedAt)} —{' '}
                <StatusBadge status={sync.lastRun.status} />{' '}
                · مدت اجرا: {faDuration(sync.lastRun.durationMs)} · بررسی‌شده {faNum(sync.lastRun.checked)} · جدید{' '}
                {faNum(sync.lastRun.created)} · ویرایش {faNum(sync.lastRun.updated)} · بدون تغییر {faNum(sync.lastRun.unchanged)}
                {sync.lastRun.errorsTotal !== null && sync.lastRun.errorsTotal > 0 && (
                  <> · کل خطاها {faNum(sync.lastRun.errorsTotal)}
                  {sync.lastRun.errorsDropped !== null && sync.lastRun.errorsDropped > 0 && (
                    <span className="text-amber-600 dark:text-amber-400"> ({faNum(sync.lastRun.errorsDropped)} خطا از فهرست خارج شده)</span>
                  )}</>
                )}
                {sync.nextRunInSec !== null && <> · سینک بعدی تا ~{faNum(Math.ceil(sync.nextRunInSec / 60))} دقیقه</>}
              </p>
              {sync.running && sync.lastRun.status === 'running' && sync.lastRun.heartbeatAt && (
                <p className="text-xs text-muted-foreground">آخرین فعالیت سینک در جریان: {faDateTime(sync.lastRun.heartbeatAt)}</p>
              )}
            </div>
          )}
          {/* ── Phase 14: per-source report of the last run ─────────────── */}
          {sync?.lastRun?.sections ? (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-muted-foreground">نتیجهٔ هر منبع در آخرین اجرا:</p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>منبع</TableHead>
                    <TableHead>وضعیت</TableHead>
                    <TableHead>استراتژی دریافت</TableHead>
                    <TableHead>ایستگاه</TableHead>
                    <TableHead>دریافتی</TableHead>
                    <TableHead>معتبر</TableHead>
                    <TableHead>تکراری</TableHead>
                    <TableHead>بررسی</TableHead>
                    <TableHead>جدید</TableHead>
                    <TableHead>ویرایش</TableHead>
                    <TableHead>بدون تغییر</TableHead>
                    <TableHead>ردشده</TableHead>
                    <TableHead>خطای رکورد</TableHead>
                    <TableHead>دریافت (ms)</TableHead>
                    <TableHead>HTTP</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {Object.entries(sync.lastRun.sections).map(([key, s]) => (
                    <TableRow key={key}>
                      <TableCell className="text-xs font-medium">{SECTION_FA[key] ?? key}</TableCell>
                      <TableCell>
                        <div className="flex flex-col gap-0.5">
                          <SectionStatusBadge status={s.status} />
                          {s.note && <span className="max-w-56 text-[10px] leading-4 text-muted-foreground">{s.note}</span>}
                          {key === 'payments' && s.payClasses && (() => {
                            // Phase 15.7 (Task 2.3) — the GetCustPay
                            // classification ledger, Persian-labeled.
                            // Phase 17 (mission §5) — the totals/timing
                            // header (total ≠ stored samples) + the FULL
                            // per-sample metadata + safe export.
                            const entries = Object.entries(s.payClasses!).filter(([, n]) => (n ?? 0) > 0)
                            if (!entries.length) return null
                            const unknownTotal = entries
                              .filter(([k]) => k !== 'valid_records' && k !== 'valid_no_records' && k !== 'valid_empty_list')
                              .reduce((a, [, n]) => a + (n ?? 0), 0)
                            const t = s.payTotals
                            const tm = s.payTiming
                            return (
                              <details className="max-w-80" open={unknownTotal > 0}>
                                <summary className="cursor-pointer text-[10px] text-muted-foreground">
                                  طبقه‌بندی پاسخ‌های GetCustPay: {entries.map(([k, n]) => `${GETCUSTPAY_CLASSES_FA[k] ?? k} ${faNum(n ?? 0)}`).join('، ')}
                                </summary>
                                {t && (
                                  <div dir="rtl" className="mt-1 space-y-0.5 text-[10px] text-muted-foreground">
                                    <div>
                                      کل درخواست‌ها {faNum(t.requests)} · معتبر {faNum(t.valid)} · نامشخص/خطا {faNum(t.unknown)} · پاسخ {} واقعی {faNum(t.emptyObject)}
                                    </div>
                                    <div>
                                      نمونه‌های ذخیره‌شده {faNum(t.samples)}{t.dropped > 0 ? <> · <span className="text-amber-700 dark:text-amber-400">{faNum(t.dropped)} نمونه به‌علت سقف ۴۰ از نمایش خارج شد</span></> : null}
                                      {t.chart === 'fetched' && (
                                        <> · چارت حساب‌های هلو (GetSarfasl){s.chartCount !== undefined ? `: ${faNum(s.chartCount)} حساب` : ''}
                                        {t.emptyObject > 0 && (
                                          <span className={t.emptyOutOfChart > 0 ? 'text-red-700 dark:text-red-400' : ''}>
                                            {' '}· از پاسخ‌های {}: {faNum(t.emptyOutOfChart)} مربوط به کد خارج از چارت، {faNum(t.emptyInChart)} مربوط به حساب موجود
                                          </span>
                                        )}</>
                                      )}
                                      {t.chart === 'failed' && <> · <span className="text-amber-700 dark:text-amber-400">چارت سرفصل‌ها این اجرا دریافت نشد — بررسی تقاطعی انجام نشد</span></>}
                                    </div>
                                  </div>
                                )}
                                {tm && tm.count > 0 && (
                                  <div dir="rtl" className="mt-1 text-[10px] text-muted-foreground">
                                    زمان پاسخ‌ها: میانگین {faNum(tm.httpMs.mean)}ms · میانه {faNum(tm.httpMs.median)}ms · P90 {faNum(tm.httpMs.p90)}ms · P95 {faNum(tm.httpMs.p95)}ms · P99 {faNum(tm.httpMs.p99)}ms
                                    {' '}· کل HTTP {faNum(tm.totalHttpMs)}ms · تأخیر ثابت {faNum(tm.totalDelayMs)}ms · پردازش {faNum(tm.totalProcMs)}ms
                                    {tm.concurrency > 1 ? ` · هم‌زمانی ${faNum(tm.concurrency)}` : ' · ترتیبی'}
                                    {tm.retriedRequests > 0 ? ` · ${faNum(tm.retriedRequests)} درخواست با تلاش مجدد` : ''}
                                  </div>
                                )}
                                {s.payDiag && s.payDiag.length > 0 && (
                                  <ul className="mt-1 space-y-0.5" dir="ltr">
                                    {s.payDiag.map((d, i) => (
                                      <li key={i} className="text-[10px] text-muted-foreground">
                                        <span dir="rtl" className="text-amber-700 dark:text-amber-400">{d.klass}</span> · sarfasl {d.sarfasl}
                                        {d.side ? ` · ${d.side === 'bed' ? 'بدهکار' : 'بستانکار'}` : ''}
                                        {d.chartHit !== undefined && d.chartHit !== null ? ` · chart:${d.chartHit === 'in' ? 'در چارت' : 'خارج از چارت'}${d.chartForm ? ` (${d.chartForm})` : ''}` : ''}
                                        {' '}· HTTP {d.httpStatus ?? '—'} · {d.bodyType}
                                        {d.keys.length ? `(${d.keys.join(', ')}${d.keyCount > d.keys.length ? ` … کل ${faNum(d.keyCount)} کلید` : ''})` : d.keyCount > 0 ? `(کل ${faNum(d.keyCount)} کلید)` : ''}
                                        {' '}· len {faNum(d.bodyLen)} · received {d.received ?? '—'} · extracted {faNum(d.extracted)} · customers {faNum(d.customers)}
                                        {d.attempts !== undefined && d.attempts > 1 ? ` · attempts ${faNum(d.attempts)}` : ''}
                                        {d.httpMs !== undefined && d.httpMs >= 0 ? ` · http ${faNum(d.httpMs)}ms` : ''}
                                        <span dir="rtl" className="block">{d.reason}</span>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                                {s.failedSarfasls && s.failedSarfasls.length > 0 && (
                                  <span dir="rtl" className="mt-1 block text-[10px] text-red-700 dark:text-red-400">
                                    سرفصل‌های ناموفق این اجرا ({faNum(s.failedSarfasls.length)}): {s.failedSarfasls.join('، ')} — اجرای بعدی دوباره درخواست می‌کند
                                  </span>
                                )}
                                {/* Phase 17 (mission §5.4) — SAFE diagnostics
                                    export (JSON/CSV) — codes/counts/timings
                                    only; no tokens, no PII, no values. */}
                                <div className="mt-1 flex flex-wrap gap-1.5" dir="rtl">
                                  <a
                                    className="inline-flex h-6 items-center rounded border px-2 text-[10px] text-muted-foreground hover:bg-accent"
                                    href="/api/admin/holoo/paydiag?format=json"
                                    download="holoo-paydiag.json"
                                  >
                                    دریافت خروجی دیاگنوستیک (JSON)
                                  </a>
                                  <a
                                    className="inline-flex h-6 items-center rounded border px-2 text-[10px] text-muted-foreground hover:bg-accent"
                                    href="/api/admin/holoo/paydiag?format=csv"
                                    download="holoo-paydiag.csv"
                                  >
                                    دریافت خروجی دیاگنوستیک (CSV)
                                  </a>
                                </div>
                              </details>
                            )
                          })()}
                          {key === 'invoices' && s.windows && s.windows.length > 0 && (
                            <details className="max-w-64">
                              <summary className="cursor-pointer text-[10px] text-muted-foreground">
                                {faNum(s.windows.filter((w) => w.status === 'success').length)} بازه موفق از {faNum(s.windows.length)} بازه — جزئیات
                              </summary>
                              <ul className="mt-1 space-y-0.5" dir="ltr">
                                {s.windows.map((w, i) => (
                                  <li key={i} className={w.status === 'error' ? 'text-red-700 dark:text-red-400' : 'text-muted-foreground'}>
                                    {w.from}..{w.to} · {w.status === 'error' ? `خطا (${w.errorKind ?? '؟'})` : `${faNum(w.valid)} رکورد`} · {faNum(w.fetchMs)}ms
                                  </li>
                                ))}
                              </ul>
                            </details>
                          )}
                          {key === 'payments' && s.noSarfasl !== undefined && s.noSarfasl > 0 && (
                            <span className="max-w-64 text-[10px] leading-4 text-muted-foreground">
                              {faNum(s.noSarfasl)} مشتری بدون کد سرفصل — درخواستی برایشان ارسال نشد
                              {s.sarfaslBed !== undefined || s.sarfaslBes !== undefined
                                ? ` (سرفصل: ${faNum(s.sarfaslBed ?? 0)} بدهکار / ${faNum(s.sarfaslBes ?? 0)} بستانکار)`
                                : ''}
                            </span>
                          )}
                          {key === 'payments' && (s.fetchErrors ?? 0) > 0 && (
                            <span className="max-w-64 text-[10px] leading-4 text-red-700 dark:text-red-400">
                              خطای دریافت درخواست‌ها: {faNum(s.fetchErrors ?? 0)}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      {/* Phase 15.6 — the retrieval strategy (honest
                          disclosure: 'دریافت کامل' re-reads everything on
                          the network; 'پنجرهٔ افزایشی' reads only a bounded
                          window; the payments strategies per-account). */}
                      <TableCell className="text-xs">
                        {s.strategy ? (
                          <span
                            className={
                              s.strategy === 'full' || s.strategy === 'full-lookback' || s.strategy === 'full-accounts' || s.strategy === 'window-fallback'
                                ? 'text-amber-700 dark:text-amber-400'
                                : 'text-emerald-700 dark:text-emerald-400'
                            }
                          >
                            {STRATEGY_FA[s.strategy] ?? s.strategy}
                          </span>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      {/* ── Phase 15.7 (Task 2.2) — the checkpoint write's OWN
                          state, independent of the fetch/processing status:
                          ذخیره شد / خطای ذخیره — a failed write demoted the
                          section to ناقص and the next run re-covers the
                          window idempotently. */}
                      <TableCell className="text-xs">
                        {s.checkpoint === 'saved' && <span className="text-emerald-700 dark:text-emerald-400">ذخیره شد</span>}
                        {s.checkpoint === 'checkpoint_failed' && <span className="font-medium text-red-700 dark:text-red-400">خطای ذخیره ایستگاه</span>}
                        {!s.checkpoint && '—'}
                      </TableCell>
                      <TableCell className="text-xs">{faNum(s.received)}</TableCell>
                      <TableCell className="text-xs">{faNum(s.valid)}</TableCell>
                      <TableCell className="text-xs">{s.duplicates > 0 ? <span className="text-amber-600 dark:text-amber-400">{faNum(s.duplicates)}</span> : faNum(0)}</TableCell>
                      <TableCell className="text-xs">{faNum(s.checked)}</TableCell>
                      <TableCell className="text-xs">{faNum(s.created)}</TableCell>
                      <TableCell className="text-xs">{faNum(s.updated)}</TableCell>
                      <TableCell className="text-xs">{faNum(s.unchanged)}</TableCell>
                      <TableCell className="text-xs">{faNum(s.skipped)}</TableCell>
                      <TableCell className="text-xs">{s.recordErrors > 0 ? <span className="font-medium text-red-700 dark:text-red-400">{faNum(s.recordErrors)}</span> : faNum(0)}</TableCell>
                      <TableCell dir="ltr" className="text-xs">{faNum(s.fetchMs)}</TableCell>
                      <TableCell dir="ltr" className="text-xs">{s.httpStatus !== null ? s.httpStatus : '—'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {/* pagination warnings — one per source with STRONG evidence */}
              {Object.entries(sync.lastRun.sections)
                .filter(([, s]) => s.pagination?.suspectedIncomplete)
                .map(([key, s]) => (
                  <div key={`pag-${key}`} className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>
                      <b>{SECTION_FA[key] ?? key}:</b> {s.pagination?.note} (نشانه‌ها: {s.pagination?.signals.join('، ') || '—'})
                    </span>
                  </div>
                ))}
              {sync.lastRun.status === 'partial' && (
                <p className="text-xs text-muted-foreground">
                  این اجرا <b>ناقص</b> بوده است — دست‌کم یک منبع سالم کار کرده و داده‌های قبلی حفظ شده‌اند؛ جزئیات خطاها در جدول تاریخچه پایین است.
                </p>
              )}
            </div>
          ) : sync?.lastRun ? (
            <p className="text-xs text-muted-foreground">
              گزارش این اجرا به تفکیک منبع ثبت نشده است (گزارش قدیمی) — آمار کلی همان ردیف بالا معتبر است.
            </p>
          ) : null}
          {sync?.lastSuccess ? (
            <p className="text-xs text-muted-foreground">
              آخرین همگام‌سازی موفق (کامل — همهٔ منابع، نه تک‌منبع): {faDateTime(sync.lastSuccess.startedAt)} · بررسی‌شده {faNum(sync.lastSuccess.checked)} · جدید{' '}
              {faNum(sync.lastSuccess.created)} · ویرایش {faNum(sync.lastSuccess.updated)} — وضعیت هر منبع در جدول بالا مستقل ثبت می‌شود
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">هنوز همگام‌سازی کاملاً موفقی ثبت نشده است.</p>
          )}
          {!sync?.lastRun && <p className="text-xs text-muted-foreground">هنوز سینکی اجرا نشده است.</p>}
          {/* ── Phase 15.6: the durable per-source incremental state ──────
              checkpoints, last success/attempt per source, and the
              AUTHORIZED reset (next run = full fetch; no business data
              touched). */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground">ایستگاه‌های سینک افزایشی (پایدار — از ری‌استارت/ارتقا زنده می‌ماند):</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void resetCheckpoints()}
                disabled={resetting || !(sync?.sources ?? []).some((x) => x.checkpoint)}
              >
                {resetting ? <Loader2 className="ml-2 h-4 w-4 animate-spin" /> : null}
                بازنشانی همهٔ ایستگاه‌ها (اجرای بعدی کامل)
              </Button>
            </div>
            {(sync?.sources ?? []).length > 0 ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>منبع</TableHead>
                    <TableHead>لبهٔ پنجره تا</TableHead>
                    <TableHead>آخرین دریافت کامل</TableHead>
                    <TableHead>آخرین موفقیت</TableHead>
                    <TableHead>آخرین تلاش</TableHead>
                    <TableHead>بازنشانی</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sync!.sources!.map((src) => (
                    <TableRow key={src.source}>
                      <TableCell className="text-xs font-medium">{SECTION_FA[src.source] ?? src.source}</TableCell>
                      <TableCell dir="ltr" className="text-xs">
                        {src.checkpoint?.windowTo ?? '—'}
                      </TableCell>
                      <TableCell className="text-xs">
                        {src.checkpoint?.lastFullAt ? faDateTime(src.checkpoint.lastFullAt) : 'هنوز کامل دریافت نشده'}
                      </TableCell>
                      <TableCell className="text-xs">{src.lastSuccessAt ? faDateTime(src.lastSuccessAt) : '—'}</TableCell>
                      <TableCell className="text-xs">{src.lastAttemptAt ? faDateTime(src.lastAttemptAt) : '—'}</TableCell>
                      <TableCell>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-[10px]"
                          onClick={() => void resetCheckpoints(src.source)}
                          disabled={resetting || !src.checkpoint}
                        >
                          بازنشانی
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : (
              <p className="text-xs text-muted-foreground">
                هنوز ایستگاهی ثبت نشده است — اولین اجرای هر منبع کامل دریافت می‌کند و بعد از موفقیت ایستگاه می‌سازد.
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              ایستگاه فقط بعد از پردازش موفق همان منبع جلو می‌رود؛ اجرا یا منبع ناموفق ایستگاه خود را جلو نمی‌برد و هرگز روی منبع‌های دیگر اثر نمی‌گذارد.
            </p>
          </div>
          {sync?.recentLogs && sync.recentLogs.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>زمان</TableHead>
                  <TableHead>نوع</TableHead>
                  <TableHead>وضعیت</TableHead>
                  <TableHead>مدت</TableHead>
                  <TableHead>آمار</TableHead>
                  <TableHead>خطاها</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sync.recentLogs.map((l) => (
                  <TableRow key={l.id}>
                    <TableCell className="text-xs">{faDateTime(l.startedAt)}</TableCell>
                    <TableCell className="text-xs">{KIND_FA[l.kind] ?? l.kind}</TableCell>
                    <TableCell>
                      <StatusBadge status={l.status} />
                    </TableCell>
                    <TableCell className="text-xs">{faDuration(l.durationMs)}</TableCell>
                    <TableCell className="text-xs">
                      +{faNum(l.created)} / ~{faNum(l.updated)} / ={faNum(l.unchanged)}
                    </TableCell>
                    <TableCell className="max-w-80 text-xs text-muted-foreground">
                      {l.errorsTotal !== null && l.errorsTotal > 0 ? (
                        <>
                          {l.errors.length ? l.errors.join(' | ').slice(0, 200) : '—'}
                          {l.errorsTotal > l.errors.length && (
                            <span className="text-amber-600 dark:text-amber-400"> (+{faNum(l.errorsTotal - l.errors.length)} خطای ثبت‌نشده در فهرست)</span>
                          )}
                        </>
                      ) : l.errors.length ? (
                        l.errors.join(' | ').slice(0, 200)
                      ) : (
                        '—'
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* ── products (synced, read-only) ────────────────────────────── */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">کالاهای همگام‌شده از هلو</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex gap-2">
            <Input
              value={productQuery}
              onChange={(e) => setProductQuery(e.target.value)}
              placeholder="جستجو بر اساس نام / کد / گروه…"
              className="max-w-xs"
            />
            <Button variant="outline" onClick={loadProducts} disabled={productsLoading}>
              {productsLoading ? <Loader2 className="ml-2 h-4 w-4 animate-spin" /> : <Search className="ml-2 h-4 w-4" />}
              {products === null ? 'نمایش' : 'بستن'}
            </Button>
          </div>
          {products !== null && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>کد</TableHead>
                  <TableHead>نام</TableHead>
                  <TableHead>گروه</TableHead>
                  <TableHead>واحد</TableHead>
                  <TableHead>قیمت فروش</TableHead>
                  <TableHead>وضعیت</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {products.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="py-6 text-center text-xs text-muted-foreground">
                      چیزی یافت نشد — ابتدا سینک را اجرا کنید.
                    </TableCell>
                  </TableRow>
                )}
                {products.map((p) => (
                  <TableRow key={p.erpCode}>
                    <TableCell dir="ltr" className="font-mono text-xs">{p.code ?? '—'}</TableCell>
                    <TableCell className="text-xs">{p.name}</TableCell>
                    <TableCell className="text-xs">{p.group ?? '—'}</TableCell>
                    <TableCell className="text-xs">{p.few ?? '—'}</TableCell>
                    <TableCell dir="ltr" className="text-xs">{p.sellPrice !== null ? faNum(p.sellPrice) : '—'}</TableCell>
                    <TableCell>
                      <Badge variant={p.active ? 'default' : 'secondary'}>{p.active ? 'فعال' : 'غیرفعال'}</Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
          <p className="text-xs text-muted-foreground">
            دادهٔ کالاها متعلق به هلو است و فقط از طریق سینک به‌روز می‌شود؛ در MedPad قابل ویرایش نیست.
          </p>
        </CardContent>
      </Card>
    </div>
  )
}
