import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { appEmployee } from '@/lib/auth'

/**
 * App customers sync — phase 1 / task 2 (G-1):
 * returns ONLY the customers assigned to the authenticated employee.
 * (Previously it returned every customer in the database and relied on the
 * app to filter locally — a UI-only restriction that any direct API call
 * could bypass.) The admin panel uses /api/customers, which is unaffected.
 * LWW client compares updatedAt; `since` = incremental sync.
 *
 * owner fix (customers never reached a device unless re-edited): the
 * incremental filter used ONLY Customer.updatedAt — but a NEW ASSIGNMENT
 * of an OLD customer does not bump Customer.updatedAt, so the customer
 * never crossed the `since` threshold and never synced. A change is now
 * EITHER a customer edit (updatedAt > since) OR a fresh assignment to
 * THIS employee (assignments.some.createdAt > since), so an assigned-old
 * customer arrives on the next incremental sync.
 *
 * `serverTime` is captured BEFORE the query: any row written after this
 * instant has a timestamp > it and is picked up by the NEXT incremental
 * sync — the app stores it as its watermark (replacing the old
 * max-local-updatedAt watermark, which also broke on user switches).
 */
export async function GET(req: Request) {
  const emp = await appEmployee(req)
  if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const url = new URL(req.url)
  const since = url.searchParams.get('since') // incremental sync
  // capture the watermark BEFORE reading — see the header comment
  const serverNow = new Date()

  const assigned = await db.assignment.findMany({
    where: { employeeId: emp.id },
    select: { customerId: true },
  })
  const assignedIds = assigned.map((a) => a.customerId)

  const where: Record<string, unknown> = { id: { in: assignedIds } }
  if (since) {
    const sinceDate = new Date(since)
    if (!Number.isNaN(sinceDate.getTime())) {
      const orClauses: Record<string, unknown>[] = [
        { updatedAt: { gt: sinceDate } },
        // owner fix — a fresh ASSIGNMENT of an (old) customer is a change
        // for THIS employee even when the customer row itself is untouched
        { assignments: { some: { employeeId: emp.id, createdAt: { gt: sinceDate } } } },
      ]
      // ── Holoo integration (phase 1): changed ERP accounting data is a
      // change TOO — a customer whose Holoo-side mirror (ErpCustomer)
      // was refreshed after `since` re-syncs to the device so the rep
      // sees the new balance/credit offline. Customer.updatedAt is NOT
      // touched by the Holoo sync (operational ownership stays MedPad's).
      const erpRefreshed = await db.erpCustomer.findMany({
        where: { lastSyncedAt: { gt: sinceDate } },
        select: { erpCode: true },
      })
      if (erpRefreshed.length > 0) {
        orClauses.push({ erpCode: { in: erpRefreshed.map((e) => e.erpCode) } })
      }
      where.OR = orClauses
    }
  }

  const customers = await db.customer.findMany({ where })

  // ── Holoo integration (phase 1): attach the (read-only) accounting
  // mirror for linked customers — mandeh/credit for the list + profile
  // summary views. Unlinked customers get erp:null (old app versions
  // ignore the whole block — the field is additive).
  const erpCodes = customers.map((c) => c.erpCode).filter((v): v is string => !!v)
  const erpByCode = new Map<string, { erpCode: string; name: string; code: string | null; mandeh: number; credit: number; active: boolean; syncedAt: string }>()
  if (erpCodes.length > 0) {
    const erpRows = await db.erpCustomer.findMany({ where: { erpCode: { in: erpCodes } } })
    for (const e of erpRows) {
      erpByCode.set(e.erpCode, {
        erpCode: e.erpCode,
        name: e.name,
        code: e.code,
        mandeh: e.mandeh,
        credit: e.credit,
        active: e.active,
        syncedAt: e.lastSyncedAt.toISOString(),
      })
    }
  }
  // ── Phase 5 (geo): attach the structured geography of each customer —
  // neighborhood/zone/street DISPLAY NAMES + the incomplete flag, so the
  // app can badge «نیازمند تکمیل اطلاعات جغرافیایی» offline. Purely
  // additive (old app versions ignore the block).
  const geoIds = new Set<string>()
  for (const c of customers) {
    if (c.geoNeighborhoodId) geoIds.add(c.geoNeighborhoodId)
    if (c.geoStreetId) geoIds.add(c.geoStreetId)
  }
  const geoById = new Map<string, { id: string; name: string; type: string; parentId: string | null }>()
  if (geoIds.size > 0) {
    const rows = await db.geoArea.findMany({
      where: { id: { in: [...geoIds] } },
      select: { id: true, name: true, type: true, parentId: true },
    })
    for (const r of rows) geoById.set(r.id, r)
    const parentIds = [...new Set(rows.map((r) => r.parentId).filter((v): v is string => !!v))]
    if (parentIds.length > 0) {
      const parents = await db.geoArea.findMany({
        where: { id: { in: parentIds } },
        select: { id: true, name: true, type: true, parentId: true },
      })
      for (const p2 of parents) if (!geoById.has(p2.id)) geoById.set(p2.id, p2)
    }
  }
  const customersWithGeo = customers.map((c) => {
    const hood = c.geoNeighborhoodId ? (geoById.get(c.geoNeighborhoodId) ?? null) : null
    const street = c.geoStreetId ? (geoById.get(c.geoStreetId) ?? null) : null
    const zone = hood?.parentId ? (geoById.get(hood.parentId) ?? null) : null
    return {
      ...c,
      erp: c.erpCode ? (erpByCode.get(c.erpCode) ?? null) : null,
      geo: {
        neighborhoodId: c.geoNeighborhoodId,
        neighborhood: hood?.name ?? null,
        zone: zone?.name ?? null,
        street: street?.name ?? null,
        // 'incomplete' = ثبت موقت — the record awaits admin completion
        status: c.geoStatus,
      },
    }
  })
  return NextResponse.json({
    ok: true,
    customers: customersWithGeo,
    assignedIds,
    serverTime: serverNow.toISOString(),
  })
}
