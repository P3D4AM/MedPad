import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin, hashPassword } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { resolveNameSplit } from '@/lib/employee-name'

/**
 * v1.9.12 (phase 1 / task 1): password hashes are no longer serialized.
 * GET previously used `include`, which returns EVERY scalar column of
 * Employee — including the bcrypt hash — to the admin browser. The panel UI
 * never reads `password`; the field is now selected out at the query level.
 * mission item 2 (Oct 31): firstName/lastName join the select — the panel
 * form edits the two fields independently while `name` stays the canonical
 * full name for every legacy consumer.
 */
const EMPLOYEE_SELECT = {
  id: true,
  username: true,
  name: true,
  firstName: true,
  lastName: true,
  phone: true,
  active: true,
  createdAt: true,
  updatedAt: true,
  assignments: {
    select: {
      id: true,
      customerId: true,
      createdAt: true,
      customer: { select: { id: true, name: true } },
    },
  },
  _count: { select: { checkins: true, tokens: true } },
} as const

export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const rows = await db.employee.findMany({
    select: EMPLOYEE_SELECT,
    orderBy: { createdAt: 'asc' },
  })
  return NextResponse.json({ ok: true, employees: rows })
}

export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const body = await req.json().catch(() => null) as {
    username?: string; password?: string; name?: string; phone?: string
    firstName?: string; lastName?: string
  } | null
  // mission item 2: the canonical create path sends firstName + lastName
  // (name is derived); the legacy `name` path stays accepted verbatim.
  const split = resolveNameSplit(body)
  if (split.error) {
    return NextResponse.json({ ok: false, error: split.error }, { status: 400 })
  }
  const fullName = split.name ?? body?.name
  if (!body?.username || !body?.password || !fullName) {
    return NextResponse.json({ ok: false, error: 'اطلاعات ناقص است' }, { status: 400 })
  }
  const exists = await db.employee.findUnique({ where: { username: body.username } })
  if (exists) {
    return NextResponse.json({ ok: false, error: 'این نام کاربری قبلاً ثبت شده' }, { status: 409 })
  }
  const row = await db.employee.create({
    data: {
      username: body.username,
      password: hashPassword(body.password),
      name: fullName,
      firstName: split.firstName ?? null,
      lastName: split.lastName ?? null,
      phone: body.phone || null,
    },
    // never serialize the hash back to the client
    select: { id: true, username: true, name: true, firstName: true, lastName: true, phone: true, active: true, createdAt: true },
  })
  // G-3: administrative audit trail
  await writeAudit({
    action: 'employee.create',
    targetType: 'Employee',
    targetId: row.id,
    detail: `ایجاد کارمند ${row.username}`,
  })
  return NextResponse.json({ ok: true, employee: row })
}
