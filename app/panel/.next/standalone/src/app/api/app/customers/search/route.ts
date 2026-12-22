import { NextResponse, type NextRequest } from 'next/server'
import { db } from '@/lib/db'
import { appEmployee } from '@/lib/auth'
import {
  searchCustomers,
  parseSearchFields,
  CUSTOMER_SEARCH_PAGE_SIZES,
  SEARCH_POLICY_VERSION,
  SEARCH_STORE_VERSION,
} from '@/lib/customer-search'

/**
 * The SHARED customer search — the ANDROID entry (mission part 5, dev.11).
 *
 * GET /api/app/customers/search
 *   ?q= &fields=a,b,c &page=1 &pageSize=25 &sort= &order=
 *
 * IDENTICAL search engine to the panel's GET /api/customers/search: the
 * same searchCustomers() service, the same normalization policy
 * (SEARCH_FOLD — ی/ي/ك/ک/ى, digits, whitespace, phone folding), the same
 * §1.2 pagination contract and the same field registry — ONE
 * implementation, two auth layers:
 *   panel route — admin session, sees everything;
 *   THIS route  — app token (X-Medpad-Token), scoped to the employee's
 *                 CURRENTLY ASSIGNED customers (the standing G-1 policy).
 * So an identical query returns identical DATA within the same user's
 * permission scope (the mission's §5.5 integration rule).
 *
 * Response: { ok, policy, total, page, pageSize, pages, fields, tookMs,
 * customers: [ the app row shape (id, names, phones, city, type, erpCode,
 * specialty, active) ] } — one page only, never the whole table.
 */
export async function GET(req: NextRequest) {
  const emp = await appEmployee(req)
  if (!emp) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const sp = req.nextUrl.searchParams
  const q = (sp.get('q') ?? '').slice(0, 120) // bounded — LIKE over long junk is noise
  const fields = parseSearchFields(sp.get('fields'))
  const page = Math.max(1, Math.floor(Number(sp.get('page') ?? '1') || 1))
  const rawSize = Math.floor(Number(sp.get('pageSize') ?? '25') || 25)
  const pageSize = (CUSTOMER_SEARCH_PAGE_SIZES as readonly number[]).includes(rawSize) ? rawSize : 25
  const sort = sp.get('sort') ?? 'createdAt'
  const order = sp.get('order') === 'asc' ? 'asc' : 'desc'

  const t0 = Date.now()
  let out
  try {
    out = await searchCustomers({
      q, fields, page, pageSize, sort, order,
      employeeId: emp.id, // G-1: the app employee sees only their book
    })
  } catch {
    return NextResponse.json(
      { ok: false, error: 'خطای دیتابیس هنگام جستجوی مشتریان' },
      { status: 500 },
    )
  }

  // hydrate ONLY the page's ids — the app's light row shape
  const rows = out.ids.length
    ? await db.customer.findMany({
        where: { id: { in: out.ids } },
        select: {
          id: true, name: true, lastName: true, title: true, type: true,
          phone: true, phone2: true, city: true, province: true,
          specialty: true, erpCode: true, active: true,
        },
      })
    : []
  const byId = new Map(rows.map((r) => [r.id, r]))
  const customers = out.ids
    .map((id) => byId.get(id))
    .filter((c): c is NonNullable<typeof c> => !!c)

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
    tookMs: Date.now() - t0,
    customers,
  })
}
