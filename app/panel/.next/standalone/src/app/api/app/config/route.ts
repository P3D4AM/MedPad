import { NextResponse } from 'next/server'
import { appEmployee, getConfig } from '@/lib/auth'
import { getResolvedDefaultCity } from '@/lib/settings'

/**
 * App boot config — includes panelVersion so app can warn on old panel.
 * package 9: `defaultCity` (resolved from the offline dataset WITH
 * city-center coordinates) lets the app's map open on the admin-chosen
 * city when the rep has no customers yet. Coordinates are map-centering
 * defaults ONLY — never a customer's position, never the user's position.
 */
export async function GET(req: Request) {
  const emp = await appEmployee(req)
  if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const [panelVersion, defaultCity] = await Promise.all([
    getConfig('panelVersion', '1.9.3'),
    getResolvedDefaultCity(),
  ])
  return NextResponse.json({
    ok: true,
    panelVersion,
    defaultCity,
    employee: { id: emp.id, name: emp.name, username: emp.username },
    serverTime: new Date().toISOString(),
  })
}
