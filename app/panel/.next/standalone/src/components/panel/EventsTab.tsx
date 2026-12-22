'use client'

import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'

/**
 * Mission item 10 — «گزارش رویدادها»: the admin's operational event report.
 *
 * COMBINABLE filters (the mission's example — «رویدادهای ناموفق چک‌اوت یک
 * بازاریاب در یک روز مشخص» — is one selection in this UI):
 *   rep · day range · category (ویزیت/همگام‌سازی/حساب/اعلان/مکان‌یابی) ·
 *   check-in vs check-out · success/failed · free text (error code,
 *   related id, message). Paginated (100/page, bounded).
 *
 * Every row shows the DEVICE time and the SERVER time separately when the
 * device reported one, the status, the safe message and the related record
 * id. No secrets are ever present (write sites enforce it).
 */

interface OpEventRow {
  id: string
  employeeId: string | null
  type: string
  status: string
  deviceAt: string | null
  serverAt: string
  errorCode: string | null
  message: string | null
  relatedType: string | null
  relatedId: string | null
  attempt: number | null
  appVersion: string | null
}

interface EmployeeLite {
  id: string
  name: string
}

const TYPE_LABELS: Record<string, string> = {
  'checkin': 'چک‌این',
  'checkout': 'چک‌اوت',
  'checkin.rejected': 'چک‌این ردشد',
  'checkout.rejected': 'چک‌اوت ردشد',
  'report.edit': 'ویرایش گزارش',
  'login': 'ورود',
  'queue.enqueued': 'ورود به صف',
  'queue.delivered': 'تحویل از صف',
  'queue.rejected': 'رد شدن از صف',
  'queue.retry': 'تلاش مجدد صف',
  'queue.dropped': 'پاک‌سازی صف',
  'notif.shown': 'نمایش اعلان',
  'notif.display_failed': 'شکست نمایش اعلان',
  'permission.location': 'مجوز مکان‌یابی',
}

function typeLabel(t: string): string {
  return TYPE_LABELS[t] ?? t
}

function faDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString('fa-IR', { dateStyle: 'short', timeStyle: 'short' })
  } catch {
    return iso
  }
}

function faTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return iso
  }
}

