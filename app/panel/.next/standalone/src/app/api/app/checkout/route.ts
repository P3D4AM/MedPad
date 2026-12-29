import { NextResponse } from 'next/server'
import { writeFile } from 'fs/promises'
import path from 'path'
import { db } from '@/lib/db'
import { appEmployee } from '@/lib/auth'
import { VOICE_DIR, ensureDirs } from '@/lib/media'
import { resolveGpsLocation } from '@/lib/gps'
import { distanceMeters } from '@/lib/geo'
import { getAdminSettings } from '@/lib/settings'
import { emitEvent } from '@/lib/emit'
import { notifyAdmin } from '@/lib/notify'
import { resolveEventTime } from '@/lib/client-time'
import { writeOpEvent } from '@/lib/op-event'
import { saveCheckinPhotos, unlinkPhotos } from '@/lib/checkin-photo'

const MIN_NOTE = 10 // chars — "متن چک‌اوت ستاره‌دار"

/**
 * App check-out (multipart/form-data):
 *   token, note (REQUIRED ≥10 chars), localId, voice (REQUIRED), lat?, lng?,
 *   photo? (image files, 0..6 — Phase 19 mission item 3),
 *   accuracy? (GPS accuracy in meters),
 *   clientAt? (ISO 8601 event time from the app's offline queue)
 * Closes ALL open visits of the employee (fixes duplicated-visit leak).
 * G-6 (phase 1 / task 2): same GPS validation as check-in — real device
 * coordinates or explicitly-missing; the customer's coordinates are never
 * substituted (checkout previously stored raw lat/lng unvalidated).
 */
