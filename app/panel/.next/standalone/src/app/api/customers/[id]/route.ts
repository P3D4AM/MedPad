import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import { isValidLatLng } from '@/lib/geo'
import { resolveCustomerCity } from '@/lib/customer-city'
import { pickCustomer360, findCustomerDuplicate, customerTypeFa } from '@/lib/customer360'
import { resolveGeoRefs } from '@/lib/geo-areas'
import { writeAudit } from '@/lib/audit'

/** PUT — edit customer (panel side; bumps updatedAt for LWW sync to app) */
export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await ctx.params
  const b = await req.json().catch(() => null) as {
    name?: string; type?: string; address?: string; phone?: string
    lat?: number; lng?: number; radius?: number
    city?: string; province?: string // package 8 — offline dataset pair
    // Customer 360 profile fields (all optional)
    lastName?: string; title?: string; specialty?: string; managerName?: string
    phone2?: string; district?: string; postalCode?: string; notes?: string
    active?: boolean
    force?: boolean // duplicate acknowledged by the admin
    // Phase 5 (geo): structured neighborhood/street refs. Sending EITHER
    // field is the «تکمیل اطلاعات جغرافیایی» action — it sets
    // geoStatus='complete' / geoSource='admin' and unblocks assignment.
    geoNeighborhoodId?: string | null
    geoStreetId?: string | null
  } | null
  const data: Record<string, unknown> = { updatedAt: new Date() } // LWW bump
  if (b?.name !== undefined) data.name = b.name
  if (b?.type !== undefined) data.type = b.type
  if (b?.address !== undefined) data.address = b.address || null
  if (b?.phone !== undefined) data.phone = b.phone || null
  if (b?.radius !== undefined) data.radius = Number(b.radius) || 150
  if (b?.lat !== undefined && b?.lng !== undefined && isValidLatLng(Number(b.lat), Number(b.lng))) {
    data.lat = Number(b.lat)
    data.lng = Number(b.lng)
  }
  // package 8 — city/province: undefined=untouched, ''=clear, pair=validate.
  // Always applied atomically together (never a city without its province).
  const city = resolveCustomerCity(b?.city, b?.province)
  if ('error' in city) {
    return NextResponse.json({ ok: false, error: city.error }, { status: 400 })
  }
  if ('clear' in city) { data.city = null; data.province = null }
  else if ('city' in city) { data.city = city.city; data.province = city.province }
  // Phase 5 (geo) — structured refs: undefined=untouched; any field sent
  // → both resolved (null=explicit clear) and the record is marked
  // COMPLETE (admin-confirmed — the «در انتظار تکمیل» gate lifts).
  const geoRefs = await resolveGeoRefs(b)
  if ('error' in geoRefs) {
    return NextResponse.json({ ok: false, error: geoRefs.error }, { status: 400 })
  }
  let geoCompleted = false
  if (!('skip' in geoRefs)) {
    data.geoNeighborhoodId = geoRefs.geoNeighborhoodId
    data.geoStreetId = geoRefs.geoStreetId
    data.geoStatus = 'complete'
    data.geoSource = 'admin'
    geoCompleted = true
  }
  // Customer 360 — profile fields + duplicate prevention on rename
  Object.assign(data, pickCustomer360(b))
  if (!b?.force && (b?.name !== undefined || b?.phone !== undefined)) {
    const dup = await findCustomerDuplicate({
      name: String(b?.name ?? ''),
      type: String(b?.type ?? 'doctor'),
      phone: b?.phone ?? null,
      excludeId: id,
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
  const row = await db.customer.update({ where: { id }, data })
  if (geoCompleted) {
    // the completion action lifts the assignment gate — always audited
    await writeAudit({
      action: 'customer.geo.complete',
      targetType: 'Customer',
      targetId: id,
      detail: `تکمیل اطلاعات جغرافیایی «${row.name}» (تأیید مدیر)`,
    })
  }
  return NextResponse.json({ ok: true, customer: row })
}

/**
 * DELETE — hard delete, existing semantics (409 when real history exists).
 * Customer 360 note: DEACTIVATION (active=false via PUT) is the preferred,
 * history-preserving path; hard delete remains for the no-history case so
 * an accidental registration can still be cleaned up.
 */
export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await ctx.params
  // phase 2 / task 1: Visit and PlannedVisit both reference Customer with
  // ON DELETE RESTRICT — deleting such a customer used to surface as an
  // unhandled FK error (500). Refuse with a clear, actionable 409 instead.
  // (Checkin.customerId is optional → SetNull, so plain check-in history does
  // NOT block deletion; assignments cascade as before.)
  // Customer 360: Purchase/PurchaseItem/CustomerLink also keep history —
  // Purchase RESTRICTs like Visit, links cascade (they are pure relations).
  const [visits, planned, purchases] = await Promise.all([
    db.visit.count({ where: { customerId: id } }),
    db.plannedVisit.count({ where: { customerId: id } }),
    db.purchase.count({ where: { customerId: id } }),
  ])
  if (visits > 0 || planned > 0 || purchases > 0) {
    return NextResponse.json(
      {
        ok: false,
        error: `این مشتری سابقهٔ واقعی دارد (${visits} ویزیت، ${planned} برنامهٔ بازدید، ${purchases} خرید) و حذفش ممکن نیست — برای غیرفعال‌سازی از ویرایش مشتری استفاده کنید`,
        visits,
        planned,
        purchases,
      },
      { status: 409 },
    )
  }
  await db.customer.delete({ where: { id } })
  return NextResponse.json({ ok: true })
}
