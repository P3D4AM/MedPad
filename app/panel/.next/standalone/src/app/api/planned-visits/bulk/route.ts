import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin, getConfig } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { notifyEmployee } from '@/lib/notify'
import { isDuplicatePlan, withScheduledAtLocal } from '@/lib/planned-visit'
import { validatePlanGroupInput } from '@/lib/planned-visit-group'

/**
 * Phase 19 (v1.9.16-dev.14, mission item 2) — GROUP planning: create the
 * SAME plan for MANY customers in one atomic operation.
 *
 * POST /api/planned-visits/bulk
 *   { title, employeeId, customerIds: string[], scheduledAt,
 *     durationMin?, priority?, note? }
 *
 * Semantics (deliberate, mirrors the single-create contract):
 *  * one PlannedVisitGroup row + one PlannedVisitGroupItem RELATION row
 *    per (group, customer);
 *  * an item whose employee+customer+exact-timestamp plan already exists
 *    (still scheduled) is materialized as status='skipped_duplicate' —
 *    the SAME 409-equivalent guard the single path applies, but batch
 *    mode skips instead of failing the whole request;
 *  * every OTHER customer gets a real 'scheduled' PlannedVisit
 *    (identical fields to a single plan: status starts scheduled,
 *    createdById, note, priority, duration);
 *  * every created plan notifies its rep (stable eventKey on the plan
 *    id — the single-create contract, per plan, never per group);
 *  * the whole operation runs in ONE Prisma transaction — a mid-batch
 *    failure leaves NO half group behind.
 *
 * ADMIN-ONLY, like every planned-visits write.
 */
export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const body = await req.json().catch(() => null)
  const { error, fields } = await validatePlanGroupInput(body)
  if (error || !fields) {
    return NextResponse.json({ ok: false, error: error || 'اطلاعات ناقص است' }, { status: 400 })
  }

  const createdById = await getConfig('adminUser', 'admin')

  // pre-compute the duplicate set (outside the transaction — read-only)
  const dupSet = new Set<string>()
  for (const customerId of fields.customerIds) {
    if (await isDuplicatePlan(fields.employeeId, customerId, fields.scheduledAt)) {
      dupSet.add(customerId)
    }
  }

  const result = await db.$transaction(async (tx) => {
    const group = await tx.plannedVisitGroup.create({
      data: {
        title: fields.title,
        employeeId: fields.employeeId,
        scheduledAt: fields.scheduledAt,
        durationMin: fields.durationMin,
        priority: fields.priority,
        note: fields.note,
        createdById,
      },
    })
    const items: Array<{ customerId: string; status: string; plannedVisitId: string | null }> = []
    for (const customerId of fields.customerIds) {
      if (dupSet.has(customerId)) {
        const item = await tx.plannedVisitGroupItem.create({
          data: {
            groupId: group.id,
            customerId,
            status: 'skipped_duplicate',
            errorReason: 'برنامهٔ یکسان (کارمند، مشتری و زمان) از قبل ثبت شده است',
          },
        })
        items.push({ customerId, status: item.status, plannedVisitId: null })
        continue
      }
      const plan = await tx.plannedVisit.create({
        data: {
          employeeId: fields.employeeId,
          customerId,
          scheduledAt: fields.scheduledAt,
          durationMin: fields.durationMin,
          priority: fields.priority,
          note: fields.note,
          status: 'scheduled',
          createdById,
        },
      })
      const item = await tx.plannedVisitGroupItem.create({
        data: { groupId: group.id, customerId, plannedVisitId: plan.id, status: 'created' },
      })
      items.push({ customerId, status: item.status, plannedVisitId: plan.id })
    }
    return { group, items }
  })

  // audit + notifications (outside the transaction — best-effort, never
  // rolls the plans back; the same order the single-create path uses)
  await writeAudit({
    action: 'plannedvisitgroup.create',
    targetType: 'PlannedVisitGroup',
    targetId: result.group.id,
    detail: `برنامه‌ریزی گروهی «${fields.title}» برای ${fields.customerIds.length} مشتری — ${fields.scheduledAt.toISOString()}`,
  })
  const customerNameById = new Map(
    (await db.customer.findMany({
      where: { id: { in: fields.customerIds } },
      select: { id: true, name: true },
    })).map((c) => [c.id, c.name]),
  )
  for (const item of result.items) {
    if (!item.plannedVisitId) continue
    await notifyEmployee({
      employeeId: fields.employeeId,
      kind: 'plan',
      title: 'برنامهٔ بازدید جدید',
      body: `بازدید «${customerNameById.get(item.customerId) ?? 'مشتری'}» (برنامهٔ گروهی «${fields.title}») ثبت شد.`,
      customerId: item.customerId,
      eventKey: `plan-create:${item.plannedVisitId}`,
      entityType: 'plan',
      entityId: item.plannedVisitId,
    })
  }

  return NextResponse.json(
    {
      ok: true,
      group: { ...result.group, scheduledAtLocal: withScheduledAtLocal(result.group).scheduledAtLocal },
      created: result.items.filter((i) => i.status === 'created').length,
      skippedDuplicates: result.items.filter((i) => i.status === 'skipped_duplicate').length,
      total: result.items.length,
    },
    { status: 201 },
  )
}
