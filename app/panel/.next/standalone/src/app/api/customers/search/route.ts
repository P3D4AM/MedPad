import { NextResponse, type NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import {
  searchCustomers,
  parseSearchFields,
  CUSTOMER_SEARCH_PAGE_SIZES,
  SEARCH_POLICY_VERSION,
  SEARCH_STORE_VERSION,
} from '@/lib/customer-search'

/**
 * The SHARED customer search API (Phase 15.7, parts 4/5/6).
 *
 * GET /api/customers/search
 *   ?q=            the search phrase (server-side normalized + contains)
 *   &fields=a,b,c   restrict the search to these fields (default: ALL)
 *   &page=1         1-based page (default 1)
 *   &pageSize=50    25 | 50 | 100 | 200 (default 50)
 *   &sort=name      name | lastName | createdAt | updatedAt (default createdAt)
 *   &order=desc     asc | desc (default desc)
 *   &type=…         the tab's existing type filter
 *   &active=…       all | active | inactive
 *   &city=…         exact (normalized) city
 *   &employeeId=…   only customers assigned to this employee
 *   &unassigned=1   only customers with no assignment
 *
 * Response: { ok, total, page, pageSize, pages, fields, tookMs, customers }
 * — the SAME row shape as GET /api/customers (assignments, _count,
 * lastVisitAt, purchase summary) so both consumers (customers tab +
 * new-visit picker) render identically.
 *
 * PAGINATION CONTRACT (Phase 15.7 audit §1.2): page is clamped INTO the
 * valid range BEFORE the offset is computed — an over-large page request
 * (page=5 of 2) returns the LAST valid page's rows with page=2; the
 * response's page/pages/total/rows are always mutually consistent.
 * NORMALIZATION (§1.3): ONE shared fold policy (see src/lib/customer-search.ts)
 * applied symmetrically to the query and the searched columns.
 *
 * AUTH: admin session required (the panel's standing access model);
 * every value is parameter-bound (SQL-injection-safe) and the field/sort
 * keys are whitelisted in the lib. The heavy 360 enrichment (visits,
 * purchases) is computed ONLY for the returned page's ids — never for
 * the whole table.
 */
export async function GET(req: NextRequest) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const sp = req.nextUrl.searchParams
  const q = (sp.get('q') ?? '').slice(0, 120) // bounded — LIKE over long junk is noise
  const fields = parseSearchFields(sp.get('fields'))
  const page = Math.max(1, Math.floor(Number(sp.get('page') ?? '1') || 1))
  const rawSize = Math.floor(Number(sp.get('pageSize') ?? '50') || 50)
  const pageSize = (CUSTOMER_SEARCH_PAGE_SIZES as readonly number[]).includes(rawSize) ? rawSize : 50
  const sort = sp.get('sort') ?? 'createdAt'
  const order = sp.get('order') === 'asc' ? 'asc' : 'desc'
  const active = sp.get('active') === 'active' || sp.get('active') === 'inactive' ? sp.get('active') as 'active' | 'inactive' : 'all'
  const type = sp.get('type') ?? undefined
  const city = sp.get('city') ?? undefined
  const employeeId = sp.get('employeeId') ?? undefined
  const unassigned = sp.get('unassigned') === '1'

  const t0 = Date.now()
  let out
  try {
    out = await searchCustomers({
      q, fields, page, pageSize, sort, order,
      type: type && type !== 'all' ? type : undefined,
      active,
      city: city && city !== 'all' ? city : undefined,
      employeeId: employeeId || undefined,
      unassigned,
    })
  } catch {
    return NextResponse.json(
      { ok: false, error: 'خطای دیتابیس هنگام جستجوی مشتریان' },
      { status: 500 },
    )
  }

  // hydrate ONLY the page's ids with the exact list-route row shape
  let rows: Awaited<ReturnType<typeof pageHydrate>> = []
  if (out.ids.length) {
    rows = await pageHydrate(out.ids)
  }

  return NextResponse.json({
    ok: true,
    policy: SEARCH_POLICY_VERSION,
    // Phase 18 evidence: which engine ran + the DB-side query time
    engine: out.engine,
    engineVersion: SEARCH_STORE_VERSION,
    dbMs: out.dbMs,
    total: out.total,
    page: out.page,
    pageSize: out.pageSize,
    pages: out.pages,
    fields: out.fields,
    normalizedQ: out.normalizedQ,
    tookMs: Date.now() - t0,
    customers: rows,
  })
}

/** The shared hydration: the same include/aggregations as the classic
 *  list route, restricted to the page's ids (no whole-table passes). */
async function pageHydrate(ids: string[]) {
  const found = await db.customer.findMany({
    where: { id: { in: ids } },
    include: {
      assignments: { include: { employee: { select: { id: true, name: true, username: true } } } },
      _count: { select: { checkins: true } },
    },
  })
  const byId = new Map(found.map((c) => [c.id, c]))
  // preserve the SQL ordering (the pager's order is the search order)
  const ordered = ids.map((id) => byId.get(id)).filter((c): c is NonNullable<typeof c> => !!c)
  if (!ordered.length) return []

  // last visit per customer (only the page's rows)
  const visits = await db.visit.groupBy({
    by: ['customerId'],
    where: { customerId: { in: ids } },
    _max: { startAt: true },
  })
  const lastVisit = new Map(visits.map((v) => [v.customerId, v._max.startAt?.toISOString() ?? null]))

  // purchase summary per customer (only the page's rows)
  const purchases = await db.purchase.findMany({
    where: { customerId: { in: ids } },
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

  return ordered.map((c) => ({
    ...c,
    lastVisitAt: lastVisit.get(c.id) ?? null,
    purchaseTotal: purchaseTotals.get(c.id) ?? 0,
    lastPurchaseAt: lastPurchase.get(c.id) ?? null,
  }))
}
