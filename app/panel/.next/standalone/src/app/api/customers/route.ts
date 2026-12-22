import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import { isValidLatLng } from '@/lib/geo'
import { resolveCustomerCity } from '@/lib/customer-city'
import { pickCustomer360, findCustomerDuplicate, customerTypeFa } from '@/lib/customer360'
import { resolveGeoRefs, geoOnCreate } from '@/lib/geo-areas'

/**
 * Customers list (admin). Customer-360 additions:
 *  * every row now carries the new profile fields + `active` (legacy rows
 *    default to active);
 *  * `lastVisitAt` + a compact purchase summary per customer so the list
 *    can show «آخرین بازدید» and «آخرین خرید» without N+1 requests (three
 *    groupBy/aggregate passes over the whole table — fine at MedPad scale).
 */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const rows = await db.customer.findMany({
    include: {
      assignments: { include: { employee: { select: { id: true, name: true, username: true } } } },
      _count: { select: { checkins: true } },
    },
    orderBy: { createdAt: 'asc' },
  })
  // last visit per customer (Visit.startAt of the newest visit, any rep)
  const visits = await db.visit.groupBy({
    by: ['customerId'],
    _max: { startAt: true },
  })
  const lastVisit = new Map(visits.map((v) => [v.customerId, v._max.startAt?.toISOString() ?? null]))
  // last purchase per customer (real Purchase rows only)
  const purchases = await db.purchase.findMany({
    select: { customerId: true, date: true, discount: true, items: { select: { total: true } } },
    orderBy: { date: 'desc' },
  })
  const lastPurchase = new Map<string, string | null>()
  const purchaseTotals = new Map<string, number>()
  for (const p of purchases) {
    if (!lastPurchase.has(p.customerId)) lastPurchase.set(p.customerId, p.date.toISOString())
    const gross = p.items.reduce((s, it) => s + (it.total || 0), 0) - (p.discount || 0)
    purchaseTotals.set(p.customerId, (purchaseTotals.get(p.customerId) ?? 0) + gross)
  }
  return NextResponse.json({
    ok: true,
    customers: rows.map((c) => ({
      ...c,
      lastVisitAt: lastVisit.get(c.id) ?? null,
      purchaseTotal: purchaseTotals.get(c.id) ?? 0,
      lastPurchaseAt: lastPurchase.get(c.id) ?? null,
    })),
  })
}

export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const b = await req.json().catch(() => null) as {
    name?: string; type?: string; address?: string; phone?: string
    lat?: number; lng?: number; radius?: number
    city?: string; province?: string // package 8 — offline dataset pair
    // Customer 360 profile fields (all optional)
    lastName?: string; title?: string; specialty?: string; managerName?: string
    phone2?: string; district?: string; postalCode?: string; notes?: string
    active?: boolean
    force?: boolean // duplicate acknowledged by the admin
    // Phase 5 (geo): structured neighborhood/street refs (panel pick)
    geoNeighborhoodId?: string | null
    geoStreetId?: string | null
  } | null
  if (!b?.name || !isValidLatLng(Number(b.lat), Number(b.lng))) {
    return NextResponse.json({ ok: false, error: 'نام و موقعیت روی نقشه لازم است' }, { status: 400 })
  }
  // package 8 — server-side city validation (single gatekeeper for panel UI)
  const city = resolveCustomerCity(b.city, b.province)
  if ('error' in city) {
    return NextResponse.json({ ok: false, error: city.error }, { status: 400 })
  }
  // Phase 5 (geo) — validate the structured refs (single gatekeeper),
  // then resolve the create-time policy: explicit pick → complete/admin;
  // none sent + city has geo data → auto-detect + «ثبت موقت نیازمند تکمیل»;
  // none sent + no geo data → untouched legacy behavior.
  const geoRefs = await resolveGeoRefs(b)
  if ('error' in geoRefs) {
    return NextResponse.json({ ok: false, error: geoRefs.error }, { status: 400 })
  }
  const geoCreate = await geoOnCreate(
    'city' in city ? city.city : null,
    Number(b.lat),
    Number(b.lng),
    'skip' in geoRefs ? null : { geoNeighborhoodId: geoRefs.geoNeighborhoodId, geoStreetId: geoRefs.geoStreetId },
  )
  // Customer 360 — duplicate prevention: same (type, name) or same
  // (type, phone) already exists → 409 with the existing row's identity,
  // unless the admin explicitly acknowledged (force=true).
  if (!b.force) {
    const dup = await findCustomerDuplicate({
      name: b.name,
      type: b.type || 'doctor',
      phone: b.phone,
    })
    if (dup) {
      return NextResponse.json(
        {
          ok: false,
          error: `${customerTypeFa(dup.type)} «${dup.name}» از قبل ثبت شده است${dup.phone ? ` (تلفن ${dup.phone})` : ''} — اگر مطمئنید دوباره ذخیره کنید`,
          duplicate: dup,
        },
        { status: 409 },
      )
    }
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
      ...pickCustomer360(b),
      ...geoCreate,
    },
  })
  return NextResponse.json({ ok: true, customer: row })
}
