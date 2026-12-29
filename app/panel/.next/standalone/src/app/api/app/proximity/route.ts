import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { appEmployee } from '@/lib/auth'
import { distanceMeters } from '@/lib/geo'
import { emitEvent } from '@/lib/emit'

/**
 * App proximity ping — fired by TrackingService when the rep enters a
 * customer's geofence (radius). Creates a notification (throttled: once per
 * customer / 10 min) and emits a realtime panel event.
 */
const THROTTLE_MS = 10 * 60 * 1000

export async function POST(req: Request) {
  const emp = await appEmployee(req)
  if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const { customerId, lat, lng } = await req.json().catch(() => ({})) as {
    customerId?: string; lat?: number; lng?: number
  }
  if (!customerId) return NextResponse.json({ ok: false, error: 'bad request' }, { status: 400 })
  const cus = await db.customer.findUnique({ where: { id: customerId } })
  if (!cus) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })

  const assigned = await db.assignment.findFirst({ where: { employeeId: emp.id, customerId } })
  if (!assigned) return NextResponse.json({ ok: false, error: 'not assigned' }, { status: 403 })

  // throttle: skip if a proximity notif for same customer exists within window
  const recent = await db.appNotification.findFirst({
    where: {
      employeeId: emp.id,
      customerId,
      kind: 'proximity',
      createdAt: { gte: new Date(Date.now() - THROTTLE_MS) },
    },
  })
  if (recent) return NextResponse.json({ ok: true, throttled: true })

  // Phase 13 (typing debt): `Number.isFinite` does not narrow
  // `number | undefined` — the typeof guards do, and the condition stays
  // logically identical for every input (Number.isFinite is false for
  // non-numbers, so the added checks never change the outcome).
  const dist =
    typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng)
      ? Math.round(distanceMeters(lat, lng, cus.lat, cus.lng))
      : null

  // Phase 19 (mission item 5) — the FULL customer name (name + lastName)
  const cusFullName = [cus.name, cus.lastName].filter(Boolean).join(' ').trim()

  const notif = await db.appNotification.create({
    data: {
      employeeId: emp.id,
      title: 'حضور در محدوده مشتری',
      body: `${emp.name} در شعاع ${cus.radius} متری «${cusFullName}» است${dist !== null ? ` (فاصله ${dist} متر)` : ''}.`,
      kind: 'proximity',
      customerId,
      entityType: 'customer',
      entityId: customerId,
    },
  })
  await emitEvent('proximity', {
    id: notif.id,
    employeeName: emp.name,
    customerName: cusFullName,
    distance: dist,
    at: notif.createdAt,
  })
  return NextResponse.json({ ok: true, notification: notif.id })
}
