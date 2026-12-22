import { isValidLatLng } from '@/lib/geo'
import { getAdminSettings } from '@/lib/settings'

/**
 * phase 1 / task 2 (G-6): server-side GPS validation.
 *
 * Contract:
 *  - lat/lng in the database are ONLY ever real device coordinates. When no
 *    trustworthy fix exists they are NULL and locationMissing=true. The
 *    customer's coordinates are NEVER substituted for the employee's GPS.
 *  - accuracy (meters, optional) is kept separate from the distance policy.
 *    Structurally impossible values (<= 0, non-finite, > 100000 m) always
 *    make the location untrustworthy. When the admin sets a tolerance
 *    (gpsMaxAccuracyM > 0), reported accuracy above it also discards the fix.
 *  - Spoofing caveat: coordinate STRUCTURE is validated, physical presence
 *    is NOT proven — a rooted device can emit arbitrary coordinates. This
 *    is documented as an inherent limitation of client-provided GPS.
 */

const IMPOSSIBLE_ACCURACY_M = 100_000

export interface ResolvedLocation {
  lat: number | null
  lng: number | null
  accuracy: number | null
  locationMissing: boolean
}

export async function resolveGpsLocation(
  latRaw: number,
  lngRaw: number,
  accuracyRaw: number,
): Promise<ResolvedLocation> {
  const { gpsMaxAccuracyM } = await getAdminSettings()
  const hasAccuracy = Number.isFinite(accuracyRaw)
  const accuracyImpossible = hasAccuracy && (accuracyRaw <= 0 || accuracyRaw > IMPOSSIBLE_ACCURACY_M)
  const accuracyOverTolerance = gpsMaxAccuracyM > 0 && hasAccuracy && accuracyRaw > gpsMaxAccuracyM

  if (isValidLatLng(latRaw, lngRaw) && !accuracyImpossible && !accuracyOverTolerance) {
    return {
      lat: latRaw,
      lng: lngRaw,
      accuracy: hasAccuracy ? accuracyRaw : null,
      locationMissing: false,
    }
  }
  // no trustworthy fix -> explicitly missing, never fabricated
  return { lat: null, lng: null, accuracy: null, locationMissing: true }
}
