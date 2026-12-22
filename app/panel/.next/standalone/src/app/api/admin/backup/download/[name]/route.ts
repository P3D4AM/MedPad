import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { readBackup } from '@/lib/backup/store'

/**
 * GET /api/admin/backup/download/[name] — download a backup file.
 * ADMIN ONLY (a backup contains the whole book; non-admins never see
 * it). The name is regex-validated (no traversal).
 */
export async function GET(req: Request, ctx: { params: Promise<{ name: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { name } = await ctx.params
  const bytes = await readBackup(name)
  if (!bytes) return NextResponse.json({ ok: false, error: 'not found' }, { status: 404 })
  return new NextResponse(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(bytes.length),
      'content-disposition': `attachment; filename="${name}"`,
    },
  })
}
