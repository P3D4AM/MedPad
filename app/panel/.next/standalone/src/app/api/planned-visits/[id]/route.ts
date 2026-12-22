import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import {
  PLAN_OPEN_STATUSES,
  PLAN_PUT_STATUSES,
  PLAN_SELECT,
  isDuplicatePlan,
  validatePlanInput,
  withScheduledAtLocal,
  type PlanStatus,
} from '@/lib/planned-visit'

/**
 * phase 2 / task 1 — single planned visit (admin panel).
 *
 * GET  /api/planned-visits/[id] — full detail (employee, customer, linked
 *      real visit). 404 when the id does not exist. Admin-only.
 *
 * PUT  /api/planned-visits/[id] — edit any plan field (employee, customer,
 *      scheduledAt, durationMin, priority, note) while the plan is still
 *      OPEN ('scheduled' | 'needs_reschedule'). Closed plans ('done' |
 *      'cancelled') are immutable — the admin creates a NEW plan instead
 *      (keeps the done-count and the audit trail honest).
 *      PUT also accepts `status` restricted to the two open states, i.e. an
 *      admin can flag 'needs_reschedule' from here; 'done'/'cancelled' can
 *      ONLY be reached through the server linkage / the cancel endpoint.
 *
 * Race safety: the status guard is re-checked INSIDE the conditional update
 * (`updateMany({ where: { id, status: { in: OPEN } } })`), so two concurrent
 * edits cannot both pass a stale check — the loser gets 409, not corruption.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await ctx.params
  const plan = await db.plannedVisit.findUnique({ where: { id }, select: PLAN_SELECT })
  if (!plan) return NextResponse.json({ ok: false, error: 'پیدا نشد' }, { status: 404 })
  return NextResponse.json({ ok: true, plan: withScheduledAtLocal(plan) })
}

export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await ctx.params
  const body = await req.json().catch(() => null) as {
    employeeId?: string
    customerId?: string
    scheduledAt?: string
    durationMin?: number
    priority?: string
    note?: string | null
    status?: string
  } | null

  const existing = await db.plannedVisit.findUnique({ where: { id }, select: PLAN_SELECT })
  if (!existing) return NextResponse.json({ ok: false, error: 'پیدا نشد' }, { status: 404 })

  if (!PLAN_OPEN_STATUSES.includes(existing.status as (typeof PLAN_OPEN_STATUSES)[number])) {
    return NextResponse.json(
      {
        ok: false,
        error:
          existing.status === 'done'
            ? 'این برنامه انجام شده و قابل ویرایش نیست — برای بازدید بعدی برنامهٔ جدید بسازید'
            : 'این برنامه لغو شده و قابل ویرایش نیست — برای بازدید بعدی برنامهٔ جدید بسازید',
      },
      { status: 409 },
    )
  }

  // optional status transition (open <-> open only)
  let newStatus: PlanStatus | undefined
  if (body?.status !== undefined) {
    if (!PLAN_PUT_STATUSES.includes(body.status as (typeof PLAN_PUT_STATUSES)[number])) {
      return NextResponse.json(
        { ok: false, error: 'وضعیت فقط می‌تواند «برنامه‌ریزی‌شده» یا «نیازمند برنامه‌ریزی مجدد» باشد' },
        { status: 400 },
      )
    }
    newStatus = body.status as PlanStatus
  }

  // shared field validation (only provided keys are touched)
  const { error, fields } = await validatePlanInput(body, { requireAll: false })
  if (error) return NextResponse.json({ ok: false, error }, { status: 400 })
  const data: Record<string, unknown> = { ...fields }
  if (newStatus) data.status = newStatus

  // duplicate guard when the timestamp (or worker/target pair) changes
  const empId = (fields?.employeeId as string) ?? existing.employeeId
  const custId = (fields?.customerId as string) ?? existing.customerId
  const when = (fields?.scheduledAt as Date | undefined) ?? existing.scheduledAt
  if (fields?.scheduledAt || fields?.employeeId || fields?.customerId) {
    if (await isDuplicatePlan(empId, custId, when, id)) {
      return NextResponse.json(
        { ok: false, error: 'برنامهٔ یکسان (کارمند، مشتری و زمان) از قبل برای این زمان ثبت شده است' },
        { status: 409 },
      )
    }
  }

  if (Object.keys(data).length === 0) {
    return NextResponse.json({ ok: true, plan: withScheduledAtLocal(existing) }) // nothing to change
  }

  // conditional update — re-checks openness atomically
  const res = await db.plannedVisit.updateMany({
    where: { id, status: { in: PLAN_OPEN_STATUSES } },
    data,
  })
  if (res.count === 0) {
    return NextResponse.json(
      { ok: false, error: 'وضعیت برنامه هم‌اکنون تغییر کرده است — دوباره بارگذاری کنید' },
      { status: 409 },
    )
  }

  const planRow = await db.plannedVisit.findUnique({ where: { id }, select: PLAN_SELECT })
  const plan = planRow ? withScheduledAtLocal(planRow) : null
  const changed: string[] = []
  if (fields?.employeeId) changed.push('کارمند')
  if (fields?.customerId) changed.push('مشتری')
  if (fields?.scheduledAt) changed.push('زمان')
  if (fields?.durationMin !== undefined) changed.push('مدت')
  if (fields?.priority) changed.push('اولویت')
  if (fields?.note !== undefined) changed.push('توضیحات')
  if (newStatus) changed.push(`وضعیت→${newStatus === 'scheduled' ? 'برنامه‌ریزی‌شده' : 'نیازمند برنامه‌ریزی مجدد'}`)
  await writeAudit({
    action: 'plannedvisit.update',
    targetType: 'PlannedVisit',
    targetId: id,
    detail: `ویرایش برنامهٔ ${plan?.employee.name ?? ''} → ${plan?.customer.name ?? ''}: ${changed.join('، ')}`,
  })

  return NextResponse.json({ ok: true, plan })
}
