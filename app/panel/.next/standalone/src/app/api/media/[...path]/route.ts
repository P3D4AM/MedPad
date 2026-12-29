import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { appEmployee, isAdmin } from '@/lib/auth'
import { VOICE_DIR, contentTypeFor, safeName } from '@/lib/media'
import { PHOTO_DIR } from '@/lib/checkin-photo'
import { readFile, stat } from 'fs/promises'
import path from 'path'

/** the customer-gallery directory (mission part 3, dev.11) */
const IMAGE_DIR = path.join(process.cwd(), 'uploads', 'images')
/**
 * Serve uploaded voice files + customer gallery images (mission part 3,
 * dev.11 — the /images/* branch below).
 *
 * phase 1 / task 2 (G-4) — authorization matrix (server-side, before any
 * byte is read):
 *   ADMIN      : every file, including orphans (review path).
 *   EMPLOYEE   : only files referenced by a Checkin row that
 *                (a) belongs to the employee AND
 *                (b) is tied to a customer currently ASSIGNED to them
 *                (the G-1 customer-assignment policy applied to audio).
 *   ORPHAN     : a file with NO referencing record is employee-DENIED
 *                (404 — no existence leak) and admin-only until its
 *                association is resolved. Orphans are NEVER auto-deleted.
 * An unpredictable filename is not authorization: every download is
 * authorized against the DB, not the URL.
 *
 * owner fix (iPhone Safari playback): Safari on iOS REQUIRES real
 * byte-range support for media elements — it probes the URL with
 * `Range: bytes=0-1` and, when the answer is a plain 200 that ignores
 * the header, playback aborts with «cannot play». The route previously
 * advertised `accept-ranges: bytes` without ever honouring a Range
 * header. It now answers 206 Partial Content with a correct
 * Content-Range slice (and a valid, unsatisfiable-range 416), which is
 * what Chrome already tolerated and Safari demands. Content-Length is
 * always exact; Android/desktop playback is unchanged.
 */
