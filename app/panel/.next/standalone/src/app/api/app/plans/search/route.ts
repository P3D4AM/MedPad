import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { appEmployee } from '@/lib/auth'
import { normalizeSearchText, sqlNormExpr } from '@/lib/customer-search-fold'
import { localDayKey } from '@/lib/planned-visit'

/**
 * Phase 19 (v1.9.16-dev.14, mission item 4) — the app's PLANS SEARCH.
 *
 * GET /api/app/plans/search
 *   ?q=<phrase>          the search phrase (Persian-normalized server-side)
 *   &page=1               1-based page
 *   &pageSize=25          25/50/100
 *   (&status=… optional plan-status filter — same vocabulary as the
 *    plans list route)
 *
 * Why a DEDICATED endpoint: the plans list route answers a DAY WINDOW;
 * searching would otherwise require the app to fetch every day's page
 * and filter locally — exactly the "local full fetch" the mission
 * forbids. This route answers the phrase against the employee's OWN
 * plans in ONE paginated query.
 *
 * Authorization + privacy (the standing G-1/G-4 model):
 *  * identity comes ONLY from the app token; the where-clause is pinned
 *    to the authenticated employee — a client employeeId is not read;
 *  * the phrase matches the plan's note OR the customer's name — but a
 *    customer who is NOT currently assigned to this employee is NEVER
 *    name-matched (their plans still belong to the schedule, but their
 *    identity must not leak through a search probe); their rows are
 *    returned with the masked customer object, exactly like the list
 *    route (name/lastName/address/phone null, assigned:false).
 *  * the customer-name match runs on the STORED normName shadow column
 *    (the Phase-18 layer — the same fold policy as normalizeSearchText,
 *    by construction); when the layer is absent on a not-yet-migrated
 *    database the identical inline chain is compiled instead (same
 *    results — the established equivalence).
 *
 * Ordering: scheduledAt DESC (newest/upcoming first), id as the
 * deterministic tie-breaker. Times and mirrors are precomputed exactly
 * like the plans list route — the app never does timezone math.
 */
const PAGE_SIZES = [25, 50, 100] as const

interface PlanRow {
  id: string
  customerId: string
  scheduledAt: Date
  durationMin: number
  priority: string
  status: string
  note: string | null
  visitId: string | null
  cnt: bigint | number
}

