import { NextResponse } from 'next/server'
import { writeFile, mkdir } from 'fs/promises'
import path from 'path'
import { randomUUID } from 'crypto'
import { db } from '@/lib/db'
import { activityActor, activityAccessAllowed } from '@/lib/customer-activity'
import { writeAudit } from '@/lib/audit'
import { ensureDirs } from '@/lib/media'

/**
 * Customer gallery images (mission part 3, dev.11).
 *
 * GET  /api/customers/[id]/images → { ok, images: [...] } (newest first,
 *      each with a token-free serving URL /api/media/images/<name>).
 * POST /api/customers/[id]/images — multipart/form-data:
 *      image (file; one or more), caption?, localId? (single-file replay
 *      idempotency) → { ok, images: [...] }.
 *
 * Validation (server-side, always): image/* + extension whitelist
 * (jpg/jpeg/png/webp/heic/heif), ≤ 8 MB per file; the stored FILENAME is
 * server-generated (uuid + ext — user input never builds a path); files
 * live under uploads/images/ (created on demand).
 *
 * Access: admin or an app employee with a current assignment (G-1);
 * author identity recorded on every row.
 */
const IMAGE_DIR = path.join(process.cwd(), 'uploads', 'images')
const MAX_BYTES = 8 * 1024 * 1024
const EXT_OK = new Set(['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif'])

function imageExt(name: string, type: string): string | null {
  const ext = (name.split('.').pop() || '').toLowerCase()
  if (EXT_OK.has(ext)) return ext === 'jpeg' ? 'jpg' : ext
  if (type === 'image/jpeg') return 'jpg'
  if (type === 'image/png') return 'png'
  if (type === 'image/webp') return 'webp'
  return null
}

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const actor = await activityActor(req)
  if (!actor) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  if (!(await activityAccessAllowed(actor, id))) {
    return NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 })
  }
  const images = await db.customerImage.findMany({
    where: { customerId: id },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 500,
  })
  return NextResponse.json({
    ok: true,
    images: images.map((im) => ({
      id: im.id,
      url: `/api/media/images/${im.filename}`,
      caption: im.caption,
      contentType: im.contentType,
      size: im.size,
      authorType: im.authorType,
      authorName: im.authorName,
      createdAt: im.createdAt.toISOString(),
      appLocalId: im.appLocalId,
    })),
  })
}

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const actor = await activityActor(req)
  if (!actor) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  if (!(await activityAccessAllowed(actor, id))) {
    return NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 })
  }
  const customer = await db.customer.findUnique({ where: { id }, select: { id: true, name: true } })
  if (!customer) return NextResponse.json({ ok: false, error: 'مشتری یافت نشد' }, { status: 404 })

  let form: FormData
  try {
    form = await req.formData()
  } catch {
    return NextResponse.json({ ok: false, error: 'فرم نامعتبر است' }, { status: 400 })
  }
  const caption = (String(form.get('caption') || '')).trim().slice(0, 500) || null
  const localId = (String(form.get('localId') || '')).trim() || null
  const files = form.getAll('image').filter((f): f is File => f instanceof File)
  if (!files.length) {
    return NextResponse.json({ ok: false, error: 'فایلی ارسال نشده است' }, { status: 400 })
  }
  if (localId && files.length > 1) {
    return NextResponse.json({ ok: false, error: 'localId فقط برای تک‌فایل معتبر است' }, { status: 400 })
  }
  // single-file replay idempotency (app offline queue)
  if (localId) {
    const existing = await db.customerImage.findUnique({ where: { appLocalId: localId } })
    if (existing) {
      return NextResponse.json({
        ok: true,
        replay: true,
        images: [{
          id: existing.id, url: `/api/media/images/${existing.filename}`,
          caption: existing.caption, contentType: existing.contentType,
          size: existing.size, authorType: existing.authorType,
          authorName: existing.authorName,
          createdAt: existing.createdAt.toISOString(), appLocalId: existing.appLocalId,
        }],
      })
    }
  }

  await mkdir(IMAGE_DIR, { recursive: true })
  await ensureDirs()

  const created: unknown[] = []
  for (const f of files) {
    if (f.size > MAX_BYTES) {
      return NextResponse.json(
        { ok: false, error: `حجم تصویر بیش از حد مجاز است (حداکثر ۸ مگابایت): ${f.name}` },
        { status: 400 },
      )
    }
    const ext = imageExt(f.name || '', f.type || '')
    if (!ext) {
      return NextResponse.json(
        { ok: false, error: 'فقط تصویر (jpg/png/webp/heic) پذیرفته می‌شود' },
        { status: 400 },
      )
    }
    const buf = Buffer.from(await f.arrayBuffer())
    if (!buf.length) {
      return NextResponse.json({ ok: false, error: 'فایل خالی است' }, { status: 400 })
    }
    const filename = `${randomUUID()}.${ext}`
    await writeFile(path.join(IMAGE_DIR, filename), buf)
    const row = await db.customerImage.create({
      data: {
        customerId: id,
        filename,
        caption,
        contentType: f.type || `image/${ext}`,
        size: buf.length,
        authorType: actor.kind,
        authorId: actor.kind === 'employee' ? actor.id : null,
        authorName: actor.name,
        appLocalId: localId,
      },
    })
    created.push({
      id: row.id, url: `/api/media/images/${row.filename}`, caption: row.caption,
      contentType: row.contentType, size: row.size, authorType: row.authorType,
      authorName: row.authorName, createdAt: row.createdAt.toISOString(),
      appLocalId: row.appLocalId,
    })
  }
  await writeAudit({
    action: 'customer.image.upload',
    targetType: 'Customer',
    targetId: id,
    detail: `ثبت ${files.length} تصویر برای «${customer.name}»`,
  })
  return NextResponse.json({ ok: true, images: created })
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  // deleting the WHOLE gallery is not offered; per-image delete lives at
  // /api/images/[id] — a 405 keeps the contract explicit.
  return NextResponse.json({ ok: false, error: 'method not allowed' }, { status: 405 })
}
