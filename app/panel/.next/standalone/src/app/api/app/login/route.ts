import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { newToken, verifyPassword, hashPassword } from '@/lib/auth'
import { getAdminSettings } from '@/lib/settings'
import { clientIp, lockoutRemaining, recordFailure, recordSuccess, sweep } from '@/lib/rate-limit'
import { writeOpEvent } from '@/lib/op-event'

export const dynamic = 'force-dynamic'

/** Employee app login → issues bearer token (no guest mode).
 *  v1.9.12: bcrypt with transparent legacy-SHA-256 migration (re-hash on login).
 *  v1.9.12 (audit phase 3): rate limiting — 5 failures per IP+username per
 *  15 min locks that pair out for 15 min (brute-force protection for the
 *  4-digit-ish employee passwords used in the field).
 *  phase 1 / task 2 (G-2): new tokens carry expiresAt from the admin-
 *  configurable TTL (appTokenTtlHours; 0 = never expires). Existing
 *  sessions issued before the TTL was set (expiresAt NULL) stay valid —
 *  deployment never silently logs users out. */
export async function POST(req: Request) {
  sweep()
  const { username, password } = await req.json().catch(() => ({ username: '', password: '' }))
  if (!username || !password) {
    return NextResponse.json({ ok: false, error: 'نام کاربری و رمز لازم است' }, { status: 400 })
  }
  const uname = String(username).trim()
  const rlKey = `app|${clientIp(req)}|${uname.toLowerCase()}`
  const waitMs = lockoutRemaining(rlKey)
  if (waitMs > 0) {
    return NextResponse.json(
      { ok: false, error: 'تلاش‌های ناموفق زیاد — بعداً دوباره امتحان کنید' },
      { status: 429, headers: { 'retry-after': String(Math.ceil(waitMs / 1000)) } },
    )
  }
  const emp = await db.employee.findUnique({ where: { username: uname } })
  if (!emp || !emp.active) {
    recordFailure(rlKey)
    await writeOpEvent({
      employeeId: null, type: 'login', status: 'failed', errorCode: 'bad-credentials',
      message: `ورود ناموفق اپ (نام کاربری: ${uname.slice(0, 30)})`,
    })
    return NextResponse.json({ ok: false, error: 'نام کاربری یا رمز اشتباه است' }, { status: 401 })
  }
  const v = await verifyPassword(String(password), emp.password)
  if (!v.ok) {
    recordFailure(rlKey)
    await writeOpEvent({
      employeeId: emp.id, type: 'login', status: 'failed', errorCode: 'bad-credentials',
      message: 'ورود ناموفق اپ (رمز نادرست)',
    })
    return NextResponse.json({ ok: false, error: 'نام کاربری یا رمز اشتباه است' }, { status: 401 })
  }
  recordSuccess(rlKey)
  if (v.needsRehash) {
    await db.employee.update({ where: { id: emp.id }, data: { password: hashPassword(String(password)) } })
  }
  const token = newToken()
  // G-2: stamp the admin-configurable TTL onto the new token (0 = no expiry)
  const { appTokenTtlHours } = await getAdminSettings()
  const expiresAt =
    appTokenTtlHours > 0 ? new Date(Date.now() + appTokenTtlHours * 3600 * 1000) : null
  await db.appToken.create({ data: { token, employeeId: emp.id, expiresAt } })
  await writeOpEvent({
    employeeId: emp.id, type: 'login', status: 'success',
    message: 'ورود موفق اپ',
  })
  return NextResponse.json({
    ok: true,
    token,
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    // mission item 2: firstName rides along for the app's greeting — the
    // app shows ONLY the first name («سلام، علی»); legacy rows without the
    // split answer null and the app greets without a name (never the full
    // name as a substitute — product decision per the mission).
    employee: {
      id: emp.id,
      name: emp.name,
      firstName: emp.firstName,
      lastName: emp.lastName,
      username: emp.username,
    },
  })
}
