import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { appEmployee } from '@/lib/auth'
import { getTrackingConfig, pruneOldPings, TRACK_BATCH_MAX } from '@/lib/tracking'

/**
 * phase 3 — bulk location upload from the app.
 *
 * POST /api/app/locations (employee token)
 *   { locations: [{ localId, lat, lng, accuracy?, recordedAt }],
 *     status?: { locationPermission, backgroundLocation, serviceRunning,
 *                batteryUnrestricted, appVersion } }
 *
 * Protocol requirements honoured here:
 *  - «قطع اینترنت نباید باعث از بین رفتن بی‌صدای داده‌های موقعیت شود»: the
 *    app keeps every unsent ping locally and re-sends it in later batches;
 *    only rows the server CONFIRMED are ever deleted on the device.
 *  - «ارسال مجدد ... از نظر تکراری‌شدن امن باشد»: localId is the
 *    idempotency key (UNIQUE index). A replay after a crash mid-upload hits
 *    P2002 and is counted as `duplicated` — never a second row.
 *  - the response carries the current tracking config so a running device
 *    picks up panel changes without a separate round trip; piggy-backed
 *    retention prune (time-gated, at most once per 6h) keeps old RECEIVED
 *    pings from accumulating (never un-received data).
 *
 * Validation is strict per item (bad items are rejected with a Persian
 * message naming the index), coordinates range-checked, structurally
 * impossible accuracy (<=0 / NaN / >100000) discarded like G-6, recordedAt
 * may not lie in the future (device clock skew) beyond a 5-minute
 * tolerance. Permanently invalid items return 400 — the app marks them
 * failed and does NOT re-send them (same policy as the check-in queue).
 */

interface PingIn {
  localId?: unknown
  lat?: unknown
  lng?: unknown
  accuracy?: unknown
  recordedAt?: unknown
}

const LOCALID_RE = /^[A-Za-z0-9_-]{8,64}$/

function parsePing(i: number, raw: PingIn): { localId: string; lat: number; lng: number; accuracy: number | null; recordedAt: Date } | string {
  const localId = typeof raw.localId === 'string' ? raw.localId.trim() : ''
  if (!LOCALID_RE.test(localId)) return `موقعیت ${i + 1}: شناسهٔ محلی نامعتبر است`
  const lat = Number(raw.lat)
  const lng = Number(raw.lng)
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return `موقعیت ${i + 1}: عرض جغرافیایی نامعتبر است`
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) return `موقعیت ${i + 1}: طول جغرافیایی نامعتبر است`
  let accuracy: number | null = null
  if (raw.accuracy !== undefined && raw.accuracy !== null) {
    const a = Number(raw.accuracy)
    if (Number.isFinite(a) && a > 0 && a <= 100000) accuracy = a
    // structurally impossible accuracy is discarded, not fatal (G-6 rule)
  }
  const t = new Date(typeof raw.recordedAt === 'string' ? raw.recordedAt : '')
  if (isNaN(t.getTime())) return `موقعیت ${i + 1}: زمان ثبت نامعتبر است`
  if (t.getTime() - Date.now() > 5 * 60 * 1000) return `موقعیت ${i + 1}: زمان ثبت در آینده است`
  return { localId, lat, lng, accuracy, recordedAt: t }
}

const PERM_VALUES = new Set(['fine', 'coarse', 'denied', 'unknown'])
const BG_VALUES = new Set(['granted', 'denied', 'unavailable', 'unknown'])

