import { NextResponse } from 'next/server'
import { unlink } from 'fs/promises'
import path from 'path'
import { db } from '@/lib/db'
import { activityActor } from '@/lib/customer-activity'
import { writeAudit } from '@/lib/audit'

/**
 * Delete one gallery image (mission part 3, dev.11).
 * DELETE /api/images/[id] → { ok }
 *
 * Permission: admin deletes any image; an employee only their OWN uploads
 * (authorType='employee' + authorId match). The FILE is removed with the
 * row (the DB row is the reference — no orphaned bytes remain). The
 * deletion is audit-logged.
 */
const IMAGE_DIR = path.join(process.cwd(), 'uploads', 'images')

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const actor = await activityActor(req)
  if (!actor) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const image = await db.customerImage.findUnique({ where: { id } })
  if (!image) return NextResponse.json({ ok: false, error: 'تصویر یافت نشد' }, { status: 404 })
  if (actor.kind === 'employee' && image.authorId !== actor.id) {
    return NextResponse.json({ ok: false, error: 'فقط مدیر یا بارگذارندهٔ تصویر می‌تواند حذف کند' }, { status: 403 })
  }
  await db.customerImage.delete({ where: { id } })
  // best-effort byte removal — a missing file never blocks the row delete
  try {
    await unlink(path.join(IMAGE_DIR, image.filename))
  } catch { /* already gone */ }
  await writeAudit({
    action: 'customer.image.delete',
    targetType: 'CustomerImage',
    targetId: id,
    detail: 'حذف تصویر پروندهٔ مشتری',
  })
  return NextResponse.json({ ok: true })
}
