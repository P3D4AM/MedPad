'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Dialog,
  DialogContent,
  DialogFooter,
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
import { useToast } from '@/hooks/use-toast'
import {
  CalendarClock,
  CalendarPlus,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import type { Employee, PlanPriority, PlanStatus, PlannedVisit } from '@/lib/types'
import CustomerSearchPicker, { type PickedCustomer } from './CustomerSearchPicker'
import { faDate, faTime } from '@/lib/realtime'
import {
  JALALI_MONTH_NAMES,
  dayKeyToJalali,
  faDigits,
  jalaliMonthDayRange,
  jalaliToDayKey,
  jalaliWeekDayIndex,
  jalaliMonthLength,
} from '@/lib/jalali'

/**
 * phase 2 / task 1 — planned-visit management (Persian, RTL).
 *
 * Day view: one server-local day at a time (prev / next / today + a native
 * date box; the selected day is labelled in Jalali through the SAME fa-IR
 * Intl path the rest of the panel uses). Filters: employee, customer,
 * status. Summary chips give the done / remaining / overdue / cancelled
 * counts of the current view — the numbers the feature exists for. Rows
 * clearly separate plan states; overdue scheduled plans are highlighted
 * and every completed plan shows the REAL visit time that completed it.
 * All mutations go through the admin API; the server re-validates
 * everything (this UI never assumes trust).
 *
 * owner fix batch (Nov 2026):
 *  - MONTH CALENDAR: a full Jalali month grid (شنبه…جمعه, RTL, Persian
 *    digits, per-day plan counts, red marking for days with overdue
 *    plans); clicking a day opens it in the day view.
 *  - «امروز» actually works now: the server window carries the REAL
 *    today (window.today) — the old code read the window's own dayKey
 *    (which equals the REQUESTED date, so the button re-selected the
 *    current day and nothing happened).
 *  - «همهٔ روزها» view: a ±۴۵-day window in ONE list — OVERDUE plans are
 *    pinned to the top in their own red section (the owner asked for
 *    overdue plans to be visible across all days) and every row carries
 *    its Jalali date.
 */

const STATUS_META: Record<PlanStatus, { label: string; cls: string }> = {
  scheduled: { label: 'برنامه‌ریزی‌شده', cls: 'bg-primary hover:bg-primary/90' },
  done: { label: 'انجام‌شده', cls: 'bg-emerald-600 hover:bg-emerald-700' },
  cancelled: { label: 'لغوشده', cls: 'bg-gray-400 hover:bg-gray-500' },
  needs_reschedule: { label: 'نیازمند برنامه‌ریزی مجدد', cls: 'bg-warning/100 hover:bg-warning' },
}

const PRIORITY_META: Record<PlanPriority, { label: string; cls: string }> = {
  low: { label: 'اولویت کم', cls: 'bg-gray-100 text-gray-600' },
  normal: { label: 'اولویت معمولی', cls: 'bg-sky-100 text-sky-700' },
  high: { label: 'اولویت مهم', cls: 'bg-rose-100 text-rose-700' },
}

const CUSTOMER_TYPE_LABEL: Record<string, string> = {
  doctor: 'پزشک',
  pharmacy: 'داروخانه',
  clinic: 'کلینیک',
  other: 'سایر',
}

function shiftDay(dayKey: string, days: number): string {
  const d = new Date(`${dayKey}T12:00:00Z`) // noon-UTC keeps the civil date stable
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function isOverdue(p: PlannedVisit, now: number): boolean {
  if (p.status !== 'scheduled') return false
  const end = new Date(p.scheduledAt).getTime() + p.durationMin * 60_000
  return end < now
}

/** «همهٔ روزها» window width around today (the admin API has no span cap). */
const ALL_VIEW_BACK_DAYS = 45
const ALL_VIEW_AHEAD_DAYS = 45

interface FormState {
  employeeId: string
  customerId: string
  scheduledAtLocal: string
  durationMin: string
  priority: PlanPriority
  note: string
}

const EMPTY_FORM: FormState = {
  employeeId: '',
  customerId: '',
  scheduledAtLocal: '',
  durationMin: '30',
  priority: 'normal',
  note: '',
}

/** Phase 19 — the group-planning form (customers accumulate as chips). */
interface GroupFormState {
  title: string
  employeeId: string
  scheduledAtLocal: string
  durationMin: string
  priority: PlanPriority
  note: string
  customers: PickedCustomer[]
}

const EMPTY_GROUP_FORM: GroupFormState = {
  title: '',
  employeeId: '',
  scheduledAtLocal: '',
  durationMin: '30',
  priority: 'normal',
  note: '',
  customers: [],
}

/** Phase 19 — a group row from GET /api/planned-visits/groups. */
interface PlanGroupStatsRow {
  total: number
  created: number
  skipped: number
  plansDone: number
  plansCancelled: number
  plansOpen: number
}
interface PlanGroupRow {
  id: string
  title: string
  employeeId: string
  scheduledAt: string
  scheduledAtLocal: string
  durationMin: number
  priority: string
  note: string | null
  createdAt: string
  employee: { id: string; name: string; username: string; active: boolean }
  items: Array<{
    id: string
    customerId: string
    plannedVisitId: string | null
    status: string
    errorReason: string | null
    customer: { id: string; name: string; type: string }
  }>
  stats: PlanGroupStatsRow
}

export default function PlansTab({ refreshKey }: { refreshKey: number }) {
  const { toast } = useToast()
  const [plans, setPlans] = useState<PlannedVisit[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [serverToday, setServerToday] = useState<string | null>(null)

  // owner request — view mode: single day | all days (±۴۵)
  const [viewMode, setViewMode] = useState<'day' | 'all'>('day')

  // day view + filters
  const [dayKey, setDayKey] = useState<string>('') // '' = let the server pick today
  const [fEmployee, setFEmployee] = useState('all')
  const [fCustomer, setFCustomer] = useState('all')
  const [fStatus, setFStatus] = useState<'all' | PlanStatus>('all')
  // ── Phase 15.7 — the customer filter + the shared AJAX picker state
  const [fCustomerName, setFCustomerName] = useState<string | null>(null)
  const [fCustomerDialog, setFCustomerDialog] = useState(false)
  const [pickedCustomer, setPickedCustomer] = useState<PickedCustomer | null>(null)

  // month calendar (owner request) — the displayed Jalali month + its plans
  const [calJy, setCalJy] = useState(0)
  const [calJm, setCalJm] = useState(0)
  const [monthPlans, setMonthPlans] = useState<PlannedVisit[]>([])

  const [employees, setEmployees] = useState<Employee[]>([])

  // dialogs
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<PlannedVisit | null>(null)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)

  // ── Phase 19 (dev.14) — GROUP planning state ─────────────────────
  const [groupOpen, setGroupOpen] = useState(false)
  const [groupSaving, setGroupSaving] = useState(false)
  const [groupForm, setGroupForm] = useState<GroupFormState>(EMPTY_GROUP_FORM)
  const [groupPickOpen, setGroupPickOpen] = useState(false)
  const [groups, setGroups] = useState<PlanGroupRow[]>([])
  const [groupsOpen, setGroupsOpen] = useState(false)
  const [groupsLoading, setGroupsLoading] = useState(false)
  const [groupDeleting, setGroupDeleting] = useState<string | null>(null)
  const [reschedPlan, setReschedPlan] = useState<PlannedVisit | null>(null)
  const [reschedAt, setReschedAt] = useState('')
  const [cancelPlan, setCancelPlan] = useState<PlannedVisit | null>(null)
  const [cancelReason, setCancelReason] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      const params = new URLSearchParams()
      if (viewMode === 'all') {
        const anchor = serverToday || dayKey || new Date().toISOString().slice(0, 10)
        params.set('from', shiftDay(anchor, -ALL_VIEW_BACK_DAYS))
        params.set('to', shiftDay(anchor, ALL_VIEW_AHEAD_DAYS))
      } else {
        if (dayKey) params.set('date', dayKey)
      }
      if (fEmployee !== 'all') params.set('employeeId', fEmployee)
      if (fCustomer !== 'all') params.set('customerId', fCustomer)
      if (fStatus !== 'all') params.set('status', fStatus)
      const res = await fetch(`/api/planned-visits?${params.toString()}`, { cache: 'no-store' })
      const data = await res.json().catch(() => null)
      if (!data) throw new Error('پاسخ نامعتبر از سرور')
      if (!data.ok) throw new Error(data.error || 'خطا در دریافت برنامه‌ها')
      setPlans(data.plans)
      setTruncated(!!data.truncated)
      if (data.window?.dayKey) {
        // owner fix — the REAL today comes from window.today now; the
        // window's own dayKey is just the requested day
        if (data.window.today) setServerToday(data.window.today)
        if (!dayKey && data.window.today) setDayKey(data.window.today)
      }
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'خطا در دریافت برنامه‌ها')
    } finally {
      setLoading(false)
    }
  }, [dayKey, fEmployee, fCustomer, fStatus, viewMode, serverToday])

  useEffect(() => {
    load()
  }, [load, refreshKey])

  /** month-calendar data — the whole displayed Jalali month, employee +
   *  customer filters applied, ALL statuses (counts are the point). */
  const loadMonth = useCallback(async () => {
    if (!calJy || !calJm) return
    try {
      const { from, to } = jalaliMonthDayRange(calJy, calJm)
      const params = new URLSearchParams({ from, to })
      if (fEmployee !== 'all') params.set('employeeId', fEmployee)
      if (fCustomer !== 'all') params.set('customerId', fCustomer)
      const res = await fetch(`/api/planned-visits?${params.toString()}`, { cache: 'no-store' })
      const data = await res.json().catch(() => null)
      if (data?.ok) setMonthPlans(data.plans)
    } catch {
      /* the calendar is an aid — a failure keeps the previous counts */
    }
  }, [calJy, calJm, fEmployee, fCustomer])

  useEffect(() => {
    loadMonth()
  }, [loadMonth, refreshKey])

  // dropdown data — employees only (Phase 15.7: the FULL customers list
  // fetch is GONE — the customer filter + the new-visit form now use the
  // shared AJAX search picker over /api/customers/search, server-paginated)
  useEffect(() => {
    fetch('/api/employees', { cache: 'no-store' }).then((r) => r.json()).catch(() => null).then((e) => {
      if (e?.ok) setEmployees(e.employees)
    })
  }, [refreshKey])

  // Phase 19 — the groups list load (badge visibility + the list dialog)
  useEffect(() => {
    loadGroups()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey])

  // keep the displayed month anchored on the selected day
  useEffect(() => {
    if (viewMode !== 'day' || !dayKey) return
    const j = dayKeyToJalali(dayKey)
    if (j && (j.jy !== calJy || j.jm !== calJm)) {
      setCalJy(j.jy)
      setCalJm(j.jm)
    }
  }, [dayKey, viewMode, calJy, calJm])

  // initialize the month once the server's today arrives
  useEffect(() => {
    if (!calJy && serverToday) {
      const j = dayKeyToJalali(serverToday)
      if (j) {
        setCalJy(j.jy)
        setCalJm(j.jm)
      }
    }
  }, [serverToday, calJy])

  const now = Date.now()
  const summary = useMemo(() => {
    const s = { total: plans.length, done: 0, remaining: 0, overdue: 0, cancelled: 0, needsResched: 0 }
    for (const p of plans) {
      if (p.status === 'done') s.done++
      else if (p.status === 'cancelled') s.cancelled++
      else if (p.status === 'needs_reschedule') s.needsResched++
      else {
        s.remaining++
        if (isOverdue(p, now)) s.overdue++
      }
    }
    return s
  }, [plans, now])

  // ── month calendar model ──
  const monthModel = useMemo(() => {
    if (!calJy || !calJm) return null
    const len = jalaliMonthLength(calJy, calJm)
    const firstDow = jalaliWeekDayIndex(calJy, calJm, 1)
    const counts = new Map<string, { total: number; overdue: number }>()
    const nowMs = Date.now()
    for (const p of monthPlans) {
      const dk = p.scheduledAtLocal?.slice(0, 10) || p.scheduledAt.slice(0, 10)
      const cur = counts.get(dk) ?? { total: 0, overdue: 0 }
      cur.total++
      if (isOverdue(p, nowMs)) cur.overdue++
      counts.set(dk, cur)
    }
    const cells: ({ day: number; dayKey: string; total: number; overdue: number } | null)[] = []
    for (let i = 0; i < firstDow; i++) cells.push(null)
    for (let d = 1; d <= len; d++) {
      const dk = jalaliToDayKey(calJy, calJm, d)
      const c = counts.get(dk)
      cells.push({ day: d, dayKey: dk, total: c?.total ?? 0, overdue: c?.overdue ?? 0 })
    }
    return { cells, len }
  }, [calJy, calJm, monthPlans])

  function shiftMonth(delta: number) {
    setCalJm((m) => {
      const nm = m + delta
      if (nm === 0) {
        setCalJy((y) => y - 1)
        return 12
      }
      if (nm === 13) {
        setCalJy((y) => y + 1)
        return 1
      }
      return nm
    })
  }

  function openCreate() {
    const active = employees.filter((e) => e.active)
    setEditing(null)
    setPickedCustomer(null) // Phase 15.7 — fresh form, fresh picker state
    const hh = String(new Date().getHours()).padStart(2, '0')
    const mm = String(new Date().getMinutes()).padStart(2, '0')
    setForm({
      ...EMPTY_FORM,
      employeeId: active.length === 1 ? active[0].id : '',
      scheduledAtLocal: `${dayKey || serverToday || ''}T${hh}:${mm}`,
      durationMin: '30',
      priority: 'normal',
    })
    setFormOpen(true)
  }

  function openEdit(p: PlannedVisit) {
    setEditing(p)
    // Phase 15.7 — the shared picker shows the plan's current customer
    setPickedCustomer({
      id: p.customerId,
      name: p.customer.name,
      lastName: null,
      phone: null,
      city: null,
      type: p.customer.type,
      erpCode: null,
    })
    setForm({
      employeeId: p.employeeId,
      customerId: p.customerId,
      scheduledAtLocal: p.scheduledAtLocal || p.scheduledAt.slice(0, 16),
      durationMin: String(p.durationMin),
      priority: p.priority,
      note: p.note || '',
    })
    setFormOpen(true)
  }

  function selectedEmployeeAssigned(): boolean | null {
    if (!form.employeeId || !form.customerId) return null
    const emp = employees.find((e) => e.id === form.employeeId)
    return !!emp?.assignments?.some((a) => a.customer.id === form.customerId)
  }

  async function saveForm() {
    if (!form.employeeId || !form.customerId || !form.scheduledAtLocal) {
      toast({ title: 'خطا', description: 'کارمند، مشتری و زمان برنامه لازم است', variant: 'destructive' })
      return
    }
    setSaving(true)
    try {
      const payload = {
        employeeId: form.employeeId,
        customerId: form.customerId,
        scheduledAt: form.scheduledAtLocal, // server-local naive — parsed server-side
        durationMin: Number(form.durationMin) || 30,
        priority: form.priority,
        note: form.note.trim() || null,
      }
      const res = await fetch(editing ? `/api/planned-visits/${editing.id}` : '/api/planned-visits', {
        method: editing ? 'PUT' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json().catch(() => null)
      if (data?.ok) {
        setFormOpen(false)
        toast({ title: editing ? 'برنامه ویرایش شد' : 'برنامه ثبت شد' })
        // keep the view on the plan's new day after an edit/reschedule
        if (data.plan?.scheduledAtLocal) setDayKey(data.plan.scheduledAtLocal.slice(0, 10))
        await load()
        await loadMonth()
      } else {
        toast({ title: 'خطا', description: data?.error || 'ثبت برنامه ممکن نشد', variant: 'destructive' })
      }
    } finally {
      setSaving(false)
    }
  }

  // ── Phase 19 — GROUP planning (single dialog, batch creation) ──────
  function openGroupCreate() {
    setGroupForm({
      ...EMPTY_GROUP_FORM,
      // sensible defaults: the first active rep + tomorrow 09:00 server-local
      employeeId: activeEmployees[0]?.id ?? '',
      scheduledAtLocal: (() => {
        const d = new Date(Date.now() + 24 * 3600 * 1000)
        d.setHours(9, 0, 0, 0)
        const p = (n: number) => String(n).padStart(2, '0')
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
      })(),
      customers: [],
    })
    setGroupOpen(true)
    loadGroups()
  }

  async function loadGroups() {
    setGroupsLoading(true)
    try {
      const res = await fetch('/api/planned-visits/groups?limit=50')
      const data = await res.json().catch(() => null)
      if (data?.ok) setGroups(data.groups ?? [])
    } finally {
      setGroupsLoading(false)
    }
  }

  async function saveGroup() {
    if (!groupForm.title.trim()) {
      toast({ title: 'خطا', description: 'عنوان برنامه‌ریزی گروهی الزامی است', variant: 'destructive' })
      return
    }
    if (!groupForm.employeeId) {
      toast({ title: 'خطا', description: 'کارمند را انتخاب کنید', variant: 'destructive' })
      return
    }
    if (!groupForm.scheduledAtLocal) {
      toast({ title: 'خطا', description: 'تاریخ و ساعت برنامه را مشخص کنید', variant: 'destructive' })
      return
    }
    if (groupForm.customers.length === 0) {
      toast({ title: 'خطا', description: 'حداقل یک مشتری اضافه کنید', variant: 'destructive' })
      return
    }
    setGroupSaving(true)
    try {
      const res = await fetch('/api/planned-visits/bulk', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: groupForm.title.trim(),
          employeeId: groupForm.employeeId,
          customerIds: groupForm.customers.map((c) => c.id),
          scheduledAt: groupForm.scheduledAtLocal, // server-local naive — same contract as the single form
          durationMin: Number(groupForm.durationMin) || 30,
          priority: groupForm.priority,
          note: groupForm.note.trim() || null,
        }),
      })
      const data = await res.json().catch(() => null)
      if (data?.ok) {
        setGroupOpen(false)
        toast({
          title: 'برنامه‌ریزی گروهی ثبت شد',
          description: `${data.created} برنامه ساخته شد${data.skippedDuplicates ? ` — ${data.skippedDuplicates} مورد تکراری رد شد` : ''}`,
        })
        if (data.group?.scheduledAtLocal) setDayKey(data.group.scheduledAtLocal.slice(0, 10))
        await load()
        await loadMonth()
        await loadGroups()
      } else {
        toast({ title: 'خطا', description: data?.error || 'ثبت برنامه‌ریزی گروهی ممکن نشد', variant: 'destructive' })
      }
    } finally {
      setGroupSaving(false)
    }
  }

  async function deleteGroup(id: string) {
    setGroupDeleting(id)
    try {
      const res = await fetch(`/api/planned-visits/groups/${id}`, { method: 'DELETE' })
      const data = await res.json().catch(() => null)
      if (data?.ok) {
        toast({ title: 'برنامه‌ریزی گروهی حذف شد', description: `${data.cancelledPlans ?? 0} برنامهٔ باز لغو شد` })
        await load()
        await loadMonth()
        await loadGroups()
      } else {
        toast({ title: 'خطا', description: data?.error || 'حذف ممکن نشد', variant: 'destructive' })
      }
    } finally {
      setGroupDeleting(null)
    }
  }

  async function saveReschedule() {
    if (!reschedPlan || !reschedAt) return
    setSaving(true)
    try {
      const res = await fetch(`/api/planned-visits/${reschedPlan.id}/reschedule`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scheduledAt: reschedAt }),
      })
      const data = await res.json().catch(() => null)
      if (data?.ok) {
        setReschedPlan(null)
        toast({ title: 'برنامه به زمان جدید منتقل شد' })
        if (data.plan?.scheduledAtLocal) setDayKey(data.plan.scheduledAtLocal.slice(0, 10))
        await load()
        await loadMonth()
      } else {
        toast({ title: 'خطا', description: data?.error || 'برنامه‌ریزی مجدد ممکن نشد', variant: 'destructive' })
      }
    } finally {
      setSaving(false)
    }
  }

  async function saveCancel() {
    if (!cancelPlan) return
    setSaving(true)
    try {
      const res = await fetch(`/api/planned-visits/${cancelPlan.id}/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: cancelReason.trim() || undefined }),
      })
      const data = await res.json().catch(() => null)
      if (data?.ok) {
        setCancelPlan(null)
        setCancelReason('')
        toast({ title: 'برنامه لغو شد' })
        await load()
        await loadMonth()
      } else {
        toast({ title: 'خطا', description: data?.error || 'لغو برنامه ممکن نشد', variant: 'destructive' })
      }
    } finally {
      setSaving(false)
    }
  }

  const activeEmployees = employees.filter((e) => e.active)
  const jalaliLabel = dayKey ? faDate(`${dayKey}T12:00:00Z`) : ''
  const isToday = !!serverToday && dayKey === serverToday

  // owner request — «همهٔ روزها»: overdue plans pinned on top
  const overduePlans = useMemo(() => plans.filter((p) => isOverdue(p, now)), [plans, now])
  const otherPlans = useMemo(() => plans.filter((p) => !isOverdue(p, now)), [plans, now])

  /** one plan row (shared by both views; showDate adds the Jalali date). */
  function renderPlanRow(p: PlannedVisit, showDate: boolean) {
    const overdue = isOverdue(p, now)
    const assigned = employees
      .find((e) => e.id === p.employeeId)
      ?.assignments?.some((a) => a.customer.id === p.customerId)
    return (
      <div
        key={p.id}
        className={`flex flex-col gap-2 p-4 sm:flex-row sm:items-center ${
          overdue ? 'border-r-4 border-r-rose-400 bg-rose-50/40' : ''
        }`}
      >
        {/* time + duration (+ date in «همهٔ روزها») */}
        <div className="flex min-w-[120px] flex-col items-start gap-0.5">
          <span className="font-mono text-lg font-bold" dir="ltr">
            {faTime(p.scheduledAt)}
          </span>
          {showDate && (
            <span className="text-xs font-medium text-muted-foreground">{faDate(p.scheduledAt)}</span>
          )}
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <Clock className="h-3 w-3" />
            {p.durationMin.toLocaleString('fa-IR')} دقیقه
          </span>
        </div>

        {/* employee + customer */}
        <div className="flex min-w-[220px] flex-col gap-0.5 text-sm">
          <span className="font-medium">
            {p.employee.name}
            {!p.employee.active && (
              <Badge variant="outline" className="mr-1 bg-gray-100 text-gray-500">
                غیرفعال
              </Badge>
            )}
          </span>
          <span className="text-muted-foreground">
            {p.customer.name}
            <span className="text-xs">
              {' '}
              ({CUSTOMER_TYPE_LABEL[p.customer.type] || p.customer.type})
            </span>
            {assigned === false && (
              <Badge variant="outline" className="mr-1 bg-warning/10 text-warning" title="چک‌این فقط برای مشتریان منتسب امکان‌پذیر است">
                منتسب نیست
              </Badge>
            )}
          </span>
        </div>

        {/* status / priority / overdue / linked-visit badges */}
        <div className="flex flex-1 flex-wrap items-center gap-1.5">
          <Badge className={`gap-1 ${STATUS_META[p.status]?.cls ?? ''}`}>
            {p.status === 'done' ? <Check className="h-3 w-3" /> : null}
            {STATUS_META[p.status]?.label ?? p.status}
          </Badge>
          <Badge variant="outline" className={PRIORITY_META[p.priority]?.cls ?? ''}>
            {PRIORITY_META[p.priority]?.label ?? p.priority}
          </Badge>
          {overdue && (
            <Badge variant="outline" className="border-rose-300 bg-rose-100 text-rose-700">
              عقب‌افتاده
            </Badge>
          )}
          {p.status === 'done' && p.visit && (
            <Badge variant="outline" className="bg-emerald-50 text-emerald-700" title="بازدید واقعی ثبت‌شده">
              بازدید واقعی: {faTime(p.visit.startAt)}
            </Badge>
          )}
          {/* mission item 8 — the persisted plan deviation (set by the
              check-in linkage; NULL = plan-less, never invented) */}
          {p.status === 'done' && p.visit?.deviationMin != null && (
            <Badge
              variant="outline"
              data-testid={`plan-deviation-${p.id}`}
              className={
                p.visit.deviationMin === 0
                  ? 'bg-emerald-50 text-emerald-700'
                  : p.visit.deviationMin < 0
                    ? 'bg-warning/10 text-warning'
                    : 'bg-rose-50 text-rose-700'
              }
              title="اختلاف شروع ویزیت واقعی با زمان برنامه‌ریزی‌شده"
            >
              {p.visit.deviationMin === 0
                ? 'به‌موقع'
                : p.visit.deviationMin < 0
                  ? `${Math.abs(p.visit.deviationMin).toLocaleString('fa-IR')} دقیقه تعجیل`
                  : `${p.visit.deviationMin.toLocaleString('fa-IR')} دقیقه تأخیر`}
            </Badge>
          )}
          {p.status !== 'done' && p.actualVisit && (
            <Badge
              variant="outline"
              className="bg-sky-50 text-sky-700"
              title="بازدید واقعی هم‌روز بدون اتصال به این برنامه — پیوند خودکار انجام نشده است"
            >
              بازدید ثبت‌شده بدون پیوند: {faTime(p.actualVisit.startAt)}
            </Badge>
          )}
        </div>

        {/* note */}
        <div className="min-w-[160px] max-w-[280px] flex-1 text-sm">
          {p.note ? (
            <p className="line-clamp-2 whitespace-pre-line">{p.note}</p>
          ) : (
            <p className="text-muted-foreground">بدون توضیح</p>
          )}
        </div>

        {/* actions */}
        <div className="flex items-center gap-1">
          {(p.status === 'scheduled' || p.status === 'needs_reschedule') && (
            <>
              <Button variant="ghost" size="icon" title="ویرایش" onClick={() => openEdit(p)}>
                <Pencil className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                title="برنامه‌ریزی مجدد"
                onClick={() => {
                  setReschedPlan(p)
                  setReschedAt(p.scheduledAtLocal || p.scheduledAt.slice(0, 16))
                }}
              >
                <CalendarClock className="h-4 w-4 text-warning" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                title="لغو برنامه"
                onClick={() => {
                  setCancelPlan(p)
                  setCancelReason('')
                }}
              >
                <X className="h-4 w-4 text-destructive" />
              </Button>
            </>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {/* ── view mode + day navigation + filters ── */}
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {/* owner request — view mode: روز / همهٔ روزها */}
          <div className="flex overflow-hidden rounded-lg border" data-testid="plans-view-mode">
            <button
              className={`px-3 py-1.5 text-sm font-medium transition-colors ${
                viewMode === 'day' ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground hover:bg-muted'
              }`}
              onClick={() => setViewMode('day')}
            >
              روز
            </button>
            <button
              className={`px-3 py-1.5 text-sm font-medium transition-colors ${
                viewMode === 'all' ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground hover:bg-muted'
              }`}
              onClick={() => setViewMode('all')}
            >
              همهٔ روزها
            </button>
          </div>

          {viewMode === 'day' && (
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="icon"
                title="روز قبل"
                disabled={!dayKey}
                onClick={() => setDayKey(shiftDay(dayKey, -1))}
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
              <Input
                dir="ltr"
                type="date"
                className="w-[140px] text-left sm:w-[150px]"
                value={dayKey}
                onChange={(e) => e.target.value && setDayKey(e.target.value)}
              />
              <Button
                variant="outline"
                size="icon"
                title="روز بعد"
                disabled={!dayKey}
                onClick={() => setDayKey(shiftDay(dayKey, 1))}
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
              {/* owner fix — «امروز» uses the REAL server today (window.today) */}
              <Button variant="outline" size="sm" onClick={() => setDayKey(serverToday || dayKey)}>
                امروز
              </Button>
            </div>
          )}
          {viewMode === 'day' && (
            <div className="text-sm font-medium text-muted-foreground">
              {jalaliLabel}
              {isToday && <span className="mr-1 text-primary">(امروز)</span>}
            </div>
          )}
          {viewMode === 'all' && (
            <div className="text-sm font-medium text-muted-foreground">
              همهٔ روزها — از {serverToday ? faDate(`${shiftDay(serverToday, -ALL_VIEW_BACK_DAYS)}T12:00:00Z`) : ''} تا{' '}
              {serverToday ? faDate(`${shiftDay(serverToday, ALL_VIEW_AHEAD_DAYS)}T12:00:00Z`) : ''}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 sm:mr-auto">
            <Button variant="outline" size="sm" onClick={load} disabled={loading}>
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              به‌روزرسانی
            </Button>
            <Button size="sm" className="bg-primary hover:bg-primary/90" onClick={openCreate}>
              <CalendarPlus className="h-4 w-4" />
              برنامهٔ جدید
            </Button>
            <Button variant="outline" size="sm" onClick={openGroupCreate} data-testid="plan-group-btn">
              <Layers className="h-4 w-4" />
              برنامه‌ریزی گروهی
            </Button>
            {groups.length > 0 && (
              <Button variant="ghost" size="sm" onClick={() => { loadGroups(); setGroupsOpen(true) }} title="برنامه‌ریزی‌های گروهی قبلی" data-testid="plan-groups-list-btn">
                گروه‌ها ({groups.length.toLocaleString('fa-IR')})
              </Button>
            )}
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
          <Select value={fEmployee} onValueChange={setFEmployee}>
            <SelectTrigger className="w-full sm:w-[150px]">
              <SelectValue placeholder="کارمند" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">همهٔ کارمندان</SelectItem>
              {employees.map((e) => (
                <SelectItem key={e.id} value={e.id}>
                  {e.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {/* Phase 15.7 — the customer filter uses the SHARED AJAX search
              picker (same API + fields + normalization as the customers
              tab) — the full-customer-list dropdown is gone */}
          <div className="w-full sm:w-[220px]">
            {fCustomer === 'all' ? (
              <Button variant="outline" size="sm" className="h-9 w-full justify-start font-normal text-muted-foreground" onClick={() => setFCustomerDialog(true)}>
                <Search className="h-4 w-4" /> فیلتر مشتری…
              </Button>
            ) : (
              <div className="flex items-center justify-between gap-1 rounded-lg border px-2.5 py-1.5 text-sm">
                <span className="truncate">{fCustomerName ?? 'مشتری'}</span>
                <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => { setFCustomer('all'); setFCustomerName(null) }} aria-label="حذف فیلتر مشتری">
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>
          <Select value={fStatus} onValueChange={(v) => setFStatus(v as 'all' | PlanStatus)}>
            <SelectTrigger className="col-span-2 w-full sm:col-span-1 sm:w-[160px]">
              <SelectValue placeholder="وضعیت" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">همهٔ وضعیت‌ها</SelectItem>
              <SelectItem value="scheduled">برنامه‌ریزی‌شده</SelectItem>
              <SelectItem value="done">انجام‌شده</SelectItem>
              <SelectItem value="cancelled">لغوشده</SelectItem>
              <SelectItem value="needs_reschedule">نیازمند برنامه‌ریزی مجدد</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* ── owner request — the Jalali MONTH CALENDAR ── */}
      {monthModel && (
        <div className="rounded-xl border bg-card p-3" data-testid="plans-month-calendar">
          <div className="mb-2 flex items-center justify-between">
            <Button variant="ghost" size="icon" title="ماه قبل" onClick={() => shiftMonth(-1)}>
              <ChevronRight className="h-4 w-4" />
            </Button>
            <div className="text-sm font-bold">
              {JALALI_MONTH_NAMES[calJm - 1]} {faDigits(calJy)}
            </div>
            <Button variant="ghost" size="icon" title="ماه بعد" onClick={() => shiftMonth(1)}>
              <ChevronLeft className="h-4 w-4" />
            </Button>
          </div>
          <div className="grid grid-cols-7 gap-1 text-center text-[11px] text-muted-foreground" dir="rtl">
            {['ش', 'ی', 'د', 'س', 'چ', 'پ', 'ج'].map((d, i) => (
              <span key={i} className="py-1 font-medium">
                {d}
              </span>
            ))}
          </div>
          <div className="mt-1 grid grid-cols-7 gap-1" dir="rtl">
            {monthModel.cells.map((c, i) =>
              c === null ? (
                <span key={`b${i}`} />
              ) : (
                <button
                  key={c.dayKey}
                  onClick={() => {
                    setViewMode('day')
                    setDayKey(c.dayKey)
                  }}
                  title={
                    c.total > 0
                      ? `${c.total.toLocaleString('fa-IR')} برنامه${c.overdue > 0 ? ` — ${c.overdue.toLocaleString('fa-IR')} عقب‌افتاده` : ''}`
                      : 'بدون برنامه'
                  }
                  className={`relative flex h-11 flex-col items-center justify-center rounded-lg text-sm transition-colors ${
                    c.dayKey === dayKey && viewMode === 'day'
                      ? 'bg-primary font-bold text-primary-foreground'
                      : c.dayKey === serverToday
                        ? 'bg-amber-500/90 font-bold text-white'
                        : c.overdue > 0
                          ? 'bg-rose-50 font-medium text-rose-800 hover:bg-rose-100 dark:bg-rose-950/40 dark:text-rose-200'
                          : 'bg-muted/50 text-foreground hover:bg-muted'
                  }`}
                >
                  {faDigits(c.day)}
                  {c.total > 0 && (
                    <span
                      className={`absolute bottom-0.5 rounded-full px-1 text-[9px] leading-tight ${
                        c.dayKey === dayKey && viewMode === 'day'
                          ? 'bg-white/25 text-white'
                          : c.overdue > 0
                            ? 'bg-rose-600 text-white'
                            : 'bg-primary/15 text-primary'
                      }`}
                    >
                      {faDigits(c.total)}
                    </span>
                  )}
                </button>
              ),
            )}
          </div>
          <p className="mt-2 text-[11px] text-muted-foreground">
            عدد داخل هر روز = تعداد برنامه‌های آن روز؛ روزهای عقب‌افتاده با رنگ قرمز مشخص‌اند. روی هر روز کلیک کنید تا برنامه‌هایش باز شود.
          </p>
        </div>
      )}

      {/* ── day summary (plain numbers — no decorative charts) ── */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-xl border bg-muted/30 px-4 py-2 text-sm">
        <span className="font-medium">{summary.total.toLocaleString('fa-IR')} برنامه</span>
        <span className="text-emerald-700">انجام‌شده: {summary.done.toLocaleString('fa-IR')}</span>
        <span className="text-primary">باقی‌مانده: {summary.remaining.toLocaleString('fa-IR')}</span>
        <span className={summary.overdue > 0 ? 'font-medium text-rose-700' : 'text-muted-foreground'}>
          عقب‌افتاده: {summary.overdue.toLocaleString('fa-IR')}
        </span>
        <span className="text-warning">نیازمند برنامه‌ریزی مجدد: {summary.needsResched.toLocaleString('fa-IR')}</span>
        <span className="text-muted-foreground">لغوشده: {summary.cancelled.toLocaleString('fa-IR')}</span>
        {truncated && (
          <span className="text-rose-700">(نمایش ۵۰۰ برنامهٔ اول — برای دیدن همه، فیلتر دقیق‌تری بزنید)</span>
        )}
      </div>

      {loadError && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          <p className="font-medium">خطا در بارگذاری برنامه‌ها:</p>
          <p className="mt-1">{loadError}</p>
        </div>
      )}

      {/* ── plans list ── */}
      <ScrollArea className="h-[56vh] rounded-xl border">
        <div className="divide-y mp-scroll">
          {plans.length === 0 && !loading && (
            <p className="p-8 text-center text-muted-foreground">
              {viewMode === 'all'
                ? 'در بازهٔ ۹۰ روزهٔ اخیر برنامه‌ای مطابق فیلترها یافت نشد'
                : 'برنامه‌ای برای این روز ثبت نشده است'}
            </p>
          )}

          {/* owner request — OVERDUE PINNED FIRST (both views; in «همهٔ روزها»
              this is the across-all-days overdue section the owner asked for) */}
          {overduePlans.length > 0 && (
            <>
              <div className="flex items-center gap-2 bg-rose-50 px-4 py-2 text-sm font-bold text-rose-800 dark:bg-rose-950/40 dark:text-rose-200">
                <span className="h-2 w-2 rounded-full bg-rose-600" />
                برنامه‌های عقب‌افتاده ({overduePlans.length.toLocaleString('fa-IR')})
                {viewMode === 'all' && <span className="font-normal">— از همهٔ روزها</span>}
              </div>
              {overduePlans.map((p) => renderPlanRow(p, true))}
              {otherPlans.length > 0 && (
                <div className="flex items-center gap-2 bg-muted/60 px-4 py-2 text-sm font-medium text-muted-foreground">
                  سایر برنامه‌ها ({otherPlans.length.toLocaleString('fa-IR')})
                </div>
              )}
            </>
          )}

          {otherPlans.map((p) => renderPlanRow(p, viewMode === 'all'))}
        </div>
      </ScrollArea>

      {/* ── create / edit dialog ── */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent dir="rtl" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editing ? 'ویرایش برنامهٔ بازدید' : 'برنامهٔ بازدید جدید'}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label>کارمند</Label>
              <Select value={form.employeeId} onValueChange={(v) => setForm((f) => ({ ...f, employeeId: v }))}>
                <SelectTrigger>
                  <SelectValue placeholder="انتخاب کارمند فعال" />
                </SelectTrigger>
                <SelectContent>
                  {activeEmployees.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {e.name} ({e.username})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label>مشتری (جستجوی سرور-سایت — همان جستجوی تب مشتریان)</Label>
              {/* Phase 15.7 — the new-visit form's customer picker uses the
                  SHARED AJAX search (the same API + fields + normalization
                  + access rules as the customers tab) and delivers the REAL
                  customer id into the form. */}
              <CustomerSearchPicker
                onPick={(c) => {
                  setForm((f) => ({ ...f, customerId: c?.id ?? '' }))
                  setPickedCustomer(c) // the summary + the REAL id travel together
                }}
                selected={pickedCustomer}
                placeholder="نام / نام خانوادگی / موبایل / کد مشتری…"
              />
              {!form.customerId && (
                <p className="text-[10px] text-muted-foreground">
                  برای انتخاب، تایپ کنید و از نتایج یکی را برگزینید؛ ثبت بازدید با شناسهٔ واقعی همان مشتری ذخیره می‌شود.
                </p>
              )}
              {selectedEmployeeAssigned() === false && (
                <p className="text-xs text-warning">
                  این مشتری به این کارمند منتسب نیست — چک‌این او توسط سرور رد می‌شود و برنامهٔ به‌طور خودکار
                  «انجام‌شده» نمی‌شود. ابتدا انتساب را در تب کارمندان انجام دهید.
                </p>
              )}
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label>تاریخ و ساعت</Label>
                <Input
                  dir="ltr"
                  className="text-left"
                  type="datetime-local"
                  value={form.scheduledAtLocal}
                  onChange={(e) => setForm((f) => ({ ...f, scheduledAtLocal: e.target.value }))}
                />
              </div>
              <div className="grid gap-1.5">
                <Label>مدت تخمینی (دقیقه)</Label>
                <Input
                  dir="ltr"
                  className="text-left"
                  inputMode="numeric"
                  value={form.durationMin}
                  onChange={(e) => setForm((f) => ({ ...f, durationMin: e.target.value.replace(/[^0-9]/g, '') }))}
                />
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label>اولویت</Label>
              <Select
                value={form.priority}
                onValueChange={(v) => setForm((f) => ({ ...f, priority: v as PlanPriority }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="low">کم</SelectItem>
                  <SelectItem value="normal">معمولی</SelectItem>
                  <SelectItem value="high">مهم</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label>توضیحات (اختیاری)</Label>
              <Textarea
                rows={2}
                value={form.note}
                onChange={(e) => setForm((f) => ({ ...f, note: e.target.value.slice(0, 1000) }))}
                placeholder="مثلاً: تحویل کاتالوگ و پیگیری سفارش قبلی"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setFormOpen(false)}>
              انصراف
            </Button>
            <Button className="bg-primary hover:bg-primary/90" onClick={saveForm} disabled={saving}>
              {saving ? 'در حال ذخیره…' : editing ? 'ذخیرهٔ تغییرات' : 'ثبت برنامه'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── reschedule dialog ── */}
      <Dialog open={!!reschedPlan} onOpenChange={(o) => !o && setReschedPlan(null)}>
        <DialogContent dir="rtl" className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>برنامه‌ریزی مجدد</DialogTitle>
          </DialogHeader>
          {reschedPlan && (
            <p className="text-sm text-muted-foreground">
              {reschedPlan.employee.name} → {reschedPlan.customer.name} — زمان فعلی:{' '}
              <span dir="ltr" className="font-mono">
                {reschedPlan.scheduledAtLocal?.replace('T', ' ')}
              </span>
            </p>
          )}
          <div className="grid gap-1.5">
            <Label>زمان جدید</Label>
            <Input
              dir="ltr"
              className="text-left"
              type="datetime-local"
              value={reschedAt}
              onChange={(e) => setReschedAt(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              برنامه به زمان جدید منتقل می‌شود و وضعیت آن به «برنامه‌ریزی‌شده» برمی‌گردد؛ سابقهٔ آن حفظ می‌شود.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setReschedPlan(null)}>
              انصراف
            </Button>
            <Button className="bg-warning hover:bg-warning/90" onClick={saveReschedule} disabled={saving}>
              {saving ? 'در حال انتقال…' : 'انتقال به زمان جدید'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── cancel dialog ── */}
      <Dialog open={!!cancelPlan} onOpenChange={(o) => !o && setCancelPlan(null)}>
        <DialogContent dir="rtl" className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>لغو برنامه</DialogTitle>
          </DialogHeader>
          {cancelPlan && (
            <p className="text-sm text-muted-foreground">
              {cancelPlan.employee.name} → {cancelPlan.customer.name} —{' '}
              <span dir="ltr" className="font-mono">
                {cancelPlan.scheduledAtLocal?.replace('T', ' ')}
              </span>
            </p>
          )}
          <div className="grid gap-1.5">
            <Label>دلیل لغو (اختیاری)</Label>
            <Textarea
              rows={2}
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value.slice(0, 500))}
              placeholder="مثلاً: مشتری در دسترس نیست"
            />
            <p className="text-xs text-muted-foreground">
              لغو نهایی است: برنامهٔ لغوشده دیگر قابل ویرایش یا بازگشت نیست و هرگز «انجام‌شده» شمرده نمی‌شود.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelPlan(null)}>
              انصراف
            </Button>
            <Button variant="destructive" onClick={saveCancel} disabled={saving}>
              {saving ? 'در حال لغو…' : 'لغو برنامه'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Phase 15.7 — the customer FILTER dialog: the SAME shared AJAX
          search (identical API + fields + normalization as the customers
          tab — the acceptance criterion) feeding the fCustomer filter. */}
      <Dialog open={fCustomerDialog} onOpenChange={setFCustomerDialog}>
        <DialogContent dir="rtl" className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>فیلتر مشتری</DialogTitle>
          </DialogHeader>
          <CustomerSearchPicker
            compact
            placeholder="نام / موبایل / کد مشتری… (همان جستجوی تب مشتریان)"
            onPick={(c) => {
              if (c) {
                setFCustomer(c.id)
                setFCustomerName([c.name, c.lastName].filter(Boolean).join(' '))
              }
              setFCustomerDialog(false)
            }}
          />
          {fCustomer !== 'all' && (
            <div className="flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-sm">
              <span>{fCustomerName ?? 'مشتری'}</span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setFCustomer('all')
                  setFCustomerName(null)
                }}
              >
                حذف فیلتر
              </Button>
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            نتایج این جستجو دقیقاً همان نتایج تب مشتریان با همان عبارت و فیلدهاست (رعایت مجوزهای دسترسی).
          </p>
        </DialogContent>
      </Dialog>

      {/* ── Phase 19 — GROUP planning dialog ── */}
      <Dialog open={groupOpen} onOpenChange={setGroupOpen}>
        <DialogContent dir="rtl" className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>برنامه‌ریزی گروهی — یک برنامه برای چند مشتری</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label>عنوان برنامه‌ریزی</Label>
              <Input
                value={groupForm.title}
                onChange={(e) => setGroupForm((f) => ({ ...f, title: e.target.value }))}
                placeholder="مثلاً: ویزیت‌های هفتگی خیابان آزادی"
                data-testid="plan-group-title"
              />
            </div>
            <div className="grid gap-1.5">
              <Label>کارمند</Label>
              <Select value={groupForm.employeeId} onValueChange={(v) => setGroupForm((f) => ({ ...f, employeeId: v }))}>
                <SelectTrigger>
                  <SelectValue placeholder="انتخاب کارمند فعال" />
                </SelectTrigger>
                <SelectContent>
                  {activeEmployees.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {e.name} ({e.username})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label>مشتری‌ها ({groupForm.customers.length.toLocaleString('fa-IR')})</Label>
              {groupForm.customers.length > 0 && (
                <div className="flex max-h-28 flex-wrap gap-1 overflow-auto rounded border p-1.5" data-testid="plan-group-chips">
                  {groupForm.customers.map((c) => (
                    <span key={c.id} className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs">
                      {c.name}
                      <button
                        type="button"
                        className="text-muted-foreground hover:text-destructive"
                        aria-label={`حذف ${c.name}`}
                        onClick={() =>
                          setGroupForm((f) => ({ ...f, customers: f.customers.filter((x) => x.id !== c.id) }))
                        }
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {groupPickOpen ? (
                <div className="grid gap-1.5 rounded border p-1.5">
                  <CustomerSearchPicker
                    onPick={(c) => {
                      if (!c) return
                      setGroupForm((f) =>
                        f.customers.some((x) => x.id === c.id)
                          ? f
                          : { ...f, customers: [...f.customers, c] },
                      )
                    }}
                    placeholder="جستجو و افزودن مشتری… (نام / نام خانوادگی / موبایل / کد)"
                  />
                  <Button variant="ghost" size="sm" onClick={() => setGroupPickOpen(false)}>
                    <Check className="h-4 w-4" /> پایان افزودن ({groupForm.customers.length.toLocaleString('fa-IR')} مشتری)
                  </Button>
                </div>
              ) : (
                <Button variant="outline" size="sm" onClick={() => setGroupPickOpen(true)} data-testid="plan-group-add-btn">
                  <Plus className="h-4 w-4" /> افزودن مشتری
                </Button>
              )}
              <p className="text-[10px] text-muted-foreground">
                هر مشتری یک برنامهٔ بازدید مستقل می‌گیرد؛ برنامه‌های تکراری (همان کارمند + مشتری + زمان) به‌جای خطا رد می‌شوند.
              </p>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="grid gap-1.5">
                <Label>تاریخ و ساعت</Label>
                <Input
                  dir="ltr"
                  className="text-left"
                  type="datetime-local"
                  value={groupForm.scheduledAtLocal}
                  onChange={(e) => setGroupForm((f) => ({ ...f, scheduledAtLocal: e.target.value }))}
                  data-testid="plan-group-when"
                />
              </div>
              <div className="grid gap-1.5">
                <Label>مدت (دقیقه)</Label>
                <Input
                  dir="ltr"
                  className="text-left"
                  type="number"
                  min={5}
                  max={480}
                  value={groupForm.durationMin}
                  onChange={(e) => setGroupForm((f) => ({ ...f, durationMin: e.target.value }))}
                />
              </div>
              <div className="grid gap-1.5">
                <Label>اولویت</Label>
                <Select value={groupForm.priority} onValueChange={(v) => setGroupForm((f) => ({ ...f, priority: v as PlanPriority }))}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="low">کم</SelectItem>
                    <SelectItem value="normal">معمولی</SelectItem>
                    <SelectItem value="high">مهم</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="grid gap-1.5">
              <Label>توضیحات (برای همهٔ برنامه‌های این گروه)</Label>
              <Textarea
                rows={2}
                value={groupForm.note}
                onChange={(e) => setGroupForm((f) => ({ ...f, note: e.target.value }))}
                placeholder="اختیاری — روی همهٔ برنامه‌ها یکسان ثبت می‌شود"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setGroupOpen(false)} disabled={groupSaving}>
              انصراف
            </Button>
            <Button onClick={saveGroup} disabled={groupSaving} data-testid="plan-group-save">
              {groupSaving ? 'در حال ثبت…' : `ثبت برای ${groupForm.customers.length.toLocaleString('fa-IR')} مشتری`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Phase 19 — the groups list (progress + the cancel lever) ── */}
      <Dialog open={groupsOpen} onOpenChange={setGroupsOpen}>
        <DialogContent dir="rtl" className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>برنامه‌ریزی‌های گروهی قبلی</DialogTitle>
          </DialogHeader>
          {groupsLoading ? (
            <p className="py-6 text-center text-sm text-muted-foreground">در حال بارگذاری…</p>
          ) : groups.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">هنوز برنامه‌ریزی گروهی ثبت نشده است.</p>
          ) : (
            <ScrollArea className="max-h-[60vh]">
              <div className="grid gap-2">
                {groups.map((g) => (
                  <div key={g.id} className="rounded-lg border p-3" data-testid={`plan-group-row-${g.id.slice(0, 6)}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <Layers className="h-4 w-4 text-primary" />
                      <span className="text-sm font-bold">{g.title}</span>
                      <Badge variant="secondary">{g.employee.name}</Badge>
                      <span className="text-xs text-muted-foreground">{faDate(g.scheduledAt)} — {faTime(g.scheduledAt)}</span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                      <Badge variant="secondary">{g.stats.total} مشتری</Badge>
                      <Badge variant="secondary" className="bg-emerald-100 text-emerald-700">{g.stats.plansDone} انجام‌شده</Badge>
                      {g.stats.plansOpen > 0 && <Badge variant="outline" className="border-sky-300 text-sky-700">{g.stats.plansOpen} باز</Badge>}
                      {g.stats.plansCancelled > 0 && <Badge variant="secondary">{g.stats.plansCancelled} لغوشده</Badge>}
                      {g.stats.skipped > 0 && <Badge variant="outline" className="border-amber-300 text-amber-700">{g.stats.skipped} تکراری رد‌شده</Badge>}
                    </div>
                    <div className="mt-2 flex justify-end">
                      <Button
                        variant="outline"
                        size="sm"
                        className="text-destructive hover:bg-destructive/10"
                        disabled={groupDeleting === g.id}
                        onClick={() => deleteGroup(g.id)}
                      >
                        <Trash2 className="h-4 w-4" />
                        {groupDeleting === g.id ? 'در حال حذف…' : 'حذف گروه (لغو برنامه‌های باز)'}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </ScrollArea>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setGroupsOpen(false)}>بستن</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
