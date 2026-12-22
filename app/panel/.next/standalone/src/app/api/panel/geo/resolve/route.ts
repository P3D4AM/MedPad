import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import { normalizeFa } from '@/lib/iran-cities'
import { distanceMeters, isValidLatLng } from '@/lib/geo'

/**
 * Phase 5 (geo) — GET /api/panel/geo/resolve?city=مشهد&lat=&lng=
 *
 * «تشخیص خودکار از مختصات» (admin session): the K nearest neighborhood
 * CENTROIDS of the city, with distances in meters. An APPROXIMATION —
 * place centroids, not boundaries — and the response says so
 * (approx: true) so no client can present it as a boundary decision.
 *
 * Used by the customer form («تشخیص از موقعیت نقشه») and by the
 * completion worklist to preselect the likely neighborhood.
 */
export async function GET(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const url = new URL(req.url)
  const cityName = (url.searchParams.get('city') ?? '').trim()
  const lat = Number(url.searchParams.get('lat'))
  const lng = Number(url.searchParams.get('lng'))
  if (!cityName) return NextResponse.json({ ok: false, error: 'شهر مشخص نیست' }, { status: 400 })
  if (!isValidLatLng(lat, lng)) {
    return NextResponse.json({ ok: false, error: 'مختصات نامعتبر است' }, { status: 400 })
  }

  const cityKey = normalizeFa(cityName)
  const cities = await db.geoArea.findMany({ where: { type: 'city', active: true } })
  const city = cities.find((c) => normalizeFa(c.name) === cityKey)
  if (!city) return NextResponse.json({ ok: true, approx: true, city: null, hits: [] })

  const zones = await db.geoArea.findMany({
    where: { type: 'zone', parentId: city.id, active: true },
    select: { id: true, name: true },
  })
  const zoneById = new Map(zones.map((z) => [z.id, z.name]))
  const hoods = await db.geoArea.findMany({
    where: { type: 'neighborhood', active: true, lat: { not: null }, lng: { not: null } },
    select: { id: true, name: true, parentId: true, lat: true, lng: true },
  })
  const zoneIds = new Set(zoneById.keys())
  const hits = hoods
    .filter((h) => h.parentId === city.id || zoneIds.has(h.parentId ?? ''))
    .map((h) => ({
      id: h.id,
      name: h.name,
      zoneId: zoneIds.has(h.parentId ?? '') ? (h.parentId as string) : null,
      zoneName: zoneIds.has(h.parentId ?? '') ? (zoneById.get(h.parentId as string) as string) : null,
      distanceM: Math.round(distanceMeters(lat, lng, h.lat as number, h.lng as number)),
    }))
    .filter((h) => h.distanceM <= 6000)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, 5)

  return NextResponse.json({ ok: true, approx: true, city: { id: city.id, name: city.name }, hits })
}
