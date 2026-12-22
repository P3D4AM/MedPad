import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { deleteBackup } from '@/lib/backup/store'
import { writeAudit } from '@/lib/audit'

/**
 * DELETE /api/admin/backup/file/[name] — delete ONE backup file.
 * ADMIN ONLY + audit-logged (the confirm happens in the UI).
 */
export async function DELETE(req: Request, ctx: { params: Promise<{ name: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { name } = await ctx.params
  const r = await deleteBackup(name)
  await writeAudit({
    action: r.ok ? 'backup.delete' : 'backup.delete.failed',
    targetType: 'Backup',
    targetId: name,
    detail: r.ok ? `حذف فایل بکاپ ${name}` : `خطا در حذف ${name}: ${r.error}`,
    outcome: r.ok ? 'success' : 'failure',
  })
  if (!r.ok) return NextResponse.json({ ok: false, error: r.error }, { status: 400 })
  return NextResponse.json({ ok: true })
}
