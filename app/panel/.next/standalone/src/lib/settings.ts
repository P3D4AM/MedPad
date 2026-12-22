import { db } from '@/lib/db'
import { findIranCity, type IranCity } from './iran-cities'

/**
 * phase 1 / task 2: admin-configurable server settings.
 *
 * Stored in the existing Config KV table (single source of truth, survives
 * restarts, no new infrastructure). Every setting has:
 *   - a server-side default (used when the row is missing/corrupt),
 *   - a permitted range enforced on write AND defensively on read,
 *   - a "safe" failure mode: an invalid stored value NEVER widens policy,
 *     it falls back to the default.
 *
 * appTokenTtlHours (G-2) — how long a newly issued app token lives:
 *   0        = tokens never expire (pre-remediation behavior, opt-in)
 *   1..8760  = 1 hour .. 1 year
 *   default  = 720 (30 days)
 * The TTL applies at ISSUANCE time only; changing it never retroactively
 * expires existing tokens (no silent mass-logout on deployment).
 *
 * gpsMaxAccuracyM (G-6) — GPS accuracy tolerance in meters. A reported
 * accuracy worse than this tolerance makes the location UNAVAILABLE (the
 * event is still recorded, explicitly marked as missing its location).
 *   0        = accuracy filtering disabled (record any fix + its accuracy)
 *   10..500  = tolerance window
 *   default  = 50 (typical urban GPS fixes are 10–30 m; 50 m is lenient
 *   enough to keep valid fixes, strict enough to drop garbage). This is a
 *   NEW threshold — the app had no accuracy concept before G-6 (documented
 *   decision; the admin can change it at any time).
 * Structurally IMPOSSIBLE accuracy values (<= 0, NaN, > 100000 m) are
 * ALWAYS discarded regardless of this setting.
 *
 * gpsStrictRadius (G-6) — what happens when a check-in is outside the
 * customer's permitted radius (per-customer `radius` field, default 150 m —
 * the existing admin-configurable mechanism; no new global radius invented):
 *   0 (off)  = record the event WITH an explicit outOfRadius flag +
 *              distance (default — field reality: GPS drift, offline queue;
 *              attendance data must not be lost, but the violation is
 *              surfaced in the API, UI and realtime event)
 *   1 (on)   = REJECT with 422 (strict mode)
 */

export interface AdminSettings {
  appTokenTtlHours: number
  gpsMaxAccuracyM: number
  gpsStrictRadius: number
  // mission item 6 (Oct 31) — INDEPENDENT per-operation geofence policy.
  //   *Required (0/1): 1 = an event outside the radius is REJECTED (422);
  //      0 = the event is recorded, explicitly marked geoBypassed (and with
  //      distanceM/outOfRadius when a fix exists) — auditable, never silent.
  //   *RadiusM: the override in meters; 0 = use the customer's own radius
  //      (Customer.radius, default 150 m — the existing per-customer
  //      mechanism). The two operations are fully independent: changing the
  //      check-in radius never touches check-out.
  checkinGeoRequired: number
  checkinGeoRadiusM: number
  checkoutGeoRequired: number
  checkoutGeoRadiusM: number
  // phase 3 — background tracking policy (see TRACKING_DEFS below)
  trackEnabled: number
  trackMoveIntervalSec: number
  trackStillIntervalSec: number
  trackMotionThresholdM: number
  trackMaxAgeSec: number
  trackRetentionDays: number
  eventRetentionDays: number
  // phase 4 — browser Push master switch (Web Push to subscribed panel
  // browsers). 0 = the server still records PanelNotification rows (the
  // in-panel notification center ALWAYS works — «بدون مجوز، مرکز اعلان درون
  // پنل همچنان کار می‌کند») but sends no push at all.
  pushEnabled: number
}

