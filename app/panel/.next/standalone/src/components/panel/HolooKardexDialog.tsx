'use client'

import { useCallback, useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent } from '@/components/ui/card'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { AlertTriangle, CalendarRange, FileText, RefreshCw, X } from 'lucide-react'
import { faDateTime } from '@/lib/realtime'

/**
 * Phase 15.2 (Task 76) — the LIVE Holoo account statement (کاردکس) dialog
 * for Customer 360. Fetches /api/customers/[id]/holoo-statement (the
 * admin-authenticated server-side route that calls the VERIFIED live
 * Report/GetSarfasl + Report/GetKardexSarfasl endpoints — the browser never
 * talks to Holoo directly and no token ever reaches this component).
 *
 * The dialog renders the panel's Persian RTL design system and is usable
 * on both desktop (wide two-column header + table) and mobile (the table
 * scrolls horizontally; the summary cards stack).
 *
 * Financial display convention (documented in src/lib/holoo-kardex.ts):
 *   · بدهکار (Bed, debit) and بستانکار (Bes, credit) are shown as their
 *     exact integer Rial amounts;
 *   · the مانده (running balance) column is positive = بدهکار (net owes
 *     us), negative = بستانکار — signed and color-coded;
 *   · «مانده فعلی» is the AUTHORITATIVE GetSarfasl price and is shown
 *     SEPARATELY from «جمع بازهٔ نمایش» (the sums of the rows the date
 *     range is currently showing) so the two are never conflated.
 */

interface StatementRowDto {
  code: string | null
  dateStr: string | null
  dateIso: string | null
  bed: number
  bes: number
  comment: string
  balance: number
}

interface StatementData {
  ok: true
  available: true
  account: { code: string; source: string; sourceFa: string; erpCode: string }
  balance: { price: number; name: string; fetchedAt: string; sourceFa: string } | null
  statement: {
    rows: StatementRowDto[]
    order: string
    openingBalance: number | null
    anchored: boolean
    fullNet: number
    fullTotals: { bed: number; bes: number; net: number }
    rangeTotals: { bed: number; bes: number; net: number }
    receivedCount: number
    undatedRows: number
  }
  range: { from: string | null; to: string | null }
  cache: { hit: boolean; ageSec: number | null; ttlSec: number; refreshed: boolean }
  fetchedAt: string
  warnings: string[]
}

interface Unavailable {
  ok: true
  available: false
  reason: string
  reasonFa: string
}

interface ErrBody {
  ok: false
  available?: false
  errorKind?: string
  error?: string
}

const fa = (n: number) => n.toLocaleString('fa-IR')
const faSigned = (n: number) => `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('fa-IR')}`

/** compact Persian (Jalali) date for the table — "۱۴۰۵/۰۹/۲۱" */
function faDay(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString('fa-IR-u-ca-persian', {
      year: 'numeric', month: '2-digit', day: '2-digit',
    })
  } catch {
    return iso
  }
}

const errorFa = (kind: string | undefined): string => {
  switch (kind) {
    case 'timeout': return 'مهلت پاسخ سرویس هلو به پایان رسید'
    case 'auth': return 'هلو اعتبارنامه را نپذیرفت — کاربر/رمز/پایگاه داده را بررسی کنید'
    case 'not-configured': return 'تنظیمات اتصال هلو کامل نیست'
    case 'network': return 'ارتباط با سرویس هلو برقرار نشد'
    default: return ''
  }
}

