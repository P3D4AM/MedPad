import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'

export const dynamic = 'force-dynamic'

/**
 * phase 2 / §2 (daily app capabilities) — report version history (PANEL).
 *
 * GET /api/checkins/versions?id=<checkinId>
 *
 * ADMIN-ONLY (the panel's check-in list is admin-facing; the employee app
 * never calls this). Returns the append-only edit history of one report:
 * every row carries the previous text (oldNote), the new text (newNote),
 * the acting employee and the timestamp, newest first.
 */
export async function GET(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const url = new URL(req.url)
  const id = url.searchParams.get('id') || ''
  if (!id) {
    return NextResponse.json({ ok: false, error: 'شناسه گزارش لازم است' }, { status: 400 })
  }
  const row = await db.checkin.findUnique({ where: { id } })
  if (!row) {
    return NextResponse.json({ ok: false, error: 'گزارش پیدا نشد' }, { status: 404 })
  }
  const versions = await db.checkinNoteVersion.findMany({
    where: { checkinId: id },
    include: { editor: { select: { id: true, name: true, username: true } } },
    orderBy: { createdAt: 'desc' },
    take: 200,
  })
  return NextResponse.json({
    ok: true,
    versions: versions.map((v) => ({
      id: v.id,
      oldNote: v.oldNote,
      newNote: v.newNote,
      editor: v.editor,
      createdAt: v.createdAt,
    })),
  })
}
