import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import { purchaseSummary } from '@/lib/customer360'
import { erpBlocksFor } from '@/lib/holoo-sync'

/**
 * Customer 360 (phase 1) — the admin's complete customer profile.
 *
 * One endpoint, everything the profile page needs (no N+1 from the client):
 *  * the customer row with assignments (reps) and counts;
 *  * physician↔clinic links BOTH ways, each with the counterpart's basic
 *    identity (id/name/type/city/phone);
 *  * the REAL financial summary (Purchase/PurchaseItem aggregates — an
 *    empty history yields zeros/nulls, never fabricated numbers);
 *  * the purchase list with items (newest first, capped to keep the
 *    payload honest — the UI paginates client-side);
 *  * the visit history (real Visit rows: start/end/employee/deviation +
 *    the linked check-in's note + voice files, newest first, capped).
 *
 * Every record carries its ORIGIN (purchase.source, checkin editor history
 * counts) — nothing is displayed as a real sale without its source.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await ctx.params
  const customer = await db.customer.findUnique({
    where: { id },
    include: {
      assignments: { include: { employee: { select: { id: true, name: true, username: true, active: true } } } },
      _count: { select: { checkins: true, visits: true, plannedVisits: true, purchases: true } },
    },
  })
  if (!customer) return NextResponse.json({ ok: false, error: 'پیدا نشد' }, { status: 404 })

  const counterpart = {
    select: {
      id: true, name: true, type: true, city: true, province: true,
      phone: true, active: true,
    },
  }

  const [linksAsClinic, linksAsPhysician, summary, purchases, visits, erpBlocks] = await Promise.all([
    db.customerLink.findMany({
      where: { clinicId: id },
      include: { physician: counterpart },
      orderBy: { createdAt: 'desc' },
    }),
    db.customerLink.findMany({
      where: { physicianId: id },
      include: { clinic: counterpart },
      orderBy: { createdAt: 'desc' },
    }),
    purchaseSummary(id),
    db.purchase.findMany({
      where: { customerId: id },
      include: { items: true },
      orderBy: { date: 'desc' },
      take: 200,
    }),
    db.visit.findMany({
      where: { customerId: id },
      include: {
        employee: { select: { id: true, name: true, username: true } },
        checkin: {
          select: {
            id: true, kind: true, note: true, createdAt: true,
            lat: true, lng: true, distanceM: true, outOfRadius: true, locationMissing: true,
            _count: { select: { noteVersions: true } },
            voiceFiles: { select: { id: true, path: true }, orderBy: { seq: 'asc' } },
            // Phase 19 (mission item 3) — the check-in's photos
            photos: { select: { id: true, path: true, mime: true }, orderBy: { seq: 'asc' } },
          },
        },
        checkout: {
          select: {
            id: true, note: true, createdAt: true,
            _count: { select: { noteVersions: true } },
            voiceFiles: { select: { id: true, path: true }, orderBy: { seq: 'asc' } },
            // Phase 19 (mission item 3) — the check-out's photos
            photos: { select: { id: true, path: true, mime: true }, orderBy: { seq: 'asc' } },
          },
        },
        plannedVisit: { select: { id: true, scheduledAt: true, priority: true, status: true } },
      },
      orderBy: { startAt: 'desc' },
      take: 100,
    }),
    // ── Holoo integration (phase 1): accounting mirror (balance/credit/
    // payments) — null when the customer is not linked to Holoo.
    erpBlocksFor(customer.erpCode),
  ])

  return NextResponse.json({
    ok: true,
    customer,
    links: {
      // this customer IS the clinic — physicians practising here
      physicians: linksAsClinic.map((l) => ({
        id: l.id, note: l.note, active: l.active, createdAt: l.createdAt,
        counterpart: l.physician,
      })),
      // this customer IS the physician — clinics they practise at
      clinics: linksAsPhysician.map((l) => ({
        id: l.id, note: l.note, active: l.active, createdAt: l.createdAt,
        counterpart: l.clinic,
      })),
    },
    purchaseSummary: summary,
    purchases,
    visits,
    // ── Holoo integration (phase 1): accounting blocks for the profile UI
    erpAccount: erpBlocks.erpAccount,
    erpPayments: erpBlocks.erpPayments,
    // explicit provenance banner for the purchase tab (mission §4.3: the
    // source of every record is visible; Holoo rows arrive via the sync)
    purchaseSourceNote: 'خریدهای «هلو» به‌صورت خودکار از سامانهٔ هلو همگام می‌شوند',
  })
}