export async function GET(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const { path: parts } = await ctx.params
  const [dir, name] = parts
  if (!name || (dir !== 'voice' && dir !== 'images' && dir !== 'photo')) {
    return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
  }
  const safe = safeName(name)
  if (!safe) return NextResponse.json({ ok: false, error: 'bad request' }, { status: 400 })

  const admin = await isAdmin()

  // ── mission part 3 (dev.11): the CUSTOMER IMAGE serving branch ──
  // Authorization matrix (same standing model as voice): admin = every
  // image; an app employee = only images of customers CURRENTLY assigned
  // to them OR their own uploads; a file with no DB row is employee-404
  // (no existence leak) and admin-404.
  if (dir === 'images') {
    if (!admin) {
      const emp = await appEmployee(req)
      if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
      const img = await db.customerImage.findFirst({
        where: { filename: safe },
        select: { authorId: true, customerId: true },
      })
      if (!img) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
      const own = img.authorId === emp.id
      let assigned = false
      if (img.customerId) {
        assigned = !!(await db.assignment.findFirst({
          where: { employeeId: emp.id, customerId: img.customerId },
          select: { id: true },
        }))
      }
      if (!own && !assigned) {
        return NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 })
      }
    } else {
      const exists = await db.customerImage.findFirst({
        where: { filename: safe },
        select: { id: true },
      })
      if (!exists) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
    }
    const imgFile = path.join(IMAGE_DIR, safe)
    let bytes: Buffer
    try {
      bytes = await readFile(imgFile)
    } catch {
      return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
    }
    const ext = safe.split('.').pop()?.toLowerCase() || ''
    const ct = ext === 'png' ? 'image/png'
      : ext === 'webp' ? 'image/webp'
      : ext === 'heic' || ext === 'heif' ? 'image/heic'
      : 'image/jpeg'
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'content-type': ct,
        'content-length': String(bytes.length),
        'cache-control': 'private, max-age=3600',
      },
    })
  }

  // ── Phase 19 (mission item 3): the CHECK-IN/CHECK-OUT PHOTO branch ──
  // Same standing authorization matrix as voice: admin = every file; an
  // app employee = only photos of a Checkin row that (a) belongs to them
  // AND (b) is tied to a customer currently assigned to them (G-4 applied
  // to images); a file with no CheckinPhoto row is employee-404 (no
  // existence leak) and admin-404.
  if (dir === 'photo') {
    if (!admin) {
      const emp = await appEmployee(req)
      if (!emp) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
      const ph = await db.checkinPhoto.findFirst({
        where: { path: `photo/${safe}` },
        select: { checkin: { select: { employeeId: true, customerId: true } } },
      })
      if (!ph) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
      if (ph.checkin.employeeId !== emp.id) {
        return NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 })
      }
      if (ph.checkin.customerId) {
        const assigned = await db.assignment.findFirst({
          where: { employeeId: emp.id, customerId: ph.checkin.customerId },
          select: { id: true },
        })
        if (!assigned) {
          return NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 })
        }
      }
    } else {
      const exists = await db.checkinPhoto.findFirst({ where: { path: `photo/${safe}` }, select: { id: true } })
      if (!exists) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
    }
    const phFile = path.join(PHOTO_DIR, safe)
    let bytes: Buffer
    try {
      bytes = await readFile(phFile)
    } catch {
      return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
    }
    const ext = safe.split('.').pop()?.toLowerCase() || ''
    const ct = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        'content-type': ct,
        'content-length': String(bytes.length),
        'cache-control': 'private, max-age=3600',
      },
    })
  }

  if (!admin) {
    const emp = await appEmployee(req)
    if (!emp) {
      return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
    }
    // mission 12 / item 9 — resolve the referencing event. NEW events carry
    // a VoiceFile row per recording (own id, own creation time); LEGACY
    // events are backfilled at boot, but a database restored from an old
    // backup may still be without rows — the Checkin.voicePath fallback
    // below keeps those files playable. Both paths end at the SAME event.
    const vfRow = await db.voiceFile.findUnique({
      where: { path: `voice/${safe}` },
      select: { checkin: { select: { employeeId: true, customerId: true } } },
    })
    const row: { employeeId: string; customerId: string | null } | null =
      vfRow?.checkin ??
      (await db.checkin.findFirst({
        where: { voicePath: `voice/${safe}` },
        select: { employeeId: true, customerId: true },
      }))
    // orphaned file (no referencing record) -> employees never get it
    if (!row) {
      return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
    }
    // employees may only fetch their own voice files
    if (row.employeeId !== emp.id) {
      return NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 })
    }
    // G-4: ...and only while the associated customer is assigned to them
    if (row.customerId) {
      const assigned = await db.assignment.findFirst({
        where: { employeeId: emp.id, customerId: row.customerId },
        select: { id: true },
      })
      if (!assigned) {
        return NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 })
      }
    }
  }

  const file = path.join(VOICE_DIR, safe)
  let size: number
  try {
    size = (await stat(file)).size
  } catch {
    return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
  }

  const contentType = contentTypeFor(safe)
  const rangeHeader = req.headers.get('range')

  // ── owner fix: real byte-range serving (iOS Safari) ──
  if (rangeHeader) {
    const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/)
    if (!m || (m[1] === '' && m[2] === '')) {
      return new NextResponse(null, {
        status: 416,
        headers: { 'content-range': `bytes */${size}` },
      })
    }
    let start: number
    let end: number
    if (m[1] === '') {
      // suffix range: last N bytes
      const n = Math.min(parseInt(m[2], 10) || 0, size)
      start = size - n
      end = size - 1
    } else {
      start = parseInt(m[1], 10)
      end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1)
    }
    if (start >= size || start > end) {
      return new NextResponse(null, {
        status: 416,
        headers: { 'content-range': `bytes */${size}` },
      })
    }
    try {
      const fh = await import('fs/promises').then((fsp) => fsp.open(file, 'r'))
      try {
        const len = end - start + 1
        const buf = Buffer.alloc(len)
        await fh.read(buf, 0, len, start)
        return new NextResponse(new Uint8Array(buf), {
          status: 206,
          headers: {
            'content-type': contentType,
            'content-length': String(len),
            'content-range': `bytes ${start}-${end}/${size}`,
            'accept-ranges': 'bytes',
            'cache-control': 'private, max-age=3600',
          },
        })
      } finally {
        await fh.close()
      }
    } catch {
      return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
    }
  }

  try {
    const data = await readFile(file)
    return new NextResponse(new Uint8Array(data), {
      headers: {
        'content-type': contentType,
        'content-length': String(size),
        'accept-ranges': 'bytes',
        'cache-control': 'private, max-age=3600',
      },
    })
  } catch {
    return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
  }
}