export const SETTING_DEFS = {
  appTokenTtlHours: { def: 720, min: 0, max: 8760 },
  gpsMaxAccuracyM: { def: 50, min: 0, max: 500 },
  gpsStrictRadius: { def: 0, min: 0, max: 1 },
  // ── mission item 6: independent check-in / check-out geofence policy ──
  // gpsStrictRadius is LEGACY (it governed check-in only; check-out had no
  // geo control at all). It stays accepted for old clients; enforcement
  // reads the per-operation keys below. An install that never saved the
  // new keys inherits the legacy value FOR CHECK-IN ONLY (read-time
  // fallback in getAdminSettings) — behaviour never silently changes.
  checkinGeoRequired:  { def: 0, min: 0, max: 1 },   // 1 = outside → 422
  checkinGeoRadiusM:   { def: 0, min: 0, max: 5000 }, // 0 = per-customer radius
  checkoutGeoRequired: { def: 0, min: 0, max: 1 },
  checkoutGeoRadiusM:  { def: 0, min: 0, max: 5000 },
  // ── phase 3: tracking timing policy ─────────────────────────────
  // These are TARGETS the app honours when the OS lets it — never a
  // guarantee of the real GPS rate (Android doze / battery savers may
  // stretch intervals; the panel shows the actual receipt times).
  // Defaults follow the comprehensive instruction's suggestion band
  // (30–60 s moving, 2–5 min still → 45 s / 240 s midpoints).
  trackEnabled:          { def: 1,   min: 0,  max: 1 },     // 0 = tracking off
  trackMoveIntervalSec:  { def: 45,  min: 15, max: 600 },   // moving target
  trackStillIntervalSec: { def: 240, min: 60, max: 3600 },  // stationary target
  trackMotionThresholdM: { def: 40,  min: 5,  max: 500 },   // motion threshold
  trackMaxAgeSec:        { def: 900, min: 60, max: 21600 }, // stale after (15 min)
  // received pings older than this are pruned (documented retention)
  trackRetentionDays:    { def: 30,  min: 7,  max: 365 },
  // mission item 10 — operational event log retention. Old OpEvent rows are
  // pruned at boot; the ADMIN AUDIT TRAIL (AuditLog) is never touched.
  eventRetentionDays:    { def: 90,  min: 30, max: 730 },
  // phase 4 — browser Push master switch (see AdminSettings.pushEnabled).
  pushEnabled:           { def: 1,   min: 0,  max: 1 },
} as const

export type SettingKey = keyof typeof SETTING_DEFS

function clampToRange(key: SettingKey, value: number): number {
  const { min, max } = SETTING_DEFS[key]
  if (!Number.isFinite(value)) return SETTING_DEFS[key].def
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/** Read all settings with range validation (invalid stored value -> default). */
export async function getAdminSettings(): Promise<AdminSettings> {
  const rows = await db.config.findMany({
    where: { key: { in: Object.keys(SETTING_DEFS) } },
  })
  const out: Record<string, number> = {}
  for (const k of Object.keys(SETTING_DEFS) as SettingKey[]) {
    const row = rows.find((r) => r.key === k)
    const raw = row ? Number(row.value) : NaN
    out[k] = Number.isFinite(raw) ? clampToRange(k, raw) : SETTING_DEFS[k].def
  }
  // mission item 6 — backward compatibility: an install that never saved
  // the per-operation controls inherits the LEGACY global strict mode for
  // CHECK-IN (the old key governed check-in only; check-out had no geo
  // control). Once checkinGeoRequired has its own row, the legacy value no
  // longer matters.
  if (!rows.some((r) => r.key === 'checkinGeoRequired')) {
    out.checkinGeoRequired = out.gpsStrictRadius
  }
  return out as unknown as AdminSettings
}

/** Validate + persist one or more settings. Throws Error with a Persian
 *  message on invalid input (the route maps it to HTTP 400). */
export async function saveAdminSettings(patch: Partial<Record<SettingKey, unknown>>): Promise<AdminSettings> {
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in SETTING_DEFS)) {
      throw new Error(`تنظیمات ناشناخته: ${key}`)
    }
    const num = typeof value === 'string' ? Number(value.trim()) : Number(value)
    const { min, max } = SETTING_DEFS[key as SettingKey]
    if (!Number.isFinite(num) || Math.trunc(num) !== num || num < min || num > max) {
      throw new Error(`مقدار ${key} باید عددی صحیح بین ${min} و ${max} باشد`)
    }
  }
  for (const [key, value] of Object.entries(patch)) {
    await db.config.upsert({
      where: { key },
      update: { value: String(value) },
      create: { key, value: String(value) },
    })
  }
  return getAdminSettings()
}