export async function POST(req: Request) {
  const emp = await appEmployee(req)
  if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })

  let form: FormData
  try {
    form = await req.formData()
  } catch {
    return NextResponse.json({ ok: false, error: 'فرم نامعتبر است' }, { status: 400 })
  }

  const note = String(form.get('note') || '').trim()
  const localId = String(form.get('localId') || '') || null
  const lat = parseFloat(String(form.get('lat') || ''))
  const lng = parseFloat(String(form.get('lng') || ''))
  const accuracy = parseFloat(String(form.get('accuracy') || ''))
  // v1.9.12 (phase 1): event time from the offline queue (falls back to now)
  const eventTime = resolveEventTime(String(form.get('clientAt') || '') || null)

  if (note.length < MIN_NOTE) {
    return NextResponse.json(
      { ok: false, error: `متن چک‌اوت باید حداقل ${MIN_NOTE} نویسه باشد` },
      { status: 400 },
    )
  }
  if (localId) {
    const dup = await db.checkin.findUnique({ where: { localId } })
    if (dup) return NextResponse.json({ ok: true, checkout: dup, duplicate: true })
  }

  const openVisits = await db.visit.findMany({ where: { employeeId: emp.id, open: true } })
  if (openVisits.length === 0) {
    await writeOpEvent({
      employeeId: emp.id, type: 'checkout.rejected', status: 'failed',
      errorCode: 'no-open-visit', message: 'ویزیت بازی وجود نداشت',
    })
    return NextResponse.json({ ok: false, error: 'ویزیت بازی وجود ندارد' }, { status: 409 })
  }

  // ── Voices REQUIRED on checkout (≥ 1 file) — mission 12 / item 9 ──
  // Runs AFTER the localId idempotency layer, so a replay never writes
  // files again. Every take gets its own uploads/voice file and its own
  // VoiceFile row; `voicePath` keeps the FIRST file for legacy consumers.
  const voicePaths: string[] = []
  for (const v of form.getAll('voice')) {
    if (!(v instanceof File) || v.size <= 0) continue // item 10: a 0-byte part is never stored
    await ensureDirs()
    const ext = (v.name.split('.').pop() || 'm4a').toLowerCase().replace(/[^a-z0-9]/g, '')
    const fname = `${emp.id}_out_${Date.now()}_${voicePaths.length}_${Math.random().toString(36).slice(2, 8)}.${ext || 'm4a'}`
    const buf = Buffer.from(await v.arrayBuffer())
    await writeFile(path.join(VOICE_DIR, fname), buf)
    voicePaths.push(`voice/${fname}`)
  }
  const voicePath = voicePaths[0] ?? null
  if (!voicePath) {
    return NextResponse.json(
      { ok: false, error: 'برای چک‌اوت، ضبط صدا الزامی است' },
      { status: 400 },
    )
  }

  // ── Phase 19 (mission item 3) — PHOTOS (0..6, validated). Same standing
  // rules as the check-in path; a validation failure cleans any already
  // written bytes and rejects the request with the Persian reason. ──
  const photoRes = await saveCheckinPhotos(form, `${emp.id}_out`)
  if (photoRes.error) {
    await unlinkPhotos(photoRes.photos)
    await writeOpEvent({
      employeeId: emp.id, type: 'checkout.rejected', status: 'failed',
      errorCode: 'photo-invalid',
      message: photoRes.error,
    })
    return NextResponse.json({ ok: false, error: photoRes.error }, { status: 415 })
  }
  const photos = photoRes.photos

  // ── G-6 + mission item 6: the INDEPENDENT check-out geofence policy ──
  // Check-out previously had NO geo control at all. The radius is the
  // admin's check-out override (checkoutGeoRadiusM) when set, else the
  // OPEN VISIT's customer radius. Required (checkoutGeoRequired=1):
  // outside → 422 REJECT. Not required: recorded with geoBypassed=true,
  // plus distanceM/outOfRadius whenever a valid fix existed. A missing
  // fix is NEVER recorded as a confirmed position — locationMissing
  // carries the honest reason.
  const loc = await resolveGpsLocation(lat, lng, accuracy)
  const { checkoutGeoRequired, checkoutGeoRadiusM } = await getAdminSettings()
  const coCustomer = await db.customer.findUnique({ where: { id: openVisits[0].customerId } })
  const coRadiusM =
    checkoutGeoRadiusM > 0 ? checkoutGeoRadiusM : Math.round(coCustomer?.radius ?? 150)
  let coDistanceM: number | null = null
  let coOutOfRadius = false
  if (coCustomer && loc.lat !== null && loc.lng !== null) {
    coDistanceM = Math.round(distanceMeters(loc.lat, loc.lng, coCustomer.lat, coCustomer.lng))
    coOutOfRadius = coDistanceM > coRadiusM
  }
  if (coOutOfRadius && checkoutGeoRequired === 1) {
    await writeOpEvent({
      employeeId: emp.id, type: 'checkout.rejected', status: 'failed',
      errorCode: 'geo-radius', relatedType: 'customer', relatedId: openVisits[0].customerId,
      message: `خارج از شعاع چک‌اوت: فاصله ${coDistanceM} متر > شعاع ${coRadiusM} متر`,
    })
    return NextResponse.json(
      {
        ok: false,
        error: `فاصلهٔ شما از مشتری (${coDistanceM} متر) بیشتر از شعاع مجاز چک‌اوت (${coRadiusM} متر) است`,
        distanceM: coDistanceM,
        radiusM: coRadiusM,
      },
      { status: 422 },
    )
  }

  const co = await db.checkin.create({
    data: {
      localId,
      employeeId: emp.id,
      customerId: openVisits[0].customerId,
      kind: 'checkout',
      note,
      voicePath,
      // mission 12 / item 9 — one row per uploaded file, in order
      voiceFiles: { create: voicePaths.map((p, i) => ({ path: p, seq: i })) },
      // Phase 19 (mission item 3) — one row per photo, same pattern
      photos: {
        create: photos.map((p) => ({ path: p.path, seq: p.seq, mime: p.mime, sizeBytes: p.sizeBytes })),
      },
      lat: loc.lat,
      lng: loc.lng,
      accuracy: loc.accuracy,
      distanceM: coDistanceM,
      outOfRadius: coOutOfRadius,
      locationMissing: loc.locationMissing,
      // mission item 6 — auditable marker when the check-out geofence
      // requirement was OFF for this event
      geoBypassed: checkoutGeoRequired !== 1,
      createdAt: eventTime, // v1.9.12 (phase 1): real event time, not sync time
    },
  })

  // endAt uses the event time but never moves BEFORE a visit's own startAt
  // (guards against clock-skew producing negative durations).
  for (const v of openVisits) {
    await db.visit.update({
      where: { id: v.id },
      data: { open: false, endAt: v.startAt > eventTime ? v.startAt : eventTime, checkoutId: co.id },
    })
  }

  // mission item 10 — the operational event for the checkout
  await writeOpEvent({
    employeeId: emp.id,
    type: 'checkout',
    requestId: `checkout:${co.id}`,
    relatedType: 'checkin',
    relatedId: co.id,
    message:
      `${openVisits.length} ویزیت بسته شد · ` +
      (loc.locationMissing
        ? 'بدون موقعیت مکانی معتبر'
        : coOutOfRadius
          ? `خارج از شعاع (${coDistanceM}m/${coRadiusM}m)${checkoutGeoRequired !== 1 ? ' — بدون الزام' : ''}`
          : `در شعاع (${coDistanceM ?? '?'}m/${coRadiusM}m)`),
  })

  // package 4: persisted PANEL notification (bell) — stable eventKey on the
  // checkout row id (replays return the same row → no second notification).
  await notifyAdmin({
    kind: 'checkout',
    title: 'چک‌اوت جدید',
    body: `${emp.name} بازدید را پایان داد (${openVisits.length} ویزیت بسته شد).`,
    employeeId: emp.id,
    customerId: openVisits[0].customerId,
    eventKey: `checkout:${co.id}`,
  })

  await emitEvent('checkout', {
    id: co.id,
    employeeName: emp.name,
    employeeId: emp.id,
    closedVisits: openVisits.length,
    notePreview: note.slice(0, 120),
    hasVoice: true,
    voiceUrl: `/api/media/${voicePath}`,
    photoCount: photos.length,
    photoUrls: photos.map((p) => `/api/media/${p.path}`),
    at: co.createdAt,
    // G-6: explicit location status for the dashboard
    locationMissing: co.locationMissing,
  })

  return NextResponse.json({ ok: true, checkout: co, closedVisits: openVisits.length, photoCount: photos.length })
}

/** GET — active visit info for the app (open visits count) */
export async function GET(req: Request) {
  const emp = await appEmployee(req)
  if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const open = await db.visit.findMany({
    where: { employeeId: emp.id, open: true },
    include: {
      customer: { select: { id: true, name: true, lastName: true } },
      // mission item 7 — the checkout dialog shows what is actually open:
      // customer, start time, PLANNED vs PLAN-LESS, and the planned window
      // (scheduledAt + durationMin) when the visit completed a plan.
      plannedVisit: { select: { id: true, scheduledAt: true, durationMin: true } },
    },
    orderBy: { startAt: 'desc' },
  })
  const openVisits = open.map((v) => ({
    id: v.id,
    customerId: v.customerId,
    customerName: v.customer ? [v.customer.name, v.customer.lastName].filter(Boolean).join(' ').trim() || null : null,
    checkinId: v.checkinId,
    startAt: v.startAt,
    planned: v.plannedVisit !== null,
    plannedAt: v.plannedVisit?.scheduledAt ?? null,
    plannedDurationMin: v.plannedVisit?.durationMin ?? null,
  }))
  return NextResponse.json({ ok: true, openVisits })
}
