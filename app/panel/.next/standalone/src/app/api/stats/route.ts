import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'

/**
 * Dashboard stats (admin). Customer-360 additions — every number comes from
 * REAL rows only; an absent dataset yields explicit zeros (the UI renders
 * honest empty states, never fabricated trends):
 *  * activeCustomers / unassignedCustomers (assignment decisions pending)
 *  * todayVisits — real Visit rows started today
 *  * checkinTrend — last 14 days of check-in counts (activity chart)
 *  * purchaseTotal / purchaseCount — real Purchase rows (empty until the
 *    future Holoo adapter writes them)
 *  * recentVisits — latest real visits with rep + customer names
 *  * overduePlans — scheduled plans whose window already passed
 */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const [employees, customers, openVisits, activeCustomers] = await Promise.all([
    db.employee.count({ where: { active: true } }),
    db.customer.count(),
    db.visit.count({ where: { open: true } }),
    db.customer.count({ where: { active: true } }),
  ])
  const startOfDay = new Date()
  startOfDay.setHours(0, 0, 0, 0)
  const [todayCheckins, todayVisits, unassigned] = await Promise.all([
    db.checkin.count({ where: { kind: 'checkin', createdAt: { gte: startOfDay } } }),
    db.visit.count({ where: { startAt: { gte: startOfDay } } }),
    db.customer.count({ where: { assignments: { none: {} } } }),
  ])
  const last7 = new Date(Date.now() - 7 * 24 * 3600 * 1000)
  const weekCheckins = await db.checkin.count({
    where: { kind: 'checkin', createdAt: { gte: last7 } },
  })

  // 14-day check-in trend (activity chart) — bucketed in JS from one query;
  // a day with zero check-ins shows as a real 0, not a gap.
  const trendStart = new Date(Date.now() - 13 * 24 * 3600 * 1000)
  trendStart.setHours(0, 0, 0, 0)
  const trendRows = await db.checkin.findMany({
    where: { kind: 'checkin', createdAt: { gte: trendStart } },
    select: { createdAt: true },
  })
  const dayKey = (d: Date) => {
    const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }
  const buckets = new Map<string, number>()
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.now() - i * 24 * 3600 * 1000)
    buckets.set(dayKey(d), 0)
  }
  for (const r of trendRows) {
    const k = dayKey(r.createdAt)
    if (buckets.has(k)) buckets.set(k, (buckets.get(k) ?? 0) + 1)
  }
  const checkinTrend = [...buckets.entries()].map(([day, count]) => ({ day, count }))

  // real purchase totals (zero until the Holoo adapter exists)
  const [purchaseRows, purchaseCount] = await Promise.all([
    db.purchase.findMany({ select: { date: true, discount: true, items: { select: { total: true } } } }),
    db.purchase.count(),
  ])
  const purchaseTotal = purchaseRows.reduce(
    (s, p) => s + p.items.reduce((x, it) => x + (it.total || 0), 0) - (p.discount || 0),
    0,
  )

  const [recentVisits, overduePlans] = await Promise.all([
    db.visit.findMany({
      orderBy: { startAt: 'desc' },
      take: 6,
      include: {
        employee: { select: { name: true } },
        customer: { select: { name: true, type: true } },
      },
    }),
    db.plannedVisit.findMany({
      where: { status: 'scheduled', scheduledAt: { lt: new Date() } },
      orderBy: { scheduledAt: 'desc' },
      take: 6,
      include: {
        employee: { select: { name: true } },
        customer: { select: { name: true } },
      },
    }),
  ])

  return NextResponse.json({
    ok: true,
    employees,
    customers,
    activeCustomers,
    unassignedCustomers: unassigned,
    openVisits,
    todayCheckins,
    todayVisits,
    weekCheckins,
    checkinTrend,
    purchaseTotal,
    purchaseCount,
    recentVisits: recentVisits.map((v) => ({
      id: v.id,
      startAt: v.startAt.toISOString(),
      endAt: v.endAt?.toISOString() ?? null,
      open: v.open,
      employeeName: v.employee.name,
      customerName: v.customer.name,
      customerType: v.customer.type,
    })),
    overduePlans: overduePlans.map((p) => ({
      id: p.id,
      scheduledAt: p.scheduledAt.toISOString(),
      employeeName: p.employee.name,
      customerName: p.customer.name,
    })),
  })
}
