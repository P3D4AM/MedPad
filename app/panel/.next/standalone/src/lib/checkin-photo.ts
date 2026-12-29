import { writeFile, unlink, mkdir } from 'fs/promises'
import path from 'path'

/**
 * Phase 19 (v1.9.16-dev.14, mission item 3) — CHECK-IN / CHECK-OUT PHOTOS.
 *
 * The app may attach ZERO OR MORE images to a check-in or check-out event
 * (multipart parts named `photo`, alongside the existing `voice` parts).
 * The server validates every part, stores the bytes under
 * uploads/photo/ and creates one CheckinPhoto row per accepted file —
 * the SAME relation pattern VoiceFile uses (one row per file, in order).
 *
 * VALIDATION (server-side, never trusted from the client):
 *  * content type: image/jpeg | image/png | image/webp (the app sends
 *    exactly what it compressed; anything else is rejected 415 with the
 *    Persian reason — the WHOLE request is rejected, not silently
 *    trimmed: the rep must see what actually happened);
 *  * per-file size: 1 byte … 10 MB (the app downscales before upload —
 *    10 MB is the generous ceiling for full-resolution manual picks);
 *  * count: 0 … 6 per event.
 *
 * MIGRATION SAFETY (the mission's reversible constraint):
 *  * the UP DDL is purely ADDITIVE (one new table + its indexes,
 *    IF NOT EXISTS) — nothing existing is touched;
 *  * the documented DOWN path (CHECKIN_PHOTO_DOWN_DDL) drops the table;
 *    the files under uploads/photo/ are ordinary files, removed the same
 *    way voice files would be (an admin deleting the dataset's media);
 *  * the Checkin FK is CASCADE — deleting a check-in row removes its
 *    photo rows; the FILES are cleaned by the existing orphan-sweep
 *    pattern (never auto-deleted, same standing policy as voice).
 */

export const CHECKIN_PHOTO_MAX_COUNT = 6
export const CHECKIN_PHOTO_MAX_BYTES = 10 * 1024 * 1024
export const CHECKIN_PHOTO_MIME = new Set(['image/jpeg', 'image/png', 'image/webp'])

/** The UP path — boot-idempotent, byte-compatible with `prisma db push`. */
export const CHECKIN_PHOTO_DDL = `CREATE TABLE IF NOT EXISTS "CheckinPhoto" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "checkinId" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  "mime" TEXT NOT NULL,
  "sizeBytes" INTEGER NOT NULL,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CheckinPhoto_checkinId_fkey" FOREIGN KEY ("checkinId") REFERENCES "Checkin" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`
export const CHECKIN_PHOTO_PATH_INDEX_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "CheckinPhoto_path_key" ON "CheckinPhoto"("path")'
export const CHECKIN_PHOTO_CHECKIN_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "CheckinPhoto_checkinId_idx" ON "CheckinPhoto"("checkinId")'

/** The REVERSIBLE path (documented, never auto-run). */
export const CHECKIN_PHOTO_DOWN_DDL = ['DROP TABLE IF EXISTS "CheckinPhoto"'] as const

export const PHOTO_DIR = path.join(process.cwd(), 'uploads', 'photo')

export interface SavedPhoto {
  path: string
  seq: number
  mime: string
  sizeBytes: number
}

/** Parse + validate + store the `photo` parts of an event form. Returns
 * { photos } or { error } (Persian, API-ready). Files already written
 * before a later failure are returned too (the caller unlinks them). */
export async function saveCheckinPhotos(
  form: FormData,
  ownerPrefix: string,
): Promise<{ photos: SavedPhoto[]; error?: undefined } | { photos: SavedPhoto[]; error: string }> {
  const parts = form.getAll('photo').filter((p): p is File => p instanceof File && p.size > 0)
  if (parts.length > CHECKIN_PHOTO_MAX_COUNT) {
    return { photos: [], error: `حداکثر ${CHECKIN_PHOTO_MAX_COUNT} تصویر برای هر رویداد مجاز است` }
  }
  const photos: SavedPhoto[] = []
  for (const p of parts) {
    const mime = (p.type || '').toLowerCase()
    if (!CHECKIN_PHOTO_MIME.has(mime)) {
      return {
        photos,
        error: 'قالب تصویر پشتیبانی نمی‌شود — فقط JPG / PNG / WebP',
      }
    }
    if (p.size > CHECKIN_PHOTO_MAX_BYTES) {
      return { photos, error: `حجم هر تصویر حداکثر ${Math.round(CHECKIN_PHOTO_MAX_BYTES / 1024 / 1024)} مگابایت است` }
    }
    await mkdir(PHOTO_DIR, { recursive: true })
    const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'
    const fname = `${ownerPrefix}_${Date.now()}_${photos.length}_${Math.random().toString(36).slice(2, 8)}.${ext}`
    const buf = Buffer.from(await p.arrayBuffer())
    await writeFile(path.join(PHOTO_DIR, fname), buf)
    photos.push({ path: `photo/${fname}`, seq: photos.length, mime, sizeBytes: buf.length })
  }
  return { photos }
}

/** best-effort cleanup of already-written photo files (a rejected or
 * rolled-back event must never leave orphan bytes behind). */
export async function unlinkPhotos(photos: SavedPhoto[]): Promise<void> {
  for (const p of photos) {
    try { await unlink(path.join(PHOTO_DIR, path.basename(p.path))) } catch { /* best effort */ }
  }
}
