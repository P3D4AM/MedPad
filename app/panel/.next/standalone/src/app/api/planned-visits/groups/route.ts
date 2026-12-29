import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import {
  PLAN_GROUP_LIST_LIMIT,
  PLAN_GROUP_SELECT,
  type PlanGroupStats,
} from '@/lib/planned-visit-group'
import { withScheduledAtLocal } from '@/lib/planned-visit'

/**
 * Phase 19 (v1.9.16-dev.14, mission item 2) — the group-planning LIST.
 *
 * GET /api/planned-visits/groups
 *   ?limit=50          (1..100, default 50 — newest first)
 *   ?employeeId=<id>   only this rep's groups
 *
 * Every group row carries its items (customer summary + which plan was
 * materialized) and the aggregated progress stats:
 *   total              items in the group
 *   created            plans actually materialized
 *   skipped            exact-duplicate guards skipped
 *   plansDone          of the materialized plans: linked to a real visit
 *   plansCancelled     … cancelled
 *   plansOpen          … still scheduled / needs_reschedule
 * ADMIN-ONLY.
 */
export async function GET(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const url = new URL(req.url)
  const employeeId = url.searchParams.get('employeeId')
  let limit = Number(url.searchParams.get('limit') ?? 50)
  if (!Number.isFinite(limit) || limit < 1) limit = 50
  limit = Math.min(PLAN_GROUP_LIST_LIMIT, Math.trunc(limit))

  const groups = await db.plannedVisitGroup.findMany({
    where: employeeId ? { employeeId } : undefined,
    select: PLAN_GROUP_SELECT,
    orderBy: { createdAt: 'desc' },
    take: limit,
  })

  // the plans of these groups — ONE query, grouped in memory (no N+1)
  const planIds = groups.flatMap((g) => g.items.map((i) => i.plannedVisitId).filter((v): v is string => !!v))
  const plans = planIds.length
    ? await db.plannedVisit.findMany({
        where: { id: { in: planIds } },
        select: { id: true, status: true },
      })
    : []
  const planStatusById = new Map(plans.map((p) => [p.id, p.status]))

  const out = groups.map((g) => {
    const stats: PlanGroupStats = {
      total: g.items.length,
      created: 0,
      skipped: 0,
      plansDone: 0,
      plansCancelled: 0,
      plansOpen: 0,
    }
    for (const item of g.items) {
      if (item.status === 'created') stats.created += 1
      else stats.skipped += 1
      if (item.plannedVisitId) {
        const st = planStatusById.get(item.plannedVisitId)
        if (st === 'done') stats.plansDone += 1
        else if (st === 'cancelled') stats.plansCancelled += 1
        else if (st === 'scheduled' || st === 'needs_reschedule') stats.plansOpen += 1
      }
    }
    return { ...withScheduledAtLocal(g), stats }
  })

  return NextResponse.json({ ok: true, groups: out, total: out.length, limit })
}
