import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { appEmployee } from '@/lib/auth'

/** App notification poll — returns unread + recent (last 50) */
export async function GET(req: Request) {
  const emp = await appEmployee(req)
  if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const rows = await db.appNotification.findMany({
    where: { employeeId: emp.id },
    orderBy: { createdAt: 'desc' },
    take: 50,
  })
  const unread = rows.filter((r) => !r.readAt).length
  return NextResponse.json({ ok: true, notifications: rows, unread })
}

/**
 * POST — REMOVED (package 4): employees could fabricate their own
 * notifications through this route, and nothing in the app ever called it.
 * Creating an in-app notification for an employee is an admin action — use
 * POST /api/notifications (admin session required).
 */
export async function POST() {
  return NextResponse.json(
    { ok: false, error: 'ایجاد اعلان فقط از سمت مدیر مجاز است' },
    { status: 405 },
  )
}
