import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin, hashPassword } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { resolveNameSplit } from '@/lib/employee-name'

/**
 * phase 1 / task 2 (G-3): employee lifecycle — edit / deactivate /
 * reactivate / password reset, all admin-only, all audited, all preserving
 * history.
 *
 * PUT — edit employee fields (name, phone, password). Validation:
 *   name     non-empty when provided
 *   phone    free-form (nullable)
 *   password >= 4 chars (field passwords are short by design — see the
 *            app-login rate-limit note; the minimum keeps empty/garbage
 *            resets out). A password change REVOKES all app tokens: the
 *            employee re-authenticates with the new password.
 * `active` transitions are accepted here for backward compatibility (the
 * task-1 suite uses PUT {active:false}) and run through the same audited
 * helper as the dedicated /deactivate and /reactivate endpoints.
 */
export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await ctx.params
  const body = await req.json().catch(() => null) as {
    name?: string; phone?: string; password?: string; active?: boolean
    firstName?: string; lastName?: string
  } | null

  const emp = await db.employee.findUnique({ where: { id } })
  if (!emp) return NextResponse.json({ ok: false, error: 'پیدا نشد' }, { status: 404 })

  const data: Record<string, unknown> = {}
  // mission item 2: firstName/lastName (either key present) → store the
  // split + recompute `name`. A missing key KEEPS the stored part (legacy
  // rows have NULL — the admin fills both fields from the panel form).
  // `name` alone stays accepted for backward compatibility.
  const split = resolveNameSplit(body, { firstName: emp.firstName, lastName: emp.lastName })
  if (split.error) {
    return NextResponse.json({ ok: false, error: split.error }, { status: 400 })
  }
  if (split.name !== undefined) {
    data.name = split.name
    data.firstName = split.firstName ?? null
    data.lastName = split.lastName ?? null
  }
  if (body?.name !== undefined && split.name === undefined) {
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return NextResponse.json({ ok: false, error: 'نام نمی‌تواند خالی باشد' }, { status: 400 })
    }
    data.name = body.name.trim()
  }
  if (body?.phone !== undefined) data.phone = body.phone || null
  if (body?.password !== undefined && body.password !== '') {
    if (typeof body.password !== 'string' || body.password.length < 4) {
      return NextResponse.json({ ok: false, error: 'رمز عبور باید حداقل ۴ نویسه باشد' }, { status: 400 })
    }
    data.password = hashPassword(body.password)
  }

  // ── password reset revokes every app token (forced re-login) ──
  let revokedOnReset = 0
  if (data.password) {
    const res = await db.appToken.updateMany({
      where: { employeeId: id, revokedAt: null },
      data: { revokedAt: new Date() },
    })
    revokedOnReset = res.count
  }

  // ── active transition through the shared, audited helper ──
  if (body?.active !== undefined && typeof body.active === 'boolean' && body.active !== emp.active) {
    await setEmployeeActive(id, body.active, emp.name)
  }

  const row = await db.employee.update({
    where: { id },
    data,
    // v1.9.12 (phase 1): never serialize the password hash back to the client
    select: { id: true, username: true, name: true, firstName: true, lastName: true, phone: true, active: true, createdAt: true, updatedAt: true },
  })

  const changes: string[] = []
  if (split.name !== undefined) changes.push('نام (کوچک/خانوادگی)')
  else if (data.name !== undefined) changes.push('نام')
  if (data.phone !== undefined) changes.push('تلفن')
  if (data.password !== undefined) changes.push(`رمز عبور (+ابطال ${revokedOnReset} نشست)`)
  await writeAudit({
    action: data.password ? 'employee.password-reset' : 'employee.update',
    targetType: 'Employee',
    targetId: id,
    detail: `ویرایش ${emp.username}: ${changes.join('، ') || 'بدون تغییر'}`,
  })

  return NextResponse.json({ ok: true, employee: row })
}

/** Shared active-transition helper: flips `active`, revokes ALL app tokens
 *  on deactivate (immediate loss of access), audits both directions.
 *  Reactivation does NOT restore revoked tokens — the employee logs in
 *  again through the normal flow and gets a fresh token. */
async function setEmployeeActive(employeeId: string, active: boolean, empName: string): Promise<void> {
  let revoked = 0
  if (!active) {
    const res = await db.appToken.updateMany({
      where: { employeeId, revokedAt: null },
      data: { revokedAt: new Date() },
    })
    revoked = res.count
  }
  await db.employee.update({ where: { id: employeeId }, data: { active } })
  await writeAudit({
    action: active ? 'employee.reactivate' : 'employee.deactivate',
    targetType: 'Employee',
    targetId: employeeId,
    detail: active
      ? `فعال‌سازی مجدد ${empName}`
      : `غیرفعال‌سازی ${empName} — ${revoked} نشست اپ فوراً باطل شد`,
  })
}

/**
 * DELETE — remove employee (cascade tokens, assignments, notifications).
 *
 * v1.9.12 (phase 1 / task 1): Checkin and Visit reference Employee WITHOUT
 * onDelete: Cascade (history must never be destroyed silently), so deleting
 * an employee who has any attendance record used to blow up as an unhandled
 * Prisma FK-constraint error → HTTP 500. The route now refuses with a clear,
 * actionable 409 and tells the admin to deactivate instead; employees with
 * no history are still hard-deleted as before.
 *
 * G-3 note: the panel's ADMIN account lives in Config (not the Employee
 * table), so employee deletion/deactivation can never lock the admin out.
 */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await ctx.params
  const emp = await db.employee.findUnique({ where: { id } })
  if (!emp) return NextResponse.json({ ok: false, error: 'پیدا نشد' }, { status: 404 })
  const [checkins, visits, planned] = await Promise.all([
    db.checkin.count({ where: { employeeId: id } }),
    db.visit.count({ where: { employeeId: id } }),
    // phase 2 / task 1: plans reference the employee with ON DELETE RESTRICT —
    // count them here so the guard stays ahead of the FK (409, not a 500).
    db.plannedVisit.count({ where: { employeeId: id } }),
  ])
  if (checkins > 0 || visits > 0 || planned > 0) {
    return NextResponse.json(
      {
        ok: false,
        error: `این کارمند سابقهٔ حضور و غیاب دارد (${checkins} ثبت و ${visits} ویزیت و ${planned} برنامهٔ بازدید) و حذفش ممکن نیست — برای قطع دسترسی، همان را غیرفعال (active=false) کنید`,
        checkins,
        visits,
        planned,
      },
      { status: 409 },
    )
  }
  await db.employee.delete({ where: { id } })
  await writeAudit({
    action: 'employee.delete',
    targetType: 'Employee',
    targetId: id,
    detail: `حذف کامل ${emp.username} (بدون سابقه)`,
  })
  return NextResponse.json({ ok: true })
}
