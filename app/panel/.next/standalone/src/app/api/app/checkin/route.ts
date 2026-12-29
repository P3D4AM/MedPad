import { NextResponse } from 'next/server'
import { writeFile, unlink } from 'fs/promises'
import path from 'path'
import { db } from '@/lib/db'
import { appEmployee } from '@/lib/auth'
import { VOICE_DIR, ensureDirs } from '@/lib/media'
import { distanceMeters } from '@/lib/geo'
import { resolveGpsLocation } from '@/lib/gps'
import { getAdminSettings } from '@/lib/settings'
import { emitEvent } from '@/lib/emit'
import { notifyAdmin } from '@/lib/notify'
import { resolveEventTime } from '@/lib/client-time'
import { writeOpEvent } from '@/lib/op-event'
import { saveCheckinPhotos, unlinkPhotos } from '@/lib/checkin-photo'
import { localDayRange } from '@/lib/planned-visit'

const DEDUP_WINDOW_MS = 90_000 // same employee+customer within 90s = duplicate

/**
 * App check-in (multipart/form-data):
 *   token, customerId, note, lat, lng, localId, voice? (audio file),
 *   photo? (image files, 0..6 — Phase 19 mission item 3),
 *   accuracy? (GPS accuracy in meters),
 *   clientAt? (ISO 8601 event time from the app's offline queue — see
 *   lib/client-time.ts; absent on old app versions → server clock)
 * Idempotency:
 *   1) localId unique — replay returns the original row (201→200)
 *   2) 90s dedup window per employee+customer
 * Closes any previous open visit for the same employee.
 *
 * G-6 (phase 1 / task 2): GPS validation — lat/lng are stored ONLY when a
 * real, structurally-valid device fix with acceptable accuracy exists;
 * otherwise the event is recorded with locationMissing=true and NULL
 * coordinates. The customer's coordinates are NEVER substituted. Distance
 * to the customer is computed with Haversine (meters) and compared against
 * the customer's admin-configured radius: default policy RECORDS the event
 * with an explicit outOfRadius flag; strict mode (gpsStrictRadius=1)
 * REJECTS with 422.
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

  const customerId = String(form.get('customerId') || '')
  const note = String(form.get('note') || '').trim()
  const lat = parseFloat(String(form.get('lat') || ''))
  const lng = parseFloat(String(form.get('lng') || ''))
  const accuracy = parseFloat(String(form.get('accuracy') || ''))
  const localId = String(form.get('localId') || '') || null
  // v1.9.12 (phase 1): event time from the offline queue (falls back to now)
  const eventTime = resolveEventTime(String(form.get('clientAt') || '') || null)

  if (!customerId) {
    return NextResponse.json({ ok: false, error: 'مشتری انتخاب نشده است' }, { status: 400 })
  }
  const customer = await db.customer.findUnique({ where: { id: customerId } })
  if (!customer) {
    return NextResponse.json({ ok: false, error: 'مشتری پیدا نشد' }, { status: 404 })
  }

  // ── G-1 (phase 1 / task 2): server-side assignment enforcement ──
  // check-in is only allowed for customers assigned to this employee.
  // Runs BEFORE the idempotency layers: a replayed localId for a customer
  // the employee is no longer assigned to must not resurrect access.
  const assigned = await db.assignment.findFirst({ where: { employeeId: emp.id, customerId } })
  if (!assigned) {
    await writeOpEvent({
      employeeId: emp.id, type: 'checkin.rejected', status: 'failed',
      errorCode: 'assignment', relatedType: 'customer', relatedId: customerId,
      message: 'مشتری به این مدرپ اختصاص داده نشده است',
    })
    return NextResponse.json(
      { ok: false, error: 'این مشتری به شما اختصاص داده نشده است' },
      { status: 403 },
    )
  }

  // ── Idempotency layer 1: localId replay ─────────────────
  if (localId) {
    const dup = await db.checkin.findUnique({ where: { localId } })
    if (dup) {
      return NextResponse.json({ ok: true, checkin: dup, duplicate: true })
    }
  }

  // ── Idempotency layer 2: 90s dedup window ───────────────
  const recent = await db.checkin.findFirst({
    where: {
      employeeId: emp.id,
      kind: 'checkin',
      createdAt: { gte: new Date(Date.now() - DEDUP_WINDOW_MS) },
    },
    orderBy: { createdAt: 'desc' },
  })
  if (recent && recent.customerId === customerId) {
    return NextResponse.json({ ok: true, checkin: recent, duplicate: true, dedupWindow: true })
  }

  // ── Save voices (mission 12 / item 9 — ZERO OR MORE files) ────
  // Runs AFTER both idempotency layers, so a replayed localId or a
  // 90s-window duplicate NEVER writes files again (no duplicates, ever).
  // Every take becomes its own uploads/voice file; `voicePath` keeps
  // pointing at the FIRST file so every legacy single-file consumer
  // (dashboard, CheckinsTab, reports API, media route) still works.
  const voicePaths: string[] = []
  for (const v of form.getAll('voice')) {
    if (!(v instanceof File) || v.size <= 0) continue // item 10: a 0-byte part is never stored
    await ensureDirs()
    const ext = (v.name.split('.').pop() || 'm4a').toLowerCase().replace(/[^a-z0-9]/g, '')
    const fname = `${emp.id}_${Date.now()}_${voicePaths.length}_${Math.random().toString(36).slice(2, 8)}.${ext || 'm4a'}`
    const buf = Buffer.from(await v.arrayBuffer())
    await writeFile(path.join(VOICE_DIR, fname), buf)
    voicePaths.push(`voice/${fname}`)
  }
  const voicePath = voicePaths[0] ?? null

  // ── Phase 19 (mission item 3) — PHOTOS (0..6, validated) ─────────
  // Runs after both idempotency layers for the same reason as voices: a
  // replayed event never writes files twice. A validation failure rejects
  // the WHOLE request (415) — the app shows the Persian reason.
  const photoRes = await saveCheckinPhotos(form, emp.id)
  if (photoRes.error) {
    await unlinkPhotos(photoRes.photos)
    await writeOpEvent({
      employeeId: emp.id, type: 'checkin.rejected', status: 'failed',
      errorCode: 'photo-invalid', relatedType: 'customer', relatedId: customerId,
      message: photoRes.error,
    })
    return NextResponse.json({ ok: false, error: photoRes.error }, { status: 415 })
  }
  const photos = photoRes.photos

  // ── G-6 + mission item 6: resolve the device location + the INDEPENDENT
  // check-in geofence policy. The radius is the admin's check-in override
  // (checkinGeoRadiusM) when set, else the customer's own radius. Required
  // (checkinGeoRequired=1): outside → 422 REJECT (enforced). Not required:
  // the event is recorded with geoBypassed=true — plus distanceM/
  // outOfRadius whenever a valid fix existed (auditable, never silent). ──
  const loc = await resolveGpsLocation(lat, lng, accuracy)
  const { checkinGeoRequired, checkinGeoRadiusM } = await getAdminSettings()
  const radiusM = checkinGeoRadiusM > 0 ? checkinGeoRadiusM : Math.round(customer.radius)
  let distanceM: number | null = null
  let outOfRadius = false
  if (loc.lat !== null && loc.lng !== null) {
    distanceM = Math.round(distanceMeters(loc.lat, loc.lng, customer.lat, customer.lng))
    outOfRadius = distanceM > radiusM
  }
  if (outOfRadius && checkinGeoRequired === 1) {
    await writeOpEvent({
      employeeId: emp.id, type: 'checkin.rejected', status: 'failed',
      errorCode: 'geo-radius', relatedType: 'customer', relatedId: customerId,
      message: `خارج از شعاع چک‌این: فاصله ${distanceM} متر > شعاع ${radiusM} متر`,
    })
    return NextResponse.json(
      {
        ok: false,
        error: `فاصلهٔ شما از مشتری (${distanceM} متر) بیشتر از شعاع مجاز چک‌این (${radiusM} متر) است`,
        distanceM,
        radiusM,
      },
      { status: 422 },
    )
  }

  // ── mission item 7 — ONE open check-in per employee, enforced here. ──
  // The OLD behaviour auto-closed any previous open visit on a new
  // check-in; the mission replaces that with an explicit REJECTION so the
  // rep consciously closes the running visit first (checkout). The open
  // visit's identity is returned so the app can show exactly WHAT is open
  // (customer, start time, planned/plan-less) and offer the checkout.
  // Fail-fast check BEFORE any write (the common, non-racy path):
  const existingOpen = await db.visit.findFirst({
    where: { employeeId: emp.id, open: true },
    orderBy: { startAt: 'desc' },
    include: { customer: { select: { name: true, lastName: true } } },
  })
  if (existingOpen) {
    await writeOpEvent({
      employeeId: emp.id, type: 'checkin.rejected', status: 'failed',
      errorCode: 'open-visit', relatedType: 'visit', relatedId: existingOpen.id,
      message: 'چک‌این بازی وجود داشت (قانون یک چک‌این باز)',
    })
    return NextResponse.json(
      {
        ok: false,
        error: 'چک‌این بازی برای شما ثبت است؛ ابتدا آن را با چک‌اوت ببندید',
        openVisit: {
          id: existingOpen.id,
          customerId: existingOpen.customerId,
          customerName: existingOpen.customer ? [existingOpen.customer.name, existingOpen.customer.lastName].filter(Boolean).join(' ').trim() || null : null,
          startAt: existingOpen.startAt,
        },
      },
      { status: 409 },
    )
  }

  // ── New check-in + visit, in ONE transaction ─────────────
  // Race backstop: two concurrent check-ins that both pass the fail-fast
  // check race HERE — the transaction re-checks, and the partial unique
  // index Visit_one_open (instrumentation, mission item 7) makes a second
  // open visit PHYSICALLY IMPOSSIBLE at the database level (P2002 → 409,
  // and the transaction rolls the orphan check-in row back with it).
  let ci: Awaited<ReturnType<typeof db.checkin.create>>
  let visit: { id: string }
  try {
    const result = await db.$transaction(async (tx) => {
      // re-check INSIDE the transaction: the fail-fast check above raced
      // with a concurrent check-in → same business answer
      const open = await tx.visit.findFirst({ where: { employeeId: emp.id, open: true } })
      if (open) {
        throw Object.assign(new Error('OPEN_VISIT'), { openVisit: true })
      }
      const ci = await tx.checkin.create({
        data: {
          localId,
          employeeId: emp.id,
          customerId,
          kind: 'checkin',
          note: note || null,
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
          distanceM,
          outOfRadius,
          locationMissing: loc.locationMissing,
          // mission item 6 — auditable marker when the check-in geofence
          // requirement was OFF for this event (see the policy block above)
          geoBypassed: checkinGeoRequired !== 1,
          createdAt: eventTime, // v1.9.12 (phase 1): real event time
        },
      })
      const visit = await tx.visit.create({
        data: {
          employeeId: emp.id,
          customerId,
          checkinId: ci.id,
          startAt: eventTime,
          open: true,
        },
      })
      return { ci, visit }
    })
    ci = result.ci
    visit = result.visit
  } catch (e) {
    const racedOpen = (e as { openVisit?: boolean }).openVisit === true
    const uniqueHit = (e as { code?: string })?.code === 'P2002'
    if (racedOpen || uniqueHit) {
      // the transaction rolled back — the voice files written above are
      // referenced by NOTHING: clean them up honestly (mission 12 / item
      // 10 — no silent orphans on this path)
      for (const p of voicePaths) {
        try { await unlink(path.join(VOICE_DIR, path.basename(p))) } catch { /* best effort */ }
      }
      await unlinkPhotos(photos)
      // either the transaction's own re-check caught the race, or the
      // partial unique index did — both are the same business answer, and
      // the transaction rolled the orphan check-in row back with it
      const v = await db.visit.findFirst({
        where: { employeeId: emp.id, open: true },
        orderBy: { startAt: 'desc' },
        include: { customer: { select: { name: true, lastName: true } } },
      })
      await writeOpEvent({
        employeeId: emp.id, type: 'checkin.rejected', status: 'failed',
        errorCode: 'open-visit', relatedType: 'visit', relatedId: v?.id ?? null,
        message: 'چک‌ین هم‌زمان (مسابقه) — قانون یک چک‌این باز',
      })
      return NextResponse.json(
        {
          ok: false,
          error: 'چک‌این بازی برای شما ثبت است؛ ابتدا آن را با چک‌اوت ببندید',
          openVisit: v
            ? { id: v.id, customerId: v.customerId, customerName: v.customer ? [v.customer.name, v.customer.lastName].filter(Boolean).join(' ').trim() || null : null, startAt: v.startAt }
            : null,
        },
        { status: 409 },
      )
    }
    throw e
  }

  // ── phase 2 / task 1: link this visit to today's matching plan ──
  // A 'scheduled' plan for the SAME employee + customer whose scheduledAt
  // falls in the same SERVER-LOCAL day as the check-in event time gets
  // completed by this visit (status 'done' + the 1:1 visitId link).
  // Cancelled / needs-reschedule plans are never touched, so they can never
  // be mistaken for a completed visit. Double-booked days link in order
  // (earliest plan first; the next check-in takes the next plan). The
  // conditional updateMany makes the link atomic: only a plan that is STILL
  // 'scheduled' and STILL unlinked can be completed — the UNIQUE index on
  // PlannedVisit.visitId is the database-level backstop against double
  // links under concurrency.
  const day = localDayRange(eventTime)
  const matchingPlan = await db.plannedVisit.findFirst({
    where: {
      employeeId: emp.id,
      customerId,
      status: 'scheduled',
      visitId: null,
      scheduledAt: { gte: day.start, lt: day.end },
    },
    orderBy: { scheduledAt: 'asc' },
    select: { id: true, scheduledAt: true },
  })
  let planLinked = false
  if (matchingPlan) {
    const linked = await db.plannedVisit.updateMany({
      where: { id: matchingPlan.id, status: 'scheduled', visitId: null },
      data: { status: 'done', visitId: visit.id },
    })
    planLinked = linked.count === 1
    // mission item 8 — persist the plan deviation ON THE VISIT so the
    // panel reports تعجیل/تأخیر directly: minutes from the plan's START
    // (negative = early, positive = late, 0 = on time). Only set when the
    // link actually happened — a plan-less visit keeps NULL forever.
    if (planLinked) {
      const deviationMin = Math.round(
        (eventTime.getTime() - matchingPlan.scheduledAt.getTime()) / 60_000,
      )
      await db.visit.update({ where: { id: visit.id }, data: { deviationMin } })
    }
  }

  // mission item 10 — the operational event: the server's OWN record of the
  // check-in (planned/plan-less + geo outcome; a replayed localId returns
  // earlier and never reaches this point, so no duplicate event either)
  await writeOpEvent({
    employeeId: emp.id,
    type: 'checkin',
    requestId: `checkin:${ci.id}`,
    relatedType: 'checkin',
    relatedId: ci.id,
    message:
      `${planLinked ? 'برنامه‌ریزی‌شده' : 'بدون برنامه'} · ` +
      (loc.locationMissing
        ? 'بدون موقعیت مکانی معتبر'
        : outOfRadius
          ? `خارج از شعاع (${distanceM}m/${radiusM}m)${checkinGeoRequired !== 1 ? ' — بدون الزام' : ''}`
          : `در شعاع (${distanceM ?? '?'}m/${radiusM}m)`),
  })

  // package 4: persisted PANEL notification (bell) — stable eventKey on the
  // check-in row id means a localId replay (which returns the SAME row) can
  // never produce a second notification.
  await notifyAdmin({
    kind: 'checkin',
    title: 'چک‌این جدید',
    body: `${emp.name} در «${customer.name}» چک‌این کرد.`,
    employeeId: emp.id,
    customerId,
    eventKey: `checkin:${ci.id}`,
  })

  await emitEvent('checkin', {
    id: ci.id,
    employeeName: emp.name,
    employeeId: emp.id,
    customerName: customer.name,
    notePreview: (note || '').slice(0, 120),
    hasVoice: !!voicePath,
    voiceUrl: voicePath ? `/api/media/${voicePath}` : null,
    photoCount: photos.length,
    photoUrls: photos.map((p) => `/api/media/${p.path}`),
    at: ci.createdAt,
    // G-6: explicit location status for the dashboard
    locationMissing: ci.locationMissing,
    distanceM: ci.distanceM,
    outOfRadius: ci.outOfRadius,
    // phase 2 / task 1: this check-in completed a planned visit
    planLinked,
  })

  return NextResponse.json({ ok: true, checkin: ci, photoCount: photos.length })
}
