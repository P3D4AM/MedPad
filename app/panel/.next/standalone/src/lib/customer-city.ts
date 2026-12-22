import { findIranCity } from './iran-cities'

/**
 * package 8 — resolve & validate a customer's (city, province) against the
 * OFFLINE Iran cities dataset. Shared by every write path (panel POST/PUT,
 * app create/PUT) so the server — not the UI — is the single gatekeeper.
 *
 * Input semantics (matching the partial-update style of the other fields):
 *   city === undefined  → field not sent  → { skip } (caller leaves it alone)
 *   city is '' / blank  → explicit clear  → { clear } (store NULL on both)
 *   city non-empty      → must resolve with a province present in the body
 *                         and the (province, city) pair must exist in the
 *                         dataset → { city, province } (dataset-cased values)
 *
 * The province is always taken from the dataset lookup — a client can never
 * store a province that disagrees with the city, and a bare city without a
 * province is rejected (several city names legitimately repeat across
 * provinces: نیر، نور، محمودآباد، حاجی‌آباد، نورآباد).
 */
export type CityResolution =
  | { skip: true }
  | { clear: true }
  | { city: string; province: string }
  | { error: string }

export function resolveCustomerCity(city: unknown, province: unknown): CityResolution {
  if (city === undefined) return { skip: true }
  if (typeof city !== 'string') return { error: 'مقدار شهر نامعتبر است' }
  const c = city.trim()
  if (!c) return { clear: true }
  if (typeof province !== 'string' || !province.trim()) {
    return { error: 'استان برای شهر انتخاب‌شده مشخص نیست' }
  }
  const hit = findIranCity(c, province as string)
  if (!hit) {
    return { error: 'شهر انتخابی در فهرست شهرهای ایران نیست — از فهرست شهرها انتخاب کنید' }
  }
  return { city: hit.city, province: hit.province }
}
