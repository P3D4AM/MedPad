import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { activityActor, activityAccessAllowed } from '@/lib/customer-activity'
import { writeAudit } from '@/lib/audit'

/**
 * Customer notes (mission part 3, dev.11) — GET list + POST create.
 *
 * GET  /api/customers/[id]/notes   → { ok, notes: [...] }   (newest first)
 * POST /api/customers/[id]/notes   body { body, localId? }
 *   → { ok, note } — appLocalId = the app-side idempotency key (an
 *   offline queue replay returns the existing row, never a duplicate).
 *
 * Access: admin (panel) or an app employee WITH a current assignment to
 * this customer (G-1). Author identity is recorded on every row.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  const actor = await activityActor(req)
  if (!actor) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  if (!(await activityAccessAllowed(actor, id))) {
    return NextResponse.json({ ok: false, error: 'forbidden' }, { status: 403 })
  }
  const notes = await db.customerNote.findMany({
    where: { customerId: id },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 500,
  })
  return NextResponse.json({
    ok: true,
    notes: notes.map((n) => ({
      id: n.id,
      body: n.body,
      authorType: n.authorType,
      authorName: n.authorName,
      authorId: n.authorId,
      editedAt: n.editedAt?.toISOString() ?? null,
      editedBy: n.editedBy,
      createdAt: n.createdAt.toISOString(),
      appLocalId: n.appLocalId,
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
  const b = (await req.json().catch(() => null)) as { body?: string; localId?: string } | null
  const body = (b?.body ?? '').trim()
  if (!body) {
    return NextResponse.json({ ok: false, error: 'متن یادداشت خالی است' }, { status: 400 })
  }
  if (body.length > 4000) {
    return NextResponse.json({ ok: false, error: 'متن یادداشت بیش از حد طولانی است (حداکثر ۴۰۰۰ نویسه)' }, { status: 400 })
  }
  const customer = await db.customer.findUnique({ where: { id }, select: { id: true, name: true } })
  if (!customer) return NextResponse.json({ ok: false, error: 'مشتری یافت نشد' }, { status: 404 })
  const localId = (b?.localId || '').trim() || null
  // idempotency: an app offline-queue replay with the same localId
  // returns the EXISTING row with replay:true (never duplicates)
  if (localId) {
    const existing = await db.customerNote.findUnique({ where: { appLocalId: localId } })
    if (existing) {
      return NextResponse.json({
        ok: true,
        replay: true,
        note: {
          id: existing.id, body: existing.body, authorType: existing.authorType,
          authorName: existing.authorName, authorId: existing.authorId,
          editedAt: existing.editedAt?.toISOString() ?? null,
          editedBy: existing.editedBy,
          createdAt: existing.createdAt.toISOString(), appLocalId: existing.appLocalId,
        },
      })
    }
  }
  try {
    const note = await db.customerNote.create({
      data: {
        customerId: id,
        body,
        authorType: actor.kind,
        authorId: actor.kind === 'employee' ? actor.id : null,
        authorName: actor.name,
        appLocalId: localId,
      },
    })
    await writeAudit({
      action: 'customer.note.create',
      targetType: 'CustomerNote',
      targetId: note.id,
      detail: `ثبت یادداشت برای «${customer.name}»`,
    })
    return NextResponse.json({
      ok: true,
      note: {
        id: note.id, body: note.body, authorType: note.authorType,
        authorName: note.authorName, authorId: note.authorId,
        editedAt: null, editedBy: null,
        createdAt: note.createdAt.toISOString(), appLocalId: note.appLocalId,
      },
    })
  } catch (e) {
    // a rare unique race on appLocalId → the replay answer
    const msg = e instanceof Error ? e.message : String(e)
    if (localId && /unique/i.test(msg)) {
      const existing = await db.customerNote.findUnique({ where: { appLocalId: localId } })
      if (existing) {
        return NextResponse.json({ ok: true, replay: true, note: { id: existing.id } })
      }
    }
    return NextResponse.json({ ok: false, error: 'خطا در ثبت یادداشت' }, { status: 500 })
  }
}