export default function HolooKardexDialog({
  customerId, open, onClose,
}: {
  customerId: string
  open: boolean
  onClose: () => void
}) {
  const [loading, setLoading] = useState(false)
  const [busyRefresh, setBusyRefresh] = useState(false)
  const [data, setData] = useState<StatementData | null>(null)
  const [unavailable, setUnavailable] = useState<Unavailable | null>(null)
  const [error, setError] = useState<{ kind?: string; message: string } | null>(null)
  const [fromJ, setFromJ] = useState('')
  const [toJ, setToJ] = useState('')
  const [rangeErr, setRangeErr] = useState<string | null>(null)

  const load = useCallback(
    async (refresh = false) => {
      setLoading(true)
      setError(null)
      try {
        const q = new URLSearchParams()
        if (fromJ.trim()) q.set('from', fromJ.trim())
        if (toJ.trim()) q.set('to', toJ.trim())
        if (refresh) q.set('refresh', '1')
        const res = await fetch(`/api/customers/${customerId}/holoo-statement?${q}`, { cache: 'no-store' })
        const body = (await res.json()) as StatementData | Unavailable | ErrBody
        if (res.ok && body.ok && body.available) {
          setData(body as StatementData)
          setUnavailable(null)
        } else if (res.ok && body.ok && !body.available) {
          setUnavailable(body as Unavailable)
          setData(null)
        } else {
          const e = body as ErrBody
          const kind = e.errorKind
          setError({
            kind,
            message: e.error ?? errorFa(kind) ?? 'خطا در دریافت صورت‌حساب از هلو',
          })
        }
      } catch {
        setError({ message: 'ارتباط با سرور مدپد برقرار نشد' })
      } finally {
        setLoading(false)
      }
    },
    [customerId, fromJ, toJ],
  )

  // fetch on open (once per open — no polling, no hammering)
  const [fetchedForOpen, setFetchedForOpen] = useState(false)
  useEffect(() => {
    if (open && !fetchedForOpen) {
      setFetchedForOpen(true)
      void load(false)
    } else if (!open && fetchedForOpen) {
      setFetchedForOpen(false)
    }
  }, [open, fetchedForOpen, load])

  const applyRange = () => {
    const jRe = /^[0-9۰-۹٠-٩]{4}\s*[/\-\.]\s*[0-9۰-۹٠-٩]{1,2}\s*[/\-\.]\s*[0-9۰-۹٠-٩]{1,2}$/
    if (fromJ.trim() && !jRe.test(fromJ.trim())) {
      setRangeErr('«از» باید تاریخ شمسی به شکل ۱۴۰۵/۰۹/۲۱ باشد')
      return
    }
    if (toJ.trim() && !jRe.test(toJ.trim())) {
      setRangeErr('«تا» باید تاریخ شمسی به شکل ۱۴۰۵/۰۹/۲۱ باشد')
      return
    }
    setRangeErr(null)
    void load(false)
  }

  const clearRange = () => {
    setFromJ(''); setToJ(''); setRangeErr(null)
    void load(false)
  }

  const refreshNow = async () => {
    setBusyRefresh(true)
    try { await load(true) } finally { setBusyRefresh(false) }
  }

  // display newest-first (the API payload is chronological)
  const rows = data ? [...data.statement.rows].reverse() : []
  const st = data?.statement
  const ranged = data ? data.range.from !== null || data.range.to !== null : false

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent dir="rtl" className="w-[95vw] max-w-5xl max-h-[92vh] overflow-hidden flex flex-col gap-3 p-4 sm:p-6">
        <DialogHeader className="flex-row items-center gap-2 space-y-0 text-right">
          <DialogTitle className="flex items-center gap-2 text-base">
            <FileText className="size-4" />
            صورت‌حساب هلو (کاردکس سرفصل)
          </DialogTitle>
          {data && (
            <Badge variant="outline" className="num" dir="ltr">
              {data.account.code}
            </Badge>
          )}
          {data && <Badge variant="secondary">{data.account.sourceFa}</Badge>}
          <Button variant="ghost" size="icon" className="mr-auto" onClick={onClose} aria-label="بستن">
            <X className="size-4" />
          </Button>
        </DialogHeader>

        {loading && (
          <div className="py-10 text-center text-sm text-muted-foreground">
            در حال دریافت از سرویس هلو…
          </div>
        )}

        {!loading && unavailable && (
          <div className="rounded-lg border border-dashed p-6 text-center">
            <AlertTriangle className="mx-auto mb-2 size-6 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">{unavailable.reasonFa}</p>
          </div>
        )}

        {!loading && error && (
          <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-6 text-center">
            <AlertTriangle className="mx-auto mb-2 size-6 text-destructive" />
            <p className="text-sm">{error.message}</p>
            <Button variant="outline" size="sm" className="mt-3" onClick={() => void load(false)}>
              <RefreshCw className="ml-1 size-3" /> تلاش دوباره
            </Button>
          </div>
        )}

        {!loading && data && (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            {/* ── authoritative balance + refresh time ── */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <Card className="border/60">
                <CardContent className="p-3">
                  <p className="text-[11px] text-muted-foreground">مانده فعلی (GetSarfasl)</p>
                  <p
                    className={`num text-lg font-extrabold ${data.balance ? (data.balance.price > 0 ? 'text-destructive' : data.balance.price < 0 ? 'text-success' : '') : 'text-muted-foreground'}`}
                    dir="ltr"
                  >
                    {data.balance ? faSigned(data.balance.price) : '—'}
                  </p>
                  {!data.balance && (
                    <p className="text-[11px] text-muted-foreground">در دسترس نیست — ستون مانده نسبی است</p>
                  )}
                </CardContent>
              </Card>
              <Card className="border/60">
                <CardContent className="p-3">
                  <p className="text-[11px] text-muted-foreground">جمع بازهٔ نمایش {ranged ? '(فیلترداده)' : '(همهٔ ردیف‌ها)'}</p>
                  <p className="num text-lg font-extrabold" dir="ltr">
                    {faSigned(st!.rangeTotals.net)}
                  </p>
                  <p className="text-[11px] text-muted-foreground num" dir="ltr">
                    بدهکار {fa(st!.rangeTotals.bed)} · بستانکار {fa(st!.rangeTotals.bes)}
                  </p>
                </CardContent>
              </Card>
              <Card className="border/60">
                <CardContent className="p-3">
                  <p className="text-[11px] text-muted-foreground">آخرین به‌روزرسانی موفق</p>
                  <p className="text-sm font-bold">{faDateTime(data.fetchedAt)}</p>
                  <p className="text-[11px] text-muted-foreground">
                    {data.cache.hit ? `کش (${data.cache.ageSec ?? 0} ثانیهٔ پیش · سقف ${data.cache.ttlSec} ثانیه)` : 'خوانش زنده از هلو'}
                    {data.cache.refreshed ? ' · نوسازی صریح' : ''}
                  </p>
                </CardContent>
              </Card>
            </div>

            {(data.warnings.length > 0 || !st!.anchored) && (
              <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs leading-relaxed">
                {!st!.anchored && (
                  <p>
                    ستون مانده «نسبی» است — مانده قطعی سرفصل از Report/GetSarfasl در دسترس نبود و
                    مانده‌ها از قدیمی‌ترین ردیفِ دریافتی جمع شده‌اند؛ مانده واقعی حساب نیست.
                  </p>
                )}
                {data.warnings.map((w, i) => (
                  <p key={i}>{w}</p>
                ))}
              </div>
            )}

            {/* ── date range + refresh ── */}
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex items-center gap-2">
                <CalendarRange className="size-4 text-muted-foreground" />
                <div className="flex items-center gap-1.5">
                  <div>
                    <Label htmlFor="kd-from" className="text-[11px] text-muted-foreground">از (شمسی)</Label>
                    <Input
                      id="kd-from"
                      value={fromJ}
                      onChange={(e) => setFromJ(e.target.value)}
                      placeholder="۱۴۰۵/۰۹/۲۱"
                      className="num h-8 w-28 text-center text-xs"
                      dir="ltr"
                      inputMode="numeric"
                    />
                  </div>
                  <div>
                    <Label htmlFor="kd-to" className="text-[11px] text-muted-foreground">تا (شمسی)</Label>
                    <Input
                      id="kd-to"
                      value={toJ}
                      onChange={(e) => setToJ(e.target.value)}
                      placeholder="۱۴۰۵/۱۰/۲۱"
                      className="num h-8 w-28 text-center text-xs"
                      dir="ltr"
                      inputMode="numeric"
                    />
                  </div>
                </div>
              </div>
              <Button size="sm" variant="outline" onClick={applyRange} className="h-8">اعمال بازه</Button>
              {(ranged || fromJ || toJ) && (
                <Button size="sm" variant="ghost" onClick={clearRange} className="h-8">حذف بازه</Button>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={() => void refreshNow()}
                disabled={busyRefresh}
                className="mr-auto h-8"
              >
                <RefreshCw className={`ml-1 size-3 ${busyRefresh ? 'animate-spin' : ''}`} />
                نوسازی از هلو
              </Button>
            </div>
            {rangeErr && <p className="text-xs text-destructive">{rangeErr}</p>}

            {/* ── the statement table ── */}
            <div className="min-h-0 flex-1">
              <ScrollArea className="h-full max-h-[46vh] rounded-md border">
                <table className="w-full min-w-[560px] text-xs">
                  <thead className="sticky top-0 z-10 bg-muted/95 backdrop-blur">
                    <tr className="text-right">
                      <th className="px-2 py-2 font-medium">تاریخ</th>
                      <th className="px-2 py-2 font-medium">شرح</th>
                      <th className="px-2 py-2 text-left font-medium">بدهکار</th>
                      <th className="px-2 py-2 text-left font-medium">بستانکار</th>
                      <th className="px-2 py-2 text-left font-medium">مانده</th>
                    </tr>
                  </thead>
                  <tbody>
                    {st!.openingBalance !== null && (
                      <tr className="border-b bg-muted/40">
                        <td colSpan={4} className="px-2 py-1.5 text-muted-foreground">مانده ابتدای داده‌های دریافتی</td>
                        <td className="num px-2 py-1.5 text-left font-bold" dir="ltr">{faSigned(st!.openingBalance)}</td>
                      </tr>
                    )}
                    {rows.length === 0 && (
                      <tr>
                        <td colSpan={5} className="px-2 py-8 text-center text-muted-foreground">
                          در این بازه تراکنشی ثبت نشده است
                        </td>
                      </tr>
                    )}
                    {rows.map((r, i) => (
                      <tr key={`${r.code ?? 'x'}-${i}-${r.dateStr ?? ''}`} className="border-b last:border-0 hover:bg-muted/30">
                        <td className="whitespace-nowrap px-2 py-1.5 num" dir="ltr">
                          {r.dateIso ? faDay(r.dateIso) : (r.dateStr ?? '—')}
                        </td>
                        <td className="max-w-[280px] truncate px-2 py-1.5" title={r.comment}>
                          {r.comment || '—'}
                          {r.code && <span className="mr-1 text-[10px] text-muted-foreground num" dir="ltr">#{r.code}</span>}
                        </td>
                        <td className="num whitespace-nowrap px-2 py-1.5 text-left" dir="ltr">{r.bed ? fa(r.bed) : ''}</td>
                        <td className="num whitespace-nowrap px-2 py-1.5 text-left" dir="ltr">{r.bes ? fa(r.bes) : ''}</td>
                        <td className={`num whitespace-nowrap px-2 py-1.5 text-left font-semibold ${r.balance < 0 ? 'text-success' : ''}`} dir="ltr">
                          {faSigned(r.balance)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="sticky bottom-0 bg-muted/95">
                    <tr>
                      <td colSpan={2} className="px-2 py-1.5 text-muted-foreground">
                        {fa(rows.length)} ردیف {ranged ? 'در بازه' : '(همه)'} از {fa(st!.receivedCount)} رکورد دریافتی
                      </td>
                      <td className="num px-2 py-1.5 text-left font-bold" dir="ltr">{fa(st!.rangeTotals.bed)}</td>
                      <td className="num px-2 py-1.5 text-left font-bold" dir="ltr">{fa(st!.rangeTotals.bes)}</td>
                      <td className="num px-2 py-1.5 text-left font-bold" dir="ltr">{faSigned(st!.rangeTotals.net)}</td>
                    </tr>
                  </tfoot>
                </table>
              </ScrollArea>
            </div>

            <p className="text-[11px] leading-relaxed text-muted-foreground">
              مانده مثبت = بدهکار (این حساب به ما بدهکار است) · مانده منفی = بستانکار ·
              «جمع بازهٔ نمایش» فقط جمع ردیف‌های نمایان است و با «مانده فعلی» (قیمت قطعی سرفصل از
              GetSarfasl) متفاوت است · مانده ابتدای داده‌ها از تفاضل مانده قطعی و گردش کل رکوردهای
              دریافتی محاسبه می‌شود و اگر داده‌های قدیمی‌تر در هلو موجود باشد، مقدار آن متفاوت خواهد بود.
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
