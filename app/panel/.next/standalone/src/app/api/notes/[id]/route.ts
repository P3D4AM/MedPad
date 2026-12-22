import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { activityActor } from '@/lib/customer-activity'
import { writeAudit } from '@/lib/audit'

/**
 * Customer note edit/delete (mission part 3, dev.11).
 *
 * PATCH  /api/notes/[id]  body { body } → { ok, note } (editedAt/editedBy set)
 * DELETE /api/notes/[id]  → { ok } — hard delete, audit-logged.
 *
 * Permission: admin edits/deletes ANY note; an employee only their OWN
 * notes (authorType='employee' + authorId match) — level-gated per the
 * mission's «امکان ویرایش/حذف طبق سطح دسترسی».
 */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const actor = await activityActor(req)
  if (!actor) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const note = await db.customerNote.findUnique({ where: { id } })
  if (!note) return NextResponse.json({ ok: false, error: 'یادداشت یافت نشد' }, { status: 404 })
  if (actor.kind === 'employee' && note.authorId !== actor.id) {
    return NextResponse.json({ ok: false, error: 'فقط مدیر یا نویسندهٔ یادداشت می‌تواند ویرایش کند' }, { status: 403 })
  }
  const b = (await req.json().catch(() => null)) as { body?: string } | null
  const body = (b?.body ?? '').trim()
  if (!body) return NextResponse.json({ ok: false, error: 'متن یادداشت خالی است' }, { status: 400 })
  if (body.length > 4000) {
    return NextResponse.json({ ok: false, error: 'متن یادداشت بیش از حد طولانی است (حداکثر ۴۰۰۰ نویسه)' }, { status: 400 })
  }
  const updated = await db.customerNote.update({
    where: { id },
    data: { body, editedAt: new Date(), editedBy: actor.name },
  })
  await writeAudit({
    action: 'customer.note.edit',
    targetType: 'CustomerNote',
    targetId: id,
    detail: 'ویرایش یادداشت مشتری',
  })
  return NextResponse.json({
    ok: true,
    note: {
      id: updated.id, body: updated.body, authorType: updated.authorType,
      authorName: updated.authorName, authorId: updated.authorId,
      editedAt: updated.editedAt?.toISOString() ?? null,
      editedBy: updated.editedBy,
      createdAt: updated.createdAt.toISOString(), appLocalId: updated.appLocalId,
    },
  })
}

export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const actor = await activityActor(req)
  if (!actor) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  const note = await db.customerNote.findUnique({ where: { id } })
  if (!note) return NextResponse.json({ ok: false, error: 'یادداشت یافت نشد' }, { status: 404 })
  if (actor.kind === 'employee' && note.authorId !== actor.id) {
    return NextResponse.json({ ok: false, error: 'فقط مدیر یا نویسندهٔ یادداشت می‌تواند حذف کند' }, { status: 403 })
  }
  await db.customerNote.delete({ where: { id } })
  await writeAudit({
    action: 'customer.note.delete',
    targetType: 'CustomerNote',
    targetId: id,
    detail: 'حذف یادداشت مشتری',
  })
  return NextResponse.json({ ok: true })
}
