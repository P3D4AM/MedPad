import { NextResponse } from 'next/server'
import { isAdmin, getConfig } from '@/lib/auth'
import { getAdminSettings, saveAdminSettings, getDefaultCity, setDefaultCity, type DefaultCitySetting } from '@/lib/settings'
import { writeAudit } from '@/lib/audit'
import { db } from '@/lib/db'

/**
 * phase 1 / task 2 (G-2): admin-configurable server settings.
 *   GET  /api/admin/settings  -> current values (with effective defaults)
 *   PUT  /api/admin/settings  -> validate + persist { appTokenTtlHours }
 * package 9: `defaultCity` (string pair from the offline dataset) is
 *   handled by the dedicated getDefaultCity/setDefaultCity helpers and
 *   returned alongside the numeric settings.
 * phase 4: the GET response grew three additive blocks for the unified
 *   settings section (all optional for old consumers — the numeric
 *   `settings` + `defaultCity` contract is unchanged):
 *   - deviceAck: «اعمال‌شده روی دستگاه» — which reporting devices have
 *     CONFIRMED they are running the current tracking policy (vs a saved
 *     but not-yet-applied one), with the latest ack time.
 *   - auditHistory: the last settings.update rows (old → new, time,
 *     actor) powering the controlled-rollback list.
 *   - push: browser-push state (master switch value is in settings.pushEnabled;
 *     here: subscription count + VAPID availability).
 * Admin-session only; every value is range-validated server-side and an
 * invalid stored value falls back to the safe default on read.
 */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const [settings, defaultCity] = await Promise.all([getAdminSettings(), getDefaultCity()])
  // phase 4 — saved-vs-applied: compare each device's acked config with the
  // policy that is saved RIGHT NOW. A device that acked an older policy is
  // «stale» (it will pick the new one on its next config fetch).
  const ackRows = await db.trackStatus.findMany({
    select: { appliedConfigJson: true, configAckAt: true, lastReportAt: true },
  })
  const currentPolicy = JSON.stringify({
    enabled: settings.trackEnabled === 1,
    moveIntervalSec: settings.trackMoveIntervalSec,
    stillIntervalSec: settings.trackStillIntervalSec,
    motionThresholdM: settings.trackMotionThresholdM,
    maxAgeSec: settings.trackMaxAgeSec,
  })
  let ackMatched = 0
  let ackStale = 0
  let lastAckAt: string | null = null
  for (const row of ackRows) {
    if (!row.appliedConfigJson || !row.configAckAt) continue // pre-phase-4 app build
    if (row.appliedConfigJson === currentPolicy) ackMatched++
    else ackStale++
    if (!lastAckAt || row.configAckAt.toISOString() > lastAckAt) {
      lastAckAt = row.configAckAt.toISOString()
    }
  }
  const deviceAck = { reporting: ackRows.length, matched: ackMatched, stale: ackStale, lastAckAt }
  // phase 4 — audit history for the rollback list (settings.update only;
  // the full trail stays in the AuditLog table / employees tab)
  const auditRows = await db.auditLog.findMany({
    where: { action: 'settings.update' },
    orderBy: { createdAt: 'desc' },
    take: 30,
    select: { id: true, detail: true, actorId: true, createdAt: true },
  })
  const auditHistory = auditRows.map((r) => ({
    id: r.id,
    detail: r.detail ?? '',
    actor: r.actorId,
    createdAt: r.createdAt.toISOString(),
  }))
  // phase 4 — push infrastructure state
  const pushCount = await db.pushSubscription.count()
  const vapidPub = await getConfig('vapidPublicKey', '')
  const push = { subscriptions: pushCount, vapidReady: vapidPub.length >= 60 }
  return NextResponse.json({ ok: true, settings, defaultCity, deviceAck, auditHistory, push })
}

export async function PUT(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const body = await req.json().catch(() => null) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ ok: false, error: 'بدنهٔ درخواست نامعتبر است' }, { status: 400 })
  }
  try {
    // package 9 — string-valued defaultCity handled by its own validator
    // (numeric machinery rejects non-numbers); removed from the numeric
    // patch before saveAdminSettings sees it. undefined = key not sent.
    const before = await getAdminSettings()
    const beforeCity = await getDefaultCity()
    let defaultCity: DefaultCitySetting | null | undefined = undefined
    const numericPatch: Record<string, unknown> = { ...body }
    if ('defaultCity' in body) {
      defaultCity = await setDefaultCity(body.defaultCity)
      delete numericPatch.defaultCity
    }
    const settings = Object.keys(numericPatch).length > 0 ? await saveAdminSettings(numericPatch) : await getAdminSettings()
    if (defaultCity === undefined) defaultCity = await getDefaultCity()
    // mission item 6 (5ج) + phase 4: the audit row carries OLD → NEW for
    // every key that ACTUALLY changed (numeric keys by value comparison;
    // defaultCity by pair comparison). Unchanged keys are not noise in the
    // trail; the admin can reconstruct what a policy looked like before
    // each change — and the rollback list in the settings section parses
    // exactly this format.
    const changed: string[] = []
    for (const k of Object.keys(numericPatch)) {
      const oldV = (before as unknown as Record<string, number>)[k]
      if (oldV === undefined) continue
      const newV = (settings as unknown as Record<string, number>)[k]
      if (oldV === newV) continue // no real change -> no audit noise
      changed.push(`${k}: ${String(oldV)} → ${String(newV)}`)
    }
    if ('defaultCity' in body) {
      const same =
        beforeCity && defaultCity
          ? beforeCity.city === defaultCity.city && beforeCity.province === defaultCity.province
          : !beforeCity && !defaultCity
      if (!same) {
        changed.push(
          `defaultCity: ${beforeCity ? `${beforeCity.city} (${beforeCity.province})` : '—'} → ${defaultCity ? `${defaultCity.city} (${defaultCity.province})` : '—'}`,
        )
      }
    }
    // G-3: administrative audit trail (values only — never secrets)
    await writeAudit({
      action: 'settings.update',
      targetType: 'Config',
      detail: changed.length > 0
        ? `به‌روزرسانی تنظیمات: ${changed.join('، ')}`
        : `به‌روزرسانی تنظیمات (بدون تغییر مقدار): ${Object.keys(body).join('، ')}`,
    })
    return NextResponse.json({ ok: true, settings, defaultCity })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : 'خطای اعتبارسنجی' }, { status: 400 })
  }
}
