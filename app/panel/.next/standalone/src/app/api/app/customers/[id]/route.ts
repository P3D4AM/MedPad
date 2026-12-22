import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { appEmployee } from '@/lib/auth'
import { isValidLatLng } from '@/lib/geo'
import { resolveCustomerCity } from '@/lib/customer-city'
import { pickCustomer360App } from '@/lib/customer360'

/**
 * App edits a customer — Last-Writer-Wins (LWW):
 * client sends its `updatedAt` (ISO); if server row is NEWER (panel edited
 * after app edit started), server version wins and app is told to refresh.
 * No delete from app.
 *
 * phase 1 / task 2 (G-1): only customers ASSIGNED to the employee may be
 * edited from the app — enforced server-side, not by hiding records in UI.
 */
export async function PUT(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const emp = await appEmployee(req)
  if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const { id } = await ctx.params
  const b = await req.json().catch(() => null) as {
    name?: string; type?: string; address?: string; phone?: string
    lat?: number; lng?: number; radius?: number
    city?: string; province?: string // package 8 — offline dataset pair
    updatedAt?: string // client's known version
    // Customer 360 (phase 1) — profile fields (active is panel-only)
    lastName?: string; title?: string; specialty?: string; managerName?: string
    phone2?: string; district?: string; postalCode?: string; notes?: string
  } | null

  const current = await db.customer.findUnique({ where: { id } })
  if (!current) return NextResponse.json({ ok: false, error: 'پیدا نشد' }, { status: 404 })

  // G-1: server-side assignment check — an employee may only modify
  // customers assigned to them (admins use the panel API instead).
  const assigned = await db.assignment.findFirst({ where: { employeeId: emp.id, customerId: id } })
  if (!assigned) {
    return NextResponse.json({ ok: false, error: 'این مشتری به شما اختصاص داده نشده است' }, { status: 403 })
  }

  // LWW: if panel edited after app's known version → reject, app refreshes
  if (b?.updatedAt) {
    const clientTime = new Date(b.updatedAt).getTime()
    if (Number.isFinite(clientTime) && current.updatedAt.getTime() > clientTime + 2000) {
      return NextResponse.json(
        { ok: false, error: 'conflict', customer: current, conflict: true },
        { status: 409 },
      )
    }
  }

  const data: Record<string, unknown> = { updatedAt: new Date() }
  if (b?.name !== undefined && b.name) data.name = b.name
  if (b?.type !== undefined) data.type = b.type
  if (b?.address !== undefined) data.address = b.address || null
  if (b?.phone !== undefined) data.phone = b.phone || null
  if (b?.radius !== undefined) data.radius = Number(b.radius) || 150
  if (b?.lat !== undefined && b?.lng !== undefined && isValidLatLng(Number(b.lat), Number(b.lng))) {
    data.lat = Number(b.lat)
    data.lng = Number(b.lng)
  }
  // package 8 — city/province with the SAME offline-dataset validation as
  // the panel; undefined=untouched, ''=clear, pair=validated atomically.
  const city = resolveCustomerCity(b?.city, b?.province)
  if ('error' in city) {
    return NextResponse.json({ ok: false, error: city.error }, { status: 400 })
  }
  if ('clear' in city) { data.city = null; data.province = null }
  else if ('city' in city) { data.city = city.city; data.province = city.province }
  // Customer 360 — profile fields (app-writable subset; `active` stays a
  // panel-only lifecycle decision — see pickCustomer360App)
  Object.assign(data, pickCustomer360App(b))
  const row = await db.customer.update({ where: { id }, data })
  return NextResponse.json({ ok: true, customer: row })
}
