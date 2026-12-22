import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { notifyEmployee } from '@/lib/notify'
import { PLAN_OPEN_STATUSES, PLAN_SELECT, withScheduledAtLocal } from '@/lib/planned-visit'

/**
 * phase 2 / task 1 — cancel a planned visit (admin panel).
 *
 * POST /api/planned-visits/[id]/cancel   body: { reason?: string }
 *
 * Cancel is TERMINAL: a cancelled plan can never be edited, rescheduled or
 * completed afterwards — and it is never counted as a done visit. Allowed
 * only while the plan is still open ('scheduled' | 'needs_reschedule');
 * cancelling a 'done' plan is refused (the visit really happened — the
 * record must stay). The optional Persian reason is APPENDED to the plan's
 * note (visible in the UI, never silently overwriting it) and recorded in
 * the audit trail.
 *
 * Race safety: the transition runs as one conditional updateMany — a
 * concurrent reschedule/cancel that wins first makes this one return 409.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await ctx.params
  const body = await req.json().catch(() => null) as { reason?: string } | null

  const existing = await db.plannedVisit.findUnique({ where: { id }, select: PLAN_SELECT })
  if (!existing) return NextResponse.json({ ok: false, error: 'پیدا نشد' }, { status: 404 })

  if (!PLAN_OPEN_STATUSES.includes(existing.status as (typeof PLAN_OPEN_STATUSES)[number])) {
    return NextResponse.json(
      {
        ok: false,
        error:
          existing.status === 'done'
            ? 'این برنامه انجام شده است و قابل لغو نیست — بازدید واقعی ثبت شده است'
            : 'این برنامه قبلاً لغو شده است',
      },
      { status: 409 },
    )
  }

  const reason = (body?.reason || '').trim().slice(0, 500)
  const note = reason
    ? existing.note
      ? `${existing.note}\nدلیل لغو: ${reason}`
      : `دلیل لغو: ${reason}`
    : existing.note

  const res = await db.plannedVisit.updateMany({
    where: { id, status: { in: PLAN_OPEN_STATUSES } }, // atomic re-check
    data: { status: 'cancelled', note },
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
    action: 'plannedvisit.cancel',
    targetType: 'PlannedVisit',
    targetId: id,
    detail: `لغو برنامهٔ ${plan?.employee.name ?? ''} → ${plan?.customer.name ?? ''}${reason ? ` — دلیل: ${reason}` : ''}`,
  })


  // package 4: tell the REP the plan was cancelled (terminal event — the
  // eventKey on the plan id means a retried cancel can never re-notify).
  await notifyEmployee({
    employeeId: existing.employeeId,
    kind: 'plan',
    title: 'لغو برنامهٔ بازدید',
    body: `بازدید «${plan?.customer.name ?? 'مشتری'}» لغو شد.${reason ? ` دلیل: ${reason}` : ''}`,
    customerId: existing.customerId,
    eventKey: `plan-cancel:${id}`,
    entityType: 'plan',
    entityId: id,
  })

  return NextResponse.json({ ok: true, plan })
}