export async function POST(req: Request) {
  const emp = await appEmployee(req)
  if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const body = await req.json().catch(() => null) as { locations?: unknown; status?: unknown } | null
  if (!body || typeof body !== 'object' || !Array.isArray(body.locations)) {
    return NextResponse.json({ ok: false, error: 'بدنهٔ درخواست نامعتبر است' }, { status: 400 })
  }
  if (body.locations.length === 0) {
    return NextResponse.json({ ok: false, error: 'فهرست موقعیت‌ها خالی است' }, { status: 400 })
  }
  if (body.locations.length > TRACK_BATCH_MAX) {
    return NextResponse.json(
      { ok: false, error: `هر بستهٔ ارسال حداکثر ${TRACK_BATCH_MAX} موقعیت می‌تواند داشته باشد` },
      { status: 400 },
    )
  }

  let accepted = 0
  let duplicated = 0
  // validate the WHOLE batch first — a 400 then means NOTHING was stored
  // and the app can safely drop permanently-invalid pings (same policy as
  // the check-in queue: transient failures keep data, permanent rejections
  // do not retry forever).
  const parsedAll: { localId: string; lat: number; lng: number; accuracy: number | null; recordedAt: Date }[] = []
  for (let i = 0; i < body.locations.length; i++) {
    const parsed = parsePing(i, body.locations[i] as PingIn)
    if (typeof parsed === 'string') {
      return NextResponse.json({ ok: false, error: parsed }, { status: 400 })
    }
    parsedAll.push(parsed)
  }
  for (const p of parsedAll) {
    try {
      await db.locationPing.create({
        data: {
          employeeId: emp.id,
          localId: p.localId,
          lat: p.lat,
          lng: p.lng,
          accuracy: p.accuracy,
          recordedAt: p.recordedAt,
        },
      })
      accepted++
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (/Unique constraint/i.test(msg)) {
        duplicated++ // idempotent replay — the row already exists
        continue
      }
      throw e
    }
  }

  // device health snapshot (phase 3 §3: "وضعیت مجوز و ردیابی در حدی که اپ
  // بتواند گزارش دهد") — upserted with every confirmed batch
  if (body.status && typeof body.status === 'object') {
    const st = body.status as Record<string, unknown>
    const locationPermission = typeof st.locationPermission === 'string' && PERM_VALUES.has(st.locationPermission)
      ? st.locationPermission : 'unknown'
    const backgroundLocation = typeof st.backgroundLocation === 'string' && BG_VALUES.has(st.backgroundLocation)
      ? st.backgroundLocation : 'unknown'
    const serviceRunning = st.serviceRunning === true
    const batteryUnrestricted = st.batteryUnrestricted === true
    const appVersion = typeof st.appVersion === 'string' ? st.appVersion.slice(0, 40) : null
    // phase 4 — «اعمال‌شده روی دستگاه»: the app reports the tracking
    // config it has ACTUALLY adopted (from TrackingConfig.current — the
    // same clamped values the server handed out). The panel compares it
    // with the saved policy to show saved-vs-applied honestly. The payload
    // is validated field-by-field with the same ranges; a garbage/absent
    // object is simply ignored (pre-phase-4 app builds keep working).
    let appliedConfigJson: string | null = null
    const ac = st.appliedConfig
    if (ac && typeof ac === 'object' && !Array.isArray(ac)) {
      const c = ac as Record<string, unknown>
      const num = (v: unknown, min: number, max: number): number | null => {
        const n = typeof v === 'number' ? v : NaN
        return Number.isFinite(n) && Math.trunc(n) === n && n >= min && n <= max ? Math.trunc(n) : null
      }
      const enabled = c.enabled === true || c.enabled === 1
      const moveIntervalSec = num(c.moveIntervalSec, 15, 600)
      const stillIntervalSec = num(c.stillIntervalSec, 60, 3600)
      const motionThresholdM = num(c.motionThresholdM, 5, 500)
      const maxAgeSec = num(c.maxAgeSec, 60, 21600)
      if (moveIntervalSec !== null && stillIntervalSec !== null && motionThresholdM !== null && maxAgeSec !== null) {
        // canonical field order — byte-comparable with the panel's
        // current-policy JSON (stable «matched» verdicts, not formatting luck)
        appliedConfigJson = JSON.stringify({
          enabled,
          moveIntervalSec,
          stillIntervalSec,
          motionThresholdM,
          maxAgeSec,
        })
      }
    }
    const ackFields = appliedConfigJson
      ? { appliedConfigJson, configAckAt: new Date() }
      : {}
    await db.trackStatus.upsert({
      where: { employeeId: emp.id },
      update: { locationPermission, backgroundLocation, serviceRunning, batteryUnrestricted, appVersion, lastReportAt: new Date(), ...ackFields },
      create: { employeeId: emp.id, locationPermission, backgroundLocation, serviceRunning, batteryUnrestricted, appVersion, lastReportAt: new Date(), ...ackFields },
    })
  }

  // piggy-backed retention prune (time-gated; failure must not fail the
  // upload — the pings are already safely stored)
  pruneOldPings().catch(() => {})

  const config = await getTrackingConfig()
  return NextResponse.json({ ok: true, accepted, duplicated, config })
}
