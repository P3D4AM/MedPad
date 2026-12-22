import { NextResponse } from 'next/server'
import { appEmployee } from '@/lib/auth'
import { getTrackingConfig } from '@/lib/tracking'

/**
 * phase 3 — tracking policy for the app.
 *
 * GET /api/app/tracking-config (employee token)
 *
 * The app calls this at service start and periodically (and every upload
 * response carries the same object), so a panel change reaches running
 * devices without an app restart or reinstall. Values are TARGETS, never a
 * guarantee of the real GPS rate (Android doze / battery savers may stretch
 * intervals — the panel renders actual receipt times, not promises).
 * The app caches the last VALID response locally and keeps using it while
 * offline («آخرین تنظیمات معتبر را برای حالت آفلاین حفظ کند»).
 */
export async function GET(req: Request) {
  const emp = await appEmployee(req)
  if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const config = await getTrackingConfig()
  return NextResponse.json({ ok: true, config, serverTime: new Date().toISOString() })
}