export async function GET(req: NextRequest) {
  const emp = await appEmployee(req)
  if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })

  const sp = req.nextUrl.searchParams
  const raw = sp.get('q') ?? ''
  const normalizedQ = normalizeSearchText(raw)
  if (!normalizedQ) {
    return NextResponse.json({ ok: false, error: 'عبارت جستجو خالی است' }, { status: 400 })
  }

  let page = Math.trunc(Number(sp.get('page') ?? 1))
  if (!Number.isFinite(page) || page < 1) page = 1
  let pageSize = Math.trunc(Number(sp.get('pageSize') ?? 25))
  if (!PAGE_SIZES.includes(pageSize as (typeof PAGE_SIZES)[number])) pageSize = 25

  const status = sp.get('status')

  // the employee's CURRENT assignments — the only matchable/visible names
  const assigned = await db.assignment.findMany({
    where: { employeeId: emp.id },
    select: { customerId: true },
  })
  const assignedIds = assigned.map((a) => a.customerId)
  const inMarks = assignedIds.length ? assignedIds.map(() => '?').join(',') : 'NULL'

  // the name match expression: the STORED norm column when the layer is
  // present, the identical inline chain otherwise (same fold module)
  const [hasNorm] = await db.$queryRawUnsafe<Array<{ c: number }>>(
    `SELECT COUNT(*) AS c FROM pragma_table_info('Customer') WHERE name='normName'`,
  )
  const nameExpr = (hasNorm?.c ?? 0) > 0 ? `c."normName"` : sqlNormExpr(`c."name"`)

  const t0 = Date.now()
  const like = `%${normalizedQ}%`
  const whereSql =
    `p."employeeId" = ?` +
    (status ? ` AND p."status" = ?` : '') +
    ` AND (( ${sqlNormExpr('p."note"')} LIKE ? )` +
    ` OR (c."id" IS NOT NULL AND (CASE WHEN c."id" IN (${inMarks}) THEN ${nameExpr} ELSE NULL END) LIKE ?))`

  const bind = (pg: number): Array<string | number> =>
    status
      ? [emp.id, status, like, ...assignedIds, like, pageSize, (pg - 1) * pageSize]
      : [emp.id, like, ...assignedIds, like, pageSize, (pg - 1) * pageSize]

  const runPage = async (pg: number): Promise<PlanRow[]> =>
    (await db.$queryRawUnsafe<PlanRow[]>(
      `SELECT p."id", p."customerId", p."scheduledAt", p."durationMin", p."priority", p."status", p."note", p."visitId", COUNT(*) OVER() AS "cnt"
       FROM "PlannedVisit" p LEFT JOIN "Customer" c ON c."id" = p."customerId"
       WHERE ${whereSql}
       ORDER BY p."scheduledAt" DESC, p."id" DESC
       LIMIT ? OFFSET ?`,
      ...bind(pg),
    )) as PlanRow[]

  let rows = await runPage(page)
  const total = rows.length ? Number(rows[0].cnt) : 0
  const pages = Math.max(1, Math.ceil(total / pageSize))
  if (!rows.length && page > 1) {
    // the clamp contract: an over-large page returns the LAST valid page
    page = pages
    rows = await runPage(page)
  }

  // hydrate the customer objects (masked for unassigned — same model as
  // the plans list route)
  const custIds = [...new Set(rows.map((r) => r.customerId))]
  const customers = custIds.length
    ? await db.customer.findMany({
        where: { id: { in: custIds } },
        select: { id: true, name: true, lastName: true, type: true, address: true, phone: true },
      })
    : []
  const custById = new Map(customers.map((c) => [c.id, c]))
  const visitIds = rows.map((r) => r.visitId).filter((v): v is string => !!v)
  const visits = visitIds.length
    ? await db.visit.findMany({
        where: { id: { in: visitIds } },
        select: { id: true, startAt: true, open: true },
      })
    : []
  const visitById = new Map(visits.map((v) => [v.id, v]))

  const now = new Date()
  const p2 = (n: number) => String(n).padStart(2, '0')
  const timeLocal = (d: Date) => `${p2(d.getHours())}:${p2(d.getMinutes())}`

  const plans = rows.map((r) => {
    const c = custById.get(r.customerId)
    const assignedNow = assignedIds.includes(r.customerId)
    const v = r.visitId ? visitById.get(r.visitId) : null
    return {
      id: r.id,
      customerId: r.customerId,
      scheduledAt: r.scheduledAt.toISOString(),
      dayKey: localDayKey(r.scheduledAt),
      timeLocal: timeLocal(r.scheduledAt),
      durationMin: r.durationMin,
      priority: r.priority,
      status: r.status,
      note: r.note,
      visitId: r.visitId,
      visitStartLocal: v ? timeLocal(v.startAt) : null,
      visitOpen: v ? v.open : false,
      overdue: r.status === 'scheduled' && r.scheduledAt.getTime() < now.getTime(),
      customer: assignedNow && c
        ? {
            id: c.id, name: c.name, lastName: c.lastName, type: c.type,
            address: c.address, phone: c.phone, assigned: true,
          }
        : { id: r.customerId, name: null, lastName: null, type: null, address: null, phone: null, assigned: false },
    }
  })

  return NextResponse.json({
    ok: true,
    plans,
    total,
    page,
    pages,
    pageSize,
    truncated: page * pageSize < total,
    normalizedQ,
    dbMs: Date.now() - t0,
    serverTime: now.toISOString(),
  })
}
