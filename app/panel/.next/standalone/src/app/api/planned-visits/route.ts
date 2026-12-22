import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin, getConfig } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { notifyEmployee } from '@/lib/notify'
import {
  PLAN_LIST_LIMIT,
  PLAN_STATUSES,
  PLAN_SELECT,
  isDuplicatePlan,
  localDayRange,
  localDayKey,
  parseDayParam,
  validatePlanInput,
  withScheduledAtLocal,
} from '@/lib/planned-visit'

/**
 * phase 2 / task 1 — planned field visits (admin panel).
 *
 * GET /api/planned-visits
 *   Filters (all optional, combinable):
 *     date=YYYY-MM-DD        plans whose scheduledAt falls in that server-local
 *                            day (default: TODAY)
 *     from=YYYY-MM-DD&to=…   inclusive day range instead of a single day
 *     employeeId=<id>         only this employee's plans
 *     customerId=<id>         only this customer's plans
 *     status=<status>         scheduled|done|cancelled|needs_reschedule
 *   Each row carries employee/customer summaries, the linked real visit (if
 *   any) and `actualVisit` — a same-day real visit for the same employee +
 *   customer that is NOT linked to this plan (surfaces missed linkages to the
 *   admin). Responses are capped at PLAN_LIST_LIMIT with `truncated:true`.
 *
 * POST /api/planned-visits
 *   Creates a plan. Status always starts 'scheduled' (the client cannot
 *   choose it). Duplicate-submit guard: an identical scheduled plan (same
 *   employee+customer+exact timestamp) returns 409 instead of a second row.
 *   Both endpoints are ADMIN-ONLY — server-side check, not a hidden button.
 */
export async function GET(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const url = new URL(req.url)
  const employeeId = url.searchParams.get('employeeId')
  const customerId = url.searchParams.get('customerId')
  const status = url.searchParams.get('status')

  // ── resolve the date window (single day by default) ──
  let range = parseDayParam(url.searchParams.get('date'))
  let rangeMode: 'day' | 'range' | 'today' = 'today'
  if (!range) {
    const from = parseDayParam(url.searchParams.get('from'))
    const to = parseDayParam(url.searchParams.get('to'))
    if (from && to) {
      if (to.start < from.start) {
        return NextResponse.json({ ok: false, error: 'تاریخ «از» باید قبل از تاریخ «تا» باشد' }, { status: 400 })
      }
      range = { start: from.start, end: to.end } // `to` day is inclusive
      rangeMode = 'range'
    } else if (from || to) {
      return NextResponse.json(
        { ok: false, error: 'بازهٔ تاریخ نامعتبر است — هر دو «از» و «تا» لازم است' },
        { status: 400 },
      )
    } else {
      range = localDayRange(new Date())
    }
  } else {
    rangeMode = 'day'
  }

  // ── filters (validated server-side; unknown values are rejected) ──
  const where: Record<string, unknown> = { scheduledAt: { gte: range.start, lt: range.end } }
  if (employeeId) where.employeeId = employeeId
  if (customerId) where.customerId = customerId
  if (status) {
    if (!PLAN_STATUSES.includes(status as (typeof PLAN_STATUSES)[number])) {
      return NextResponse.json({ ok: false, error: 'وضعیت برنامه نامعتبر است' }, { status: 400 })
    }
    where.status = status
  }

  const [rows, total] = await Promise.all([
    db.plannedVisit.findMany({
      where,
      select: PLAN_SELECT,
      orderBy: [{ scheduledAt: 'asc' }, { createdAt: 'asc' }],
      take: PLAN_LIST_LIMIT + 1,
    }),
    db.plannedVisit.count({ where }),
  ])
  const truncated = rows.length > PLAN_LIST_LIMIT
  if (truncated) rows.pop()

  // ── same-day UNLINKED real visits (context for missed linkages) ──
  // Two queries for the whole window, matched in memory — no N+1.
  const [visits, linked] = await Promise.all([
    db.visit.findMany({
      where: { startAt: { gte: range.start, lt: range.end } },
      select: { id: true, employeeId: true, customerId: true, startAt: true, endAt: true, open: true },
      orderBy: { startAt: 'asc' },
    }),
    db.plannedVisit.findMany({ where: { visitId: { not: null } }, select: { visitId: true } }),
  ])
  const linkedIds = new Set(linked.map((p) => p.visitId as string))
  const unlinkedByKey = new Map<string, (typeof visits)[number]>()
  for (const v of visits) {
    if (linkedIds.has(v.id)) continue
    const key = `${v.employeeId}|${v.customerId}`
    if (!unlinkedByKey.has(key)) unlinkedByKey.set(key, v) // earliest first
  }

  const plans = rows.map((p) =>
    withScheduledAtLocal({
      ...p,
      actualVisit: p.visitId ? null : (unlinkedByKey.get(`${p.employeeId}|${p.customerId}`) ?? null),
    }),
  )

  return NextResponse.json({
    ok: true,
    plans,
    total,
    truncated,
    window: {
      mode: rangeMode,
      dayKey: localDayKey(range.start),
      // owner fix («امروز» button did nothing): the window's OWN day is NOT
      // today when a specific date was requested — the panel used it as
      // "serverToday" and the button re-selected the currently viewed day.
      // `today` is the REAL server-local today, independent of the window.
      today: localDayKey(new Date()),
      start: range.start.toISOString(),
      end: range.end.toISOString(),
    },
  })
}

export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const body = await req.json().catch(() => null)
  const { error, fields } = await validatePlanInput(body, { requireAll: true })
  if (error || !fields?.employeeId || !fields.customerId || !fields.scheduledAt) {
    return NextResponse.json({ ok: false, error: error || 'اطلاعات ناقص است' }, { status: 400 })
  }

  // duplicate-submit guard (same employee+customer+exact time, still scheduled)
  if (await isDuplicatePlan(fields.employeeId, fields.customerId, fields.scheduledAt)) {
    return NextResponse.json(
      { ok: false, error: 'برنامهٔ یکسان (کارمند، مشتری و زمان) از قبل برای این زمان ثبت شده است' },
      { status: 409 },
    )
  }

  const planRow = await db.plannedVisit.create({
    data: {
      employeeId: fields.employeeId,
      customerId: fields.customerId,
      scheduledAt: fields.scheduledAt,
      durationMin: fields.durationMin ?? 30,
      priority: fields.priority ?? 'normal',
      note: fields.note ?? null,
      status: 'scheduled', // always starts scheduled — the client cannot pick a status
      createdById: await getConfig('adminUser', 'admin'),
    },
    select: PLAN_SELECT,
  })

  const plan = withScheduledAtLocal(planRow)
  await writeAudit({
    action: 'plannedvisit.create',
    targetType: 'PlannedVisit',
    targetId: plan.id,
    detail: `ایجاد برنامهٔ بازدید: ${plan.employee.name} → ${plan.customer.name} — ${plan.scheduledAt.toISOString()}`,
  })

  // package 4: tell the REP a new visit was planned for them (stable event
  // key on the plan id — a retried POST that somehow passed the 409 guard
  // still cannot double-notify).
  await notifyEmployee({
    employeeId: fields.employeeId,
    kind: 'plan',
    title: 'برنامهٔ بازدید جدید',
    body: `بازدید «${plan.customer.name}» برای ${plan.employee.name} در ${plan.scheduledAtLocal} ثبت شد.`,
    customerId: fields.customerId,
    eventKey: `plan-create:${plan.id}`,
    entityType: 'plan',
    entityId: plan.id,
  })

  return NextResponse.json({ ok: true, plan }, { status: 201 })
}
