import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import { notifyEmployee } from '@/lib/notify'
import { assertCustomersGeoComplete } from '@/lib/geo-areas'

export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const rows = await db.assignment.findMany({
    include: {
      employee: { select: { id: true, name: true, username: true } },
      customer: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: 'desc' },
  })
  return NextResponse.json({ ok: true, assignments: rows })
}

/** POST — assign customer to employee (+ app notification, panel realtime toast) */
export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { employeeId, customerId } = await req.json().catch(() => ({})) as {
    employeeId?: string; customerId?: string
  }
  if (!employeeId || !customerId) {
    return NextResponse.json({ ok: false, error: 'اطلاعات ناقص' }, { status: 400 })
  }
  const [emp, cus] = await Promise.all([
    db.employee.findUnique({ where: { id: employeeId } }),
    db.customer.findUnique({ where: { id: customerId } }),
  ])
  if (!emp || !cus) {
    return NextResponse.json({ ok: false, error: 'کارمند یا مشتری پیدا نشد' }, { status: 404 })
  }
  const exists = await db.assignment.findFirst({ where: { employeeId, customerId } })
  if (exists) {
    return NextResponse.json({ ok: false, error: 'این انتساب از قبل وجود دارد' }, { status: 409 })
  }
  // Phase 5 (geo) — «جلوگیری از تخصیص نهایی تا تکمیل»: a customer whose
  // geoStatus='incomplete' (ثبت موقت) cannot be FINALLY assigned; legacy
  // rows (geoStatus NULL) are exempt by design.
  const geoBlock = await assertCustomersGeoComplete([customerId])
  if (geoBlock) {
    return NextResponse.json({ ok: false, error: geoBlock }, { status: 409 })
  }
  const row = await db.assignment.create({ data: { employeeId, customerId } })

  // owner fix (admin received «…به شما اختصاص داده شد» as a Windows/browser
  // notification): an assignment notifies ONLY the ASSIGNED rep. The admin
  // performed the action and sees the result in the UI — the old extra
  // notifyAdmin (browser Push to every admin) AND the realtime
  // emitEvent('notification', …) with the REP-FACING text («به شما…»)
  // are both removed; the toast text was shown to the wrong audience.
  const eventKey = `assignment:${row.id}`
  await notifyEmployee({
    employeeId,
    kind: 'assignment',
    title: 'مشتری جدید اختصاص یافت',
    body: `«${cus.name}» توسط مدیر به شما اختصاص داده شد.`,
    customerId,
    eventKey,
    entityType: 'customer',
    entityId: customerId,
  })
  return NextResponse.json({ ok: true, assignment: row })
}

/** DELETE — remove assignment (?employeeId=&customerId=) */
export async function DELETE(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const url = new URL(req.url)
  const employeeId = url.searchParams.get('employeeId')
  const customerId = url.searchParams.get('customerId')
  if (!employeeId || !customerId) {
    return NextResponse.json({ ok: false, error: 'اطلاعات ناقص' }, { status: 400 })
  }
  await db.assignment.deleteMany({ where: { employeeId, customerId } })
  return NextResponse.json({ ok: true })
}