export default function EventsTab({ refreshKey }: { refreshKey: number }) {
  const [rows, setRows] = useState<OpEventRow[]>([])
  const [employees, setEmployees] = useState<EmployeeLite[]>([])
  const [total, setTotal] = useState(0)
  const [pages, setPages] = useState(1)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(true)
  const [expanded, setExpanded] = useState<string | null>(null)

  // combinable filters
  const [fEmp, setFEmp] = useState('all')
  const [fFrom, setFFrom] = useState('')
  const [fTo, setFTo] = useState('')
  const [fKind, setFKind] = useState('all')
  const [fOp, setFOp] = useState('all')
  const [fStatus, setFStatus] = useState('all')
  const [fQ, setFQ] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const params = new URLSearchParams()
      if (fEmp !== 'all') params.set('employeeId', fEmp)
      if (fFrom) params.set('from', fFrom)
      if (fTo) params.set('to', fTo)
      if (fKind !== 'all') params.set('kind', fKind)
      if (fOp !== 'all') params.set('op', fOp)
      if (fStatus !== 'all') params.set('status', fStatus)
      if (fQ.trim()) params.set('q', fQ.trim())
      params.set('page', String(page))
      const res = await fetch(`/api/admin/events?${params.toString()}`, { cache: 'no-store' })
      const data = await res.json()
      if (data.ok) {
        setRows(data.events)
        setEmployees(data.employees)
        setTotal(data.total)
        setPages(data.pages)
      }
    } finally {
      setLoading(false)
    }
  }, [fEmp, fFrom, fTo, fKind, fOp, fStatus, fQ, page])

  useEffect(() => {
    void load()
  }, [load, refreshKey])

  const empName = (id: string | null) =>
    id === null ? '—' : employees.find((e) => e.id === id)?.name ?? 'مدرپ حذف‌شده'

  return (
    <div className="space-y-3">
      {/* ── combinable filters ── */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6" data-testid="events-filters">
        <div className="space-y-1">
          <Label className="text-xs">مدرپ</Label>
          <Select value={fEmp} onValueChange={(v) => { setFEmp(v); setPage(1) }}>
            <SelectTrigger data-testid="events-filter-employee"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">همه</SelectItem>
              {employees.map((e) => (
                <SelectItem key={e.id} value={e.id}>{e.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label className="text-xs">از تاریخ</Label>
          <Input type="date" dir="ltr" className="text-left" value={fFrom} onChange={(e) => { setFFrom(e.target.value); setPage(1) }} data-testid="events-filter-from" />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">تا تاریخ</Label>
          <Input type="date" dir="ltr" className="text-left" value={fTo} onChange={(e) => { setFTo(e.target.value); setPage(1) }} data-testid="events-filter-to" />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">دسته</Label>
          <Select value={fKind} onValueChange={(v) => { setFKind(v); setFOp('all'); setPage(1) }}>
            <SelectTrigger data-testid="events-filter-kind"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">همه</SelectItem>
              <SelectItem value="visit">ویزیت (چک‌این/چک‌اوت)</SelectItem>
              <SelectItem value="sync">همگام‌سازی و صف</SelectItem>
              <SelectItem value="account">حساب</SelectItem>
              <SelectItem value="notif">اعلان‌ها</SelectItem>
              <SelectItem value="location">مکان‌یابی</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label className="text-xs">عملیات</Label>
          <Select value={fOp} onValueChange={(v) => { setFOp(v); setFKind('all'); setPage(1) }}>
            <SelectTrigger data-testid="events-filter-op"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">همه</SelectItem>
              <SelectItem value="checkin">فقط چک‌این</SelectItem>
              <SelectItem value="checkout">فقط چک‌اوت</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label className="text-xs">وضعیت</Label>
          <Select value={fStatus} onValueChange={(v) => { setFStatus(v); setPage(1) }}>
            <SelectTrigger data-testid="events-filter-status"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">همه</SelectItem>
              <SelectItem value="success">موفق</SelectItem>
              <SelectItem value="failed">ناموفق</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1 sm:col-span-2 lg:col-span-4">
          <Label className="text-xs">جست‌وجو (کد خطا / شناسهٔ رکورد / پیام)</Label>
          <Input
            value={fQ}
            onChange={(e) => { setFQ(e.target.value); setPage(1) }}
            placeholder="مثلاً geo-radius یا شناسهٔ گزارش"
            data-testid="events-filter-q"
          />
        </div>
        <div className="flex items-end gap-2 lg:col-span-2">
          <Button variant="outline" size="sm" onClick={() => { setFEmp('all'); setFFrom(''); setFTo(''); setFKind('all'); setFOp('all'); setFStatus('all'); setFQ(''); setPage(1) }}>
            پاک‌کردن فیلترها
          </Button>
        </div>
      </div>

      <p className="text-xs text-muted-foreground" data-testid="events-total">
        {total.toLocaleString('fa-IR')} رویداد · صفحهٔ {page.toLocaleString('fa-IR')} از {pages.toLocaleString('fa-IR')}
      </p>

      <ScrollArea className="h-[calc(100vh-330px)] min-h-[300px] rounded-md border p-2">
        {loading ? (
          <p className="p-4 text-sm text-muted-foreground" data-testid="events-loading">در حال بارگذاری…</p>
        ) : rows.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground" data-testid="events-empty">
            رویدادی با این فیلترها یافت نشد.
          </p>
        ) : (
          <div className="space-y-1.5">
            {rows.map((r) => (
              <button
                key={r.id}
                onClick={() => setExpanded(expanded === r.id ? null : r.id)}
                className={`w-full rounded-lg border p-2.5 text-right transition-colors hover:bg-accent ${
                  r.status === 'failed' ? 'border-rose-200 bg-rose-50/50' : ''
                }`}
                data-testid={`event-row-${r.id}`}
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                  <span
                    className={`rounded px-1.5 py-0.5 text-xs font-medium ${
                      r.status === 'failed' ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'
                    }`}
                    data-testid={`event-status-${r.id}`}
                  >
                    {r.status === 'failed' ? 'ناموفق' : 'موفق'}
                  </span>
                  <span className="font-medium">{typeLabel(r.type)}</span>
                  <span className="text-xs text-muted-foreground">— {empName(r.employeeId)}</span>
                  <span className="mr-auto text-xs text-muted-foreground" data-testid={`event-time-${r.id}`}>
                    سرور: {faDateTime(r.serverAt)}
                    {r.deviceAt ? ` · دستگاه: ${faDateTime(r.deviceAt)}` : ''}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                  {r.errorCode && (
                    <span className="rounded bg-rose-100 px-1 text-rose-700" data-testid={`event-code-${r.id}`}>
                      {r.errorCode}
                    </span>
                  )}
                  {r.relatedId && <span dir="ltr">{r.relatedType ?? ''} {r.relatedId.slice(0, 14)}</span>}
                  {r.attempt != null && <span>تلاش {r.attempt.toLocaleString('fa-IR')}</span>}
                  {r.appVersion && <span dir="ltr">v{r.appVersion}</span>}
                </div>
                {expanded === r.id && r.message && (
                  <p className="mt-2 rounded bg-background p-2 text-xs leading-6" data-testid={`event-msg-${r.id}`}>
                    {r.message}
                  </p>
                )}
              </button>
            ))}
          </div>
        )}
      </ScrollArea>

      {/* pagination */}
      <div className="flex items-center justify-between">
        <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
          صفحهٔ قبل
        </Button>
        <span className="text-xs text-muted-foreground">
          {page.toLocaleString('fa-IR')} / {pages.toLocaleString('fa-IR')}
        </span>
        <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>
          صفحهٔ بعد
        </Button>
      </div>
    </div>
  )
}
