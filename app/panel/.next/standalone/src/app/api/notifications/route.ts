import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'

/** Panel — recent app notifications (assignment / proximity events) */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const rows = await db.appNotification.findMany({
    include: { employee: { select: { name: true, username: true } } },
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
  const unread = rows.filter((r) => !r.readAt).length
  return NextResponse.json({ ok: true, notifications: rows, unread })
}

/**
 * package 4 — ADMIN broadcast to ONE employee's in-app notification list.
 * The old app-side self-create (POST /api/app/notifications) let any
 * employee fabricate notifications for themselves; creation now lives on
 * the admin-gated side where it belongs.
 */
export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const body = await req.json().catch(() => null) as {
    employeeId?: string
    title?: string
    body?: string
  } | null
  const employeeId = String(body?.employeeId ?? '')
  const title = String(body?.title ?? '').trim().slice(0, 200)
  const text = String(body?.body ?? '').trim().slice(0, 2000)
  if (!employeeId || !title) {
    return NextResponse.json({ ok: false, error: 'کارمند و عنوان لازم است' }, { status: 400 })
  }
  const emp = await db.employee.findUnique({ where: { id: employeeId } })
  if (!emp) return NextResponse.json({ ok: false, error: 'کارمند پیدا نشد' }, { status: 404 })
  await db.appNotification.create({
    data: { employeeId, title, body: text, kind: 'info' },
  })
  return NextResponse.json({ ok: true })
}