// ── phase 4: the 11-category settings structure (comprehensive phase 4) ──
// The structure + labels live in the PURE module lib/settings-meta.ts so
// the CLIENT (SettingsTab) and the SERVER import the SAME definition —
// no db import leaks into the browser bundle, and the unified «تنظیمات»
// section can never drift from this table.
export {
  SETTINGS_CATEGORIES,
  SETTING_FIELDS,
  type SettingsCategory,
  type SettingFieldMeta,
} from './settings-meta'

// ── package 9 (phase 2 / task 6): default map city ─────────────────
// A STRING-valued setting, deliberately outside the numeric SETTING_DEFS
// machinery above. Stored in the same Config KV table as
// `defaultCity` = JSON {"city","province"} (canonical dataset casing) or
// "" when unset. Validation happens against the OFFLINE dataset
// (findIranCity) — the same single source of truth the customer form
// uses. The app reads the RESOLVED pair (with city-center coords) via
// /api/app/config to center its map when the rep has no customers yet;
// coords are map-centering defaults only, never a customer's position.

export interface DefaultCitySetting {
  city: string
  province: string
}

/** Read + validate the stored default city. A corrupt/unknown stored pair
 *  falls back to UNSET (null) — an invalid value never breaks the app. */
export async function getDefaultCity(): Promise<DefaultCitySetting | null> {
  const row = await db.config.findUnique({ where: { key: 'defaultCity' } })
  if (!row || !row.value) return null
  try {
    const parsed = JSON.parse(row.value) as { city?: unknown; province?: unknown }
    if (typeof parsed.city !== 'string' || typeof parsed.province !== 'string') return null
    const hit = findIranCity(parsed.city, parsed.province)
    return hit ? { city: hit.city, province: hit.province } : null
  } catch {
    return null
  }
}

/** Validate + persist (or clear) the default city. Persian errors on
 *  invalid input (the route maps them to HTTP 400). */
export async function setDefaultCity(input: unknown): Promise<DefaultCitySetting | null> {
  if (input === null || input === '') {
    await db.config.upsert({
      where: { key: 'defaultCity' },
      update: { value: '' },
      create: { key: 'defaultCity', value: '' },
    })
    return null
  }
  if (typeof input !== 'object' || input === null) {
    throw new Error('مقدار شهر پیش‌فرض نامعتبر است')
  }
  const { city, province } = input as { city?: unknown; province?: unknown }
  if (typeof city !== 'string' || typeof province !== 'string') {
    throw new Error('شهر و استان پیش‌فرض لازم است')
  }
  const hit = findIranCity(city, province)
  if (!hit) {
    throw new Error('شهر پیش‌فرض در فهرست شهرهای ایران نیست — از فهرست انتخاب کنید')
  }
  await db.config.upsert({
    where: { key: 'defaultCity' },
    update: { value: JSON.stringify({ city: hit.city, province: hit.province }) },
    create: { key: 'defaultCity', value: JSON.stringify({ city: hit.city, province: hit.province }) },
  })
  return { city: hit.city, province: hit.province }
}

/** Resolved default city WITH city-center coordinates (for /api/app/config). */
export async function getResolvedDefaultCity(): Promise<(DefaultCitySetting & Pick<IranCity, 'lat' | 'lng'>) | null> {
  const set = await getDefaultCity()
  if (!set) return null
  const hit = findIranCity(set.city, set.province)
  return hit ? { city: hit.city, province: hit.province, lat: hit.lat, lng: hit.lng } : null
}
