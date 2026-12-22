import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'

/**
 * phase 3 — route history for ONE marketer (admin session).
 *
 * GET /api/panel/tracking/history?employeeId=...&from=ISO&to=ISO
 *
 * Returns, for the requested window (default: last 24h, max span 31 days):
 *  - `points`: the tracked route, OLDEST FIRST (ready for a polyline),
 *    capped at the newest 2000 pings (honest `capped: true` flag — the
 *    panel tells the admin the view was truncated instead of hiding it)
 *  - `checkins`: check-in/check-out coordinates in the SAME window —
 *    displayed as a distinct layer so «موقعیت آخر، تاریخچه مسیر و مختصات
 *    ثبت ویزیت باید از یکدیگر متمایز باشند»
 *  - `lastPing`: the newest ping overall (the "live" marker), also when it
 *    falls OUTSIDE the window — the panel must always be able to show the
 *    last known position clearly separated from the route on screen
 *
 * Unknown employee → 404 with a Persian error; bad dates → 400.
 */
const MAX_POINTS = 2000
const MAX_SPAN_MS = 31 * 24 * 3600 * 1000

export async function GET(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const url = new URL(req.url)
  const employeeId = url.searchParams.get('employeeId') || ''
  if (!employeeId) {
    return NextResponse.json({ ok: false, error: 'شناسهٔ کارمند لازم است' }, { status: 400 })
  }
  const emp = await db.employee.findUnique({
    where: { id: employeeId },
    select: { id: true, name: true, username: true, active: true },
  })
  if (!emp) {
    return NextResponse.json({ ok: false, error: 'کارمند یافت نشد' }, { status: 404 })
  }
  const now = Date.now()
  let fromMs = now - 24 * 3600 * 1000
  let toMs = now
  const from = url.searchParams.get('from')
  const to = url.searchParams.get('to')
  if (from) {
    const t = new Date(from).getTime()
    if (isNaN(t)) return NextResponse.json({ ok: false, error: 'زمان شروع نامعتبر است' }, { status: 400 })
    fromMs = t
  }
  if (to) {
    const t = new Date(to).getTime()
    if (isNaN(t)) return NextResponse.json({ ok: false, error: 'زمان پایان نامعتبر است' }, { status: 400 })
    toMs = t
  }
  if (toMs <= fromMs) {
    return NextResponse.json({ ok: false, error: 'بازهٔ زمانی نامعتبر است' }, { status: 400 })
  }
  if (toMs - fromMs > MAX_SPAN_MS) {
    return NextResponse.json({ ok: false, error: 'بازهٔ حداکثر ۳۱ روز است' }, { status: 400 })
  }
  const from_ = new Date(fromMs)
  const to_ = new Date(toMs)

  // newest MAX_POINTS in the window, then reversed -> oldest first for the polyline
  const windowPoints = await db.locationPing.findMany({
    where: { employeeId, recordedAt: { gte: from_, lte: to_ } },
    orderBy: { recordedAt: 'desc' },
    take: MAX_POINTS,
    select: { lat: true, lng: true, accuracy: true, recordedAt: true },
  })
  const points = windowPoints.reverse()
  const capped = windowPoints.length === MAX_POINTS

  const checkins = await db.checkin.findMany({
    where: { employeeId, createdAt: { gte: from_, lte: to_ }, lat: { not: null }, lng: { not: null } },
    orderBy: { createdAt: 'asc' },
    take: 500,
    select: {
      id: true, kind: true, lat: true, lng: true, createdAt: true, note: true,
      customer: { select: { name: true } },
    },
  })

  const lastPing = await db.locationPing.findFirst({
    where: { employeeId },
    orderBy: { recordedAt: 'desc' },
    select: { lat: true, lng: true, accuracy: true, recordedAt: true, receivedAt: true },
  })

  return NextResponse.json({
    ok: true,
    employee: emp,
    window: { from: from_.toISOString(), to: to_.toISOString() },
    points,
    capped,
    checkins,
    lastPing,
  })
}
