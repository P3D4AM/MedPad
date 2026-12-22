import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { getVapidKeys } from '@/lib/push'

/**
 * phase 4 — the browser needs the install's PUBLIC VAPID key to subscribe
 * to Web Push (it is safe to expose — it only identifies the sender).
 *
 * GET /api/push/key (admin session) -> { ok, publicKey }
 *
 * The pair is generated at first boot by instrumentation.register() and
 * stored in the Config table. If it is somehow missing (push bootstrap
 * failed), the route says so honestly: { ok: true, publicKey: null } and
 * the settings section shows push as unavailable instead of failing an
 * opaque subscription attempt later.
 */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const keys = await getVapidKeys()
  return NextResponse.json({ ok: true, publicKey: keys ? keys.publicKey : null })
}
