import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { notifyEmployee } from '@/lib/notify'
import {
  PLAN_OPEN_STATUSES,
  PLAN_SELECT,
  isDuplicatePlan,
  validatePlanInput,
  withScheduledAtLocal,
} from '@/lib/planned-visit'

/**
 * phase 2 / task 1 — reschedule a planned visit (admin panel).
 *
 * POST /api/planned-visits/[id]/reschedule
 *   body: { scheduledAt: ISO-8601 (required), durationMin?, note? }
 *
 * Rescheduling keeps the SAME row (the plan keeps its identity, its audit
 * trail and any future visit link) and moves it to a new time. The status
 * always returns to 'scheduled' — including from 'needs_reschedule', which
 * is exactly the workflow that flag exists for. Done/cancelled plans are
 * refused: they are history, a NEW plan must be created instead. A
 * rescheduled plan is never counted as done by itself.
 *
 * Race safety: conditional updateMany re-checks the open statuses atomically;
 * the duplicate guard rejects colliding with another scheduled plan at the
 * same exact employee+customer+time.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await ctx.params
  const body = await req.json().catch(() => null) as {
    scheduledAt?: string
    durationMin?: number
    note?: string
  } | null

  const existing = await db.plannedVisit.findUnique({ where: { id }, select: PLAN_SELECT })
  if (!existing) return NextResponse.json({ ok: false, error: 'پیدا نشد' }, { status: 404 })

  if (!PLAN_OPEN_STATUSES.includes(existing.status as (typeof PLAN_OPEN_STATUSES)[number])) {
    return NextResponse.json(
      {
        ok: false,
        error:
          existing.status === 'done'
            ? 'این برنامه انجام شده است — برای زمان جدید برنامهٔ جدید بسازید'
            : 'این برنامه لغو شده است — برای زمان جدید برنامهٔ جدید بسازید',
      },
      { status: 409 },
    )
  }

  if (!body?.scheduledAt) {
    return NextResponse.json({ ok: false, error: 'زمان جدید برنامه لازم است' }, { status: 400 })
  }

  // reuse the shared validator: parses + range-checks the new timestamp,
  // validates optional durationMin / note
  const { error, fields } = await validatePlanInput(
    { scheduledAt: body.scheduledAt, durationMin: body.durationMin, note: body.note },
    { requireAll: false },
  )
  if (error || !fields?.scheduledAt) {
    return NextResponse.json({ ok: false, error: error || 'زمان جدید برنامه نامعتبر است' }, { status: 400 })
  }
  const newTime = fields.scheduledAt

  if (await isDuplicatePlan(existing.employeeId, existing.customerId, newTime, id)) {
    return NextResponse.json(
      { ok: false, error: 'برنامهٔ یکسان (کارمند، مشتری و زمان) از قبل برای این زمان ثبت شده است' },
      { status: 409 },
    )
  }

  const data: Record<string, unknown> = { scheduledAt: newTime, status: 'scheduled' }
  if (fields.durationMin !== undefined) data.durationMin = fields.durationMin
  if (fields.note !== undefined) data.note = fields.note

  const res = await db.plannedVisit.updateMany({
    where: { id, status: { in: PLAN_OPEN_STATUSES } }, // atomic re-check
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
  await writeAudit({
    action: 'plannedvisit.reschedule',
    targetType: 'PlannedVisit',
    targetId: id,
    detail: `برنامه‌ریزی مجدد ${plan?.employee.name ?? ''} → ${plan?.customer.name ?? ''}: ${existing.scheduledAt.toISOString()} ← ${newTime.toISOString()}`,
  })

  // package 4: tell the REP their plan moved (eventKey includes the new time
  // so rescheduling twice to the same timestamp notifies once; a different
  // timestamp is genuinely a new event and notifies again).
  await notifyEmployee({
    employeeId: existing.employeeId,
    kind: 'plan',
    title: 'برنامه‌ریزی مجدد بازدید',
    body: `بازدید «${plan?.customer.name ?? 'مشتری'}» به ${plan?.scheduledAtLocal ?? ''} منتقل شد.`,
    customerId: existing.customerId,
    eventKey: `plan-reschedule:${id}:${newTime.getTime()}`,
    entityType: 'plan',
    entityId: id,
  })

  return NextResponse.json({ ok: true, plan })
}
