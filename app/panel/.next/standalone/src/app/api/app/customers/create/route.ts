import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { appEmployee } from '@/lib/auth'
import { isValidLatLng } from '@/lib/geo'
import { emitEvent } from '@/lib/emit'
import { resolveCustomerCity } from '@/lib/customer-city'
import { pickCustomer360App, findCustomerDuplicate } from '@/lib/customer360'
import { geoOnCreate } from '@/lib/geo-areas'

/** App creates a new customer (sales rep adds doctor/pharmacy) — no delete allowed */
export async function POST(req: Request) {
  const emp = await appEmployee(req)
  if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const b = await req.json().catch(() => null) as {
    name?: string; type?: string; address?: string; phone?: string
    lat?: number; lng?: number; radius?: number; clientId?: string
    city?: string; province?: string // package 8 — offline dataset pair
    // Customer 360 (phase 1): profile fields + OFFLINE-CREATE idempotency key
    lastName?: string; title?: string; specialty?: string; managerName?: string
    phone2?: string; district?: string; postalCode?: string; notes?: string
    localId?: string
  } | null
  if (!b?.name || !isValidLatLng(Number(b.lat), Number(b.lng))) {
    return NextResponse.json({ ok: false, error: 'نام و موقعیت لازم است' }, { status: 400 })
  }
  // Customer 360 — OFFLINE-CREATE idempotency: a replay of the same
  // pending-queue item (crash mid-sync, retry) returns the row it created
  // the first time instead of a duplicate. localId is stored on the row
  // (Customer.appLocalId, unique among non-NULL).
  const localId = typeof b.localId === 'string' && b.localId.trim() ? b.localId.trim() : null
  if (localId) {
    const existing = await db.customer.findUnique({ where: { appLocalId: localId } })
    if (existing) {
      return NextResponse.json({ ok: true, customer: existing, assigned: false, replay: true })
    }
  }
  // package 8 — same offline-dataset validation as the panel path
  const city = resolveCustomerCity(b.city, b.province)
  if ('error' in city) {
    return NextResponse.json({ ok: false, error: city.error }, { status: 400 })
  }
  // Phase 5 (geo) — «تشخیص خودکار از مختصات»: the app cannot send
  // structured refs (offline first — no geo API dependency); the SERVER
  // attaches the nearest neighborhood centroid of the city when the city
  // has structured data and marks the record «ثبت موقت نیازمند تکمیل» —
  // final assignment stays blocked until an admin completes it. Cities
  // without geo data keep the exact legacy behavior (no gating).
  const geoCreate = await geoOnCreate(
    'city' in city ? city.city : null,
    Number(b.lat),
    Number(b.lng),
    null,
  )
  // Customer 360 — duplicate prevention (advisory 409; the app shows the
  // existing row's identity and the rep decides whether to retry anyway —
  // there is no force flag on the app path to keep the flow simple, a
  // duplicate warning aborts the queued op with a readable reason)
  const dup = await findCustomerDuplicate({
    name: b.name,
    type: b.type || 'doctor',
    phone: b.phone,
  })
  if (dup) {
    return NextResponse.json(
      { ok: false, error: `مشتری «${dup.name}» از قبل ثبت شده است`, duplicate: dup },
      { status: 409 },
    )
  }
  const row = await db.customer.create({
    data: {
      name: b.name,
      type: b.type || 'doctor',
      address: b.address || null,
      phone: b.phone || null,
      ...('city' in city ? { city: city.city, province: city.province } : {}),
      lat: Number(b.lat),
      lng: Number(b.lng),
      radius: Number(b.radius) || 150,
      ...(localId ? { appLocalId: localId } : {}),
      ...pickCustomer360App(b),
      ...geoCreate,
    },
  })
  // mission 12 / item 1 (Nov 2026): NO automatic assignment for the creator.
  // A customer registered by a sales rep lands in the UNASSIGNED state —
  // the creator and the responsible rep are deliberately INDEPENDENT
  // concepts. The admin (panel) decides the assignment; only then does the
  // customer appear in a rep's list and become check-in-able (the existing
  // server-side G-1 enforcement on /api/app/checkin answers 403 for
  // unassigned customers, and /api/app/customers only ever returns
  // assigned customers, so nothing leaks to the app in the meantime).
  // If the rep who created it wants it for themselves, the existing
  // assignment-request flow (/api/app/assignment-requests) is the honest
  // path — the admin still decides.

  await emitEvent('customer-added', {
    id: row.id,
    name: row.name,
    by: emp.name,
    lat: row.lat,
    lng: row.lng,
  })
  return NextResponse.json({ ok: true, customer: row, assigned: false })
}
