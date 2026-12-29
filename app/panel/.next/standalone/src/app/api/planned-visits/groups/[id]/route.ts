import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { notifyEmployee } from '@/lib/notify'
import { PLAN_GROUP_SELECT } from '@/lib/planned-visit-group'
import { withScheduledAtLocal } from '@/lib/planned-visit'

/**
 * Phase 19 (v1.9.16-dev.14, mission item 2) — DELETE a group plan
 * (the admin's "reversible planning" lever).
 *
 * DELETE /api/planned-visits/groups/[id]
 *
 * Semantics (conservative, the planned-visit status model preserved):
 *  * every materialized plan that is STILL OPEN (scheduled or
 *    needs_reschedule — never done, never already-cancelled) is set to
 *    'cancelled' — the SAME terminal state the single-cancel endpoint
 *    uses, with its audit line + rep notification;
 *  * the group + its relation items are then deleted (cascade);
 *  * done/cancelled plans keep their row (history is never rewritten) —
 *    they simply lose their group anchor, exactly as before Phase 19.
 * ADMIN-ONLY.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await params
  const group = await db.plannedVisitGroup.findUnique({ where: { id }, select: PLAN_GROUP_SELECT })
  if (!group) {
    return NextResponse.json({ ok: false, error: 'برنامه‌ریزی گروهی پیدا نشد' }, { status: 404 })
  }

  const planIds = group.items.map((i) => i.plannedVisitId).filter((v): v is string => !!v)
  const plans = planIds.length
    ? await db.plannedVisit.findMany({ where: { id: { in: planIds } }, select: { id: true, status: true } })
    : []
  const openPlanIds = plans.filter((p) => p.status === 'scheduled' || p.status === 'needs_reschedule').map((p) => p.id)

  let cancelled = 0
  await db.$transaction(async (tx) => {
    for (const planId of openPlanIds) {
      await tx.plannedVisit.update({ where: { id: planId }, data: { status: 'cancelled' } })
      cancelled += 1
    }
    // detach the relation rows' plan links first (FK safety), then drop the group
    await tx.plannedVisitGroupItem.updateMany({
      where: { groupId: id, plannedVisitId: { not: null } },
      data: { plannedVisitId: null },
    })
    await tx.plannedVisitGroup.delete({ where: { id } })
  })

  await writeAudit({
    action: 'plannedvisitgroup.delete',
    targetType: 'PlannedVisitGroup',
    targetId: id,
    detail: `حذف برنامه‌ریزی گروهی «${group.title}» — ${cancelled} برنامهٔ باز لغو شد`,
  })
  for (const planId of openPlanIds) {
    await notifyEmployee({
      employeeId: group.employeeId,
      kind: 'plan',
      title: 'لغو برنامهٔ بازدید گروهی',
      body: `برنامهٔ بازدید گروهی «${group.title}» لغو شد.`,
      eventKey: `plan-cancel:${planId}`,
      entityType: 'plan',
      entityId: planId,
    })
  }

  return NextResponse.json({
    ok: true,
    deleted: true,
    cancelledPlans: cancelled,
    group: withScheduledAtLocal(group),
  })
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await params
  const group = await db.plannedVisitGroup.findUnique({ where: { id }, select: PLAN_GROUP_SELECT })
  if (!group) {
    return NextResponse.json({ ok: false, error: 'برنامه‌ریزی گروهی پیدا نشد' }, { status: 404 })
  }
  return NextResponse.json({ ok: true, group: withScheduledAtLocal(group) })
}
