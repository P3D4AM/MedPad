'use client'

import { useCallback, useEffect, useState } from 'react'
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
import {
  Check,
  History,
  Inbox,
  KeyRound,
  Link2,
  Lock,
  LockOpen,
  Pencil,
  Plus,
  RefreshCw,
  ScrollText,
  Trash2,
  Unlink,
  UserPlus,
  X,
} from 'lucide-react'
import type { Assignment, AssignmentRequest, Customer, Employee } from '@/lib/types'
import { faDateTime } from '@/lib/realtime'

interface AuditEntry {
  id: string
  actorId: string
  action: string
  detail?: string | null
  outcome: string
  createdAt: string
}

export default function EmployeesTab({ refreshKey }: { refreshKey: number }) {
  const [rows, setRows] = useState<Employee[]>([])
  const [customers, setCustomers] = useState<Customer[]>([])
  const [loading, setLoading] = useState(true)
  const [adding, setAdding] = useState(false)
  // mission item 2: first/last name are edited independently; `name`
  // (the full display name) is derived server-side from the two parts.
  const [form, setForm] = useState({ username: '', password: '', firstName: '', lastName: '', phone: '' })
  const [assignEmp, setAssignEmp] = useState<Employee | null>(null)
  const [assignCus, setAssignCus] = useState('')
  const [saving, setSaving] = useState(false)
  // G-3 (phase 1 / task 2): lifecycle state
  const [editEmp, setEditEmp] = useState<Employee | null>(null)
  const [editForm, setEditForm] = useState({ firstName: '', lastName: '', phone: '' })
  const [passEmp, setPassEmp] = useState<Employee | null>(null)
  const [passForm, setPassForm] = useState({ password: '', confirm: '' })
  const [auditOpen, setAuditOpen] = useState(false)
  const [auditRows, setAuditRows] = useState<AuditEntry[]>([])
  // package 6 — assignment requests from the reps
  const [requests, setRequests] = useState<AssignmentRequest[]>([])
  const [reqShowAll, setReqShowAll] = useState(false)
  const [reqBusy, setReqBusy] = useState<string | null>(null)
  const [rejectReq, setRejectReq] = useState<AssignmentRequest | null>(null)
  const [rejectNote, setRejectNote] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [e, c, ar] = await Promise.all([
        fetch('/api/employees', { cache: 'no-store' }).then((r) => r.json()),
        fetch('/api/customers', { cache: 'no-store' }).then((r) => r.json()),
        fetch('/api/assignment-requests', { cache: 'no-store' }).then((r) => r.json()),
      ])
      if (e.ok) setRows(e.employees)
      if (c.ok) setCustomers(c.customers)
      if (ar.ok) setRequests(ar.requests)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load, refreshKey])

  async function addEmployee() {
    setSaving(true)
    try {
      const res = await fetch('/api/employees', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(form),
      })
      const data = await res.json()
      if (data.ok) {
        setAdding(false)
        setForm({ username: '', password: '', firstName: '', lastName: '', phone: '' })
        await load()
      } else alert(data.error || 'خطا')
    } finally {
      setSaving(false)
    }
  }

  async function addAssignment() {
    if (!assignEmp || !assignCus) return
    setSaving(true)
    try {
      const res = await fetch('/api/assignments', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ employeeId: assignEmp.id, customerId: assignCus }),
      })
      const data = await res.json()
      if (!data.ok && res.status !== 409) alert(data.error || 'خطا')
      setAssignEmp(null)
      setAssignCus('')
      await load()
    } finally {
      setSaving(false)
    }
  }

  async function removeAssignment(employeeId: string, customerId: string) {
    await fetch(`/api/assignments?employeeId=${employeeId}&customerId=${customerId}`, {
      method: 'DELETE',
    })
    await load()
  }

  // G-2 (phase 1 / task 2): revoke ALL active app tokens of an employee —
  // takes effect immediately for subsequent server requests.
  async function revokeTokens(emp: Employee) {
    if (!confirm(`همهٔ نشست‌های اپ ${emp.name} فوراً باطل شود؟ (کاربر باید دوباره وارد شود)`)) return
    const res = await fetch(`/api/employees/${emp.id}/tokens/revoke`, { method: 'POST' })
    const data = await res.json().catch(() => ({ ok: false }))
    if (data.ok) {
      alert(data.revoked > 0 ? `${data.revoked} نشست باطل شد` : 'نشست فعالی وجود نداشت')
      await load()
    } else alert(data.error || 'خطا در ابطال نشست‌ها')
  }

  // G-3: edit employee (name / phone — username is immutable)
  async function saveEdit() {
    if (!editEmp) return
    setSaving(true)
    try {
      const res = await fetch(`/api/employees/${editEmp.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(editForm),
      })
      const data = await res.json()
      if (data.ok) {
        setEditEmp(null)
        await load()
      } else alert(data.error || 'خطا')
    } finally {
      setSaving(false)
    }
  }

  // G-3: password reset — revokes all app tokens, forces re-login
  async function savePassword() {
    if (!passEmp) return
    if (passForm.password !== passForm.confirm) {
      alert('رمز و تکرار آن یکسان نیست')
      return
    }
    setSaving(true)
    try {
      const res = await fetch(`/api/employees/${passEmp.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: passForm.password }),
      })
      const data = await res.json()
      if (data.ok) {
        alert('رمز تغییر کرد و همهٔ نشست‌های اپ این کارمند باطل شد')
        setPassEmp(null)
        setPassForm({ password: '', confirm: '' })
        await load()
      } else alert(data.error || 'خطا')
    } finally {
      setSaving(false)
    }
  }

  // G-3: deactivate / reactivate (both audited; deactivate revokes tokens)
  async function toggleActive(emp: Employee) {
    const disabling = emp.active
    const msg = disabling
      ? `${emp.name} غیرفعال شود؟ همهٔ نشست‌های اپ فوراً باطل می‌شوند و سابقهٔ او محفوظ می‌ماند.`
      : `${emp.name} دوباره فعال شود؟ (نشست‌های قبلی بازنمی‌گردند؛ باید دوباره وارد شود)`
    if (!confirm(msg)) return
    const res = await fetch(`/api/employees/${emp.id}/${disabling ? 'deactivate' : 'reactivate'}`, {
      method: 'POST',
    })
    const data = await res.json().catch(() => ({ ok: false }))
    if (!data.ok && res.status !== 409) alert(data.error || 'خطا')
    await load()
  }

  // G-3: hard delete (only allowed for employees without attendance history)
  async function deleteEmployee(emp: Employee) {
    if (!confirm(`${emp.name} برای همیشه حذف شود؟ فقط برای کارمند بدون سابقهٔ حضور ممکن است.`)) return
    const res = await fetch(`/api/employees/${emp.id}`, { method: 'DELETE' })
    const data = await res.json().catch(() => ({ ok: false }))
    if (data.ok) await load()
    else alert(data.error || 'خطا')
  }

  // G-3: audit trail viewer
  async function openAudit() {
    setAuditOpen(true)
    const res = await fetch('/api/audit-log?limit=100', { cache: 'no-store' })
    const data = await res.json().catch(() => ({ ok: false }))
    if (data.ok) setAuditRows(data.entries)
  }

  // package 6 — approve / reject an assignment request
  async function approveRequest(r: AssignmentRequest) {
    setReqBusy(r.id)
    try {
      const res = await fetch(`/api/assignment-requests/${r.id}/approve`, { method: 'POST' })
      const data = await res.json().catch(() => ({ ok: false }))
      if (data.ok) await load()
      else alert(data.error || 'خطا در تأیید درخواست')
    } finally {
      setReqBusy(null)
    }
  }

  async function rejectRequest() {
    if (!rejectReq) return
    setReqBusy(rejectReq.id)
    try {
      const res = await fetch(`/api/assignment-requests/${rejectReq.id}/reject`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ adminNote: rejectNote }),
      })
      const data = await res.json().catch(() => ({ ok: false }))
      if (data.ok) {
        setRejectReq(null)
        setRejectNote('')
        await load()
      } else alert(data.error || 'خطا در رد درخواست')
    } finally {
      setReqBusy(null)
    }
  }

  const activeCount = rows.filter((r) => r.active).length
  const pendingReqs = requests.filter((r) => r.status === 'pending')
  const shownReqs = reqShowAll ? requests : pendingReqs

  return (
    <div className="space-y-4">
      {/* package 6 — assignment requests from the reps */}
      {(pendingReqs.length > 0 || reqShowAll) && (
        <div className="rounded-xl border bg-warning/10/50">
          <div className="flex items-center gap-2 border-b px-3 py-2 flex-wrap">
            <Inbox className="h-4 w-4 text-warning" />
            <span className="text-sm font-medium">درخواست‌های تخصیص مشتری</span>
            {pendingReqs.length > 0 && (
              <Badge className="bg-warning/100 hover:bg-warning/100">
                {pendingReqs.length.toLocaleString('fa-IR')} در انتظار
              </Badge>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="mr-auto h-7 text-xs"
              onClick={() => setReqShowAll((v) => !v)}
            >
              {reqShowAll ? 'فقط در انتظار' : 'نمایش همه'}
            </Button>
          </div>
          <div className="divide-y">
            {shownReqs.length === 0 && (
              <p className="px-3 py-2.5 text-sm text-muted-foreground">درخواستی ثبت نشده است</p>
            )}
            {shownReqs.slice(0, 20).map((r) => (
              <div key={r.id} className="flex items-start gap-2 px-3 py-2.5 flex-wrap">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-medium">
                      {r.employee ? r.employee.name : 'مدرپ حذف‌شده'}
                    </span>
                    <span className="text-xs text-muted-foreground">→</span>
                    <span className="text-sm">
                      {r.customer ? `«${r.customer.name}»` : 'مشتری حذف‌شده'}
                    </span>
                    {r.status === 'pending' ? (
                      <Badge variant="outline" className="border-warning text-warning">در انتظار</Badge>
                    ) : r.status === 'approved' ? (
                      <Badge variant="outline" className="border-emerald-500 text-emerald-700">تأییدشده</Badge>
                    ) : (
                      <Badge variant="outline" className="border-red-500 text-red-700">ردشده</Badge>
                    )}
                    <span className="text-xs text-muted-foreground">{faDateTime(r.createdAt)}</span>
                  </div>
                  {r.note && <p className="mt-1 text-xs text-muted-foreground">یادداشت مدرپ: {r.note}</p>}
                  {r.adminNote && (
                    <p className="mt-0.5 text-xs text-muted-foreground">پاسخ مدیر: {r.adminNote}</p>
                  )}
                </div>
                {r.status === 'pending' && (
                  <div className="flex items-center gap-1">
                    <Button
                      size="sm"
                      className="h-8 bg-emerald-600 hover:bg-emerald-700"
                      disabled={reqBusy === r.id}
                      onClick={() => approveRequest(r)}
                    >
                      <Check className="h-4 w-4" /> تأیید
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-8 text-destructive hover:text-destructive"
                      disabled={reqBusy === r.id}
                      onClick={() => { setRejectReq(r); setRejectNote('') }}
                    >
                      <X className="h-4 w-4" /> رد
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="flex items-center gap-2 flex-wrap">
        <Button size="sm" className="bg-primary hover:bg-primary/90" onClick={() => setAdding(true)}>
          <UserPlus className="h-4 w-4" /> کارمند جدید
        </Button>
        <Button variant="outline" size="sm" onClick={openAudit}>
          <ScrollText className="h-4 w-4" /> گزارش اقدامات
        </Button>
        <Button variant="outline" size="sm" onClick={load} disabled={loading}>
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
        </Button>
        <span className="text-sm text-muted-foreground mr-auto">
          {activeCount.toLocaleString('fa-IR')} کارمند فعال از {rows.length.toLocaleString('fa-IR')}
        </span>
      </div>

      <ScrollArea className="h-[62vh] rounded-xl border">
        <div className="divide-y mp-scroll">
          {rows.map((e) => (
            <div key={e.id} className="p-4">
              <div className="flex items-center gap-2 flex-wrap">
                <span className={`font-medium ${e.active ? '' : 'line-through opacity-60'}`}>{e.name}</span>
                <Badge variant="outline" dir="ltr">
                  {e.username}
                </Badge>
                {e.phone && <span className="text-xs text-muted-foreground" dir="ltr">{e.phone}</span>}
                {!e.active && <Badge variant="destructive">غیرفعال</Badge>}
                <span className="text-xs text-muted-foreground">
                  {e._count?.checkins ?? 0} چک‌این
                </span>
                <span className="text-xs text-muted-foreground" title="نشست‌های اپ صادرشده">
                  {e._count?.tokens ?? 0} نشست اپ
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1">
                <Button variant="ghost" size="sm" onClick={() => { setEditEmp(e); setEditForm({ firstName: e.firstName || '', lastName: e.lastName || '', phone: e.phone || '' }) }}>
                  <Pencil className="h-3.5 w-3.5" /> ویرایش
                </Button>
                <Button variant="ghost" size="sm" onClick={() => { setPassEmp(e); setPassForm({ password: '', confirm: '' }) }}>
                  <KeyRound className="h-3.5 w-3.5" /> تغییر رمز
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className={e.active ? 'text-destructive hover:text-destructive' : 'text-emerald-600'}
                  onClick={() => toggleActive(e)}
                >
                  {e.active ? <><Lock className="h-3.5 w-3.5" /> غیرفعال‌سازی</> : <><LockOpen className="h-3.5 w-3.5" /> فعال‌سازی</>}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-destructive hover:text-destructive"
                  onClick={() => revokeTokens(e)}
                  title="ابطال همهٔ نشست‌های اپ این کارمند"
                >
                  <KeyRound className="h-3.5 w-3.5" /> قطع دسترسی اپ
                </Button>
                <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => deleteEmployee(e)} title="حذف کامل (فقط بدون سابقه)">
                  <Trash2 className="h-3.5 w-3.5" /> حذف
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="mr-auto"
                  onClick={() => {
                    setAssignEmp(e)
                    setAssignCus('')
                  }}
                >
                  <Link2 className="h-4 w-4 text-primary" /> انتساب مشتری
                </Button>
              </div>
              {e.assignments && e.assignments.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {e.assignments.map((a) => (
                    <Badge key={a.id} variant="secondary" className="gap-1 py-1">
                      {a.customer.name}
                      <button
                        onClick={() => removeAssignment(e.id, a.customer.id)}
                        title="حذف انتساب"
                        className="text-destructive hover:text-destructive/80"
                      >
                        <Unlink className="h-3 w-3" />
                      </button>
                    </Badge>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </ScrollArea>

      {/* Add employee dialog */}
      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent dir="rtl" className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>افزودن کارمند</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>نام</Label>
                <Input value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} data-testid="emp-first-name" />
              </div>
              <div className="space-y-1">
                <Label>نام خانوادگی</Label>
                <Input value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} data-testid="emp-last-name" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>نام کاربری</Label>
                <Input dir="ltr" className="text-left" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
              </div>
              <div className="space-y-1">
                <Label>تلفن</Label>
                <Input dir="ltr" className="text-left" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
              </div>
            </div>
            <div className="space-y-1">
              <Label>رمز عبور</Label>
              <Input dir="ltr" className="text-left" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAdding(false)}>
              انصراف
            </Button>
            <Button className="bg-primary hover:bg-primary/90" onClick={addEmployee} disabled={saving}>
              ذخیره
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* G-3: edit employee dialog */}
      <Dialog open={editEmp !== null} onOpenChange={(o) => !o && setEditEmp(null)}>
        <DialogContent dir="rtl" className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>ویرایش {editEmp?.name}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>نام</Label>
                <Input value={editForm.firstName} onChange={(e) => setEditForm({ ...editForm, firstName: e.target.value })} data-testid="emp-edit-first-name" />
              </div>
              <div className="space-y-1">
                <Label>نام خانوادگی</Label>
                <Input value={editForm.lastName} onChange={(e) => setEditForm({ ...editForm, lastName: e.target.value })} data-testid="emp-edit-last-name" />
              </div>
            </div>
            <div className="space-y-1">
              <Label>تلفن</Label>
              <Input dir="ltr" className="text-left" value={editForm.phone} onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })} />
            </div>
            <p className="text-xs text-muted-foreground">
              نام کاربری ({editEmp?.username}) قابل تغییر نیست.
              {!editEmp?.firstName && !editEmp?.lastName && (
                <span className="block mt-1" data-testid="emp-edit-legacy-hint">
                  نام ثبت‌شدهٔ فعلی: «{editEmp?.name}» — نام و نام خانوادگی را جداگانه وارد کنید تا خوشامدگویی اپ فقط با نام کوچک نمایش داده شود.
                </span>
              )}
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditEmp(null)}>
              انصراف
            </Button>
            <Button className="bg-primary hover:bg-primary/90" onClick={saveEdit} disabled={saving}>
              ذخیره
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* G-3: password reset dialog */}
      <Dialog open={passEmp !== null} onOpenChange={(o) => !o && setPassEmp(null)}>
        <DialogContent dir="rtl" className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>تغییر رمز {passEmp?.name}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <div className="space-y-1">
              <Label>رمز جدید</Label>
              <Input dir="ltr" className="text-left" type="password" value={passForm.password} onChange={(e) => setPassForm({ ...passForm, password: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label>تکرار رمز جدید</Label>
              <Input dir="ltr" className="text-left" type="password" value={passForm.confirm} onChange={(e) => setPassForm({ ...passForm, confirm: e.target.value })} />
            </div>
            <p className="text-xs text-muted-foreground">
              با تغییر رمز، همهٔ نشست‌های اپ این کارمند باطل می‌شوند و باید با رمز جدید دوباره وارد شود.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPassEmp(null)}>
              انصراف
            </Button>
            <Button className="bg-primary hover:bg-primary/90" onClick={savePassword} disabled={saving || !passForm.password}>
              تغییر رمز
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* G-3: audit trail viewer */}
      <Dialog open={auditOpen} onOpenChange={setAuditOpen}>
        <DialogContent dir="rtl" className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <History className="h-4 w-4" /> گزارش اقدامات مدیر
            </DialogTitle>
          </DialogHeader>
          <ScrollArea className="h-[50vh] rounded-lg border">
            <div className="divide-y text-sm">
              {auditRows.length === 0 && (
                <p className="p-4 text-center text-muted-foreground">هنوز اقدامی ثبت نشده</p>
              )}
              {auditRows.map((a) => (
                <div key={a.id} className="p-2.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <Badge variant="secondary" dir="ltr">{a.action}</Badge>
                    <span className="text-xs text-muted-foreground">{faDateTime(a.createdAt)}</span>
                    <span className="text-xs text-muted-foreground" dir="ltr">{a.actorId}</span>
                  </div>
                  {a.detail && <p className="mt-1 text-xs">{a.detail}</p>}
                </div>
              ))}
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>

      {/* package 6 — reject an assignment request (optional note for the rep) */}
      <Dialog open={rejectReq !== null} onOpenChange={(o) => !o && setRejectReq(null)}>
        <DialogContent dir="rtl" className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>رد درخواست تخصیص</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3">
            <p className="text-sm">
              {rejectReq?.employee ? rejectReq.employee.name : 'مدرپ حذف‌شده'} ←{' '}
              {rejectReq?.customer ? `«${rejectReq.customer.name}»` : 'مشتری حذف‌شده'}
            </p>
            <div className="space-y-1">
              <Label>یادداشت برای مدرپ (اختیاری)</Label>
              <Input
                value={rejectNote}
                onChange={(e) => setRejectNote(e.target.value)}
                placeholder="مثلاً: این مشتری به مدرپ دیگری اختصاص دارد"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRejectReq(null)}>
              انصراف
            </Button>
            <Button
              variant="destructive"
              onClick={rejectRequest}
              disabled={reqBusy === rejectReq?.id}
            >
              رد درخواست
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Assign dialog */}
      <Dialog open={assignEmp !== null} onOpenChange={(o) => !o && setAssignEmp(null)}>
        <DialogContent dir="rtl" className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>انتساب مشتری به {assignEmp?.name}</DialogTitle>
          </DialogHeader>
          <div className="space-y-1">
            <Label>مشتری</Label>
            <Select value={assignCus} onValueChange={setAssignCus}>
              <SelectTrigger>
                <SelectValue placeholder="انتخاب کنید…" />
              </SelectTrigger>
              <SelectContent>
                {customers.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setAssignEmp(null)}>
              انصراف
            </Button>
            <Button className="bg-primary hover:bg-primary/90" onClick={addAssignment} disabled={saving || !assignCus}>
              <Plus className="h-4 w-4" /> انتساب
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
