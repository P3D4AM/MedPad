import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { createBackup } from '@/lib/backup/create'
import { backupDir } from '@/lib/backup/store'
import { writeAudit } from '@/lib/audit'

/**
 * POST /api/admin/backup/create — create a backup (full or selective).
 * body: { datasets?: string[], password?: string }
 * Response: { ok, name, size, tookMs, kind, datasets, encrypted }.
 * ADMIN ONLY + audit-logged (no password ever logged).
 */
export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const b = (await req.json().catch(() => null)) as { datasets?: string[]; password?: string } | null
  const dir = await backupDir()
  const result = await createBackup({
    datasets: b?.datasets,
    password: b?.password,
    outDir: dir,
  })
  await writeAudit({
    action: result.ok ? 'backup.create' : 'backup.create.failed',
    targetType: 'Backup',
    targetId: null,
    detail: result.ok
      ? `${result.kind === 'full' ? 'بکاپ کامل' : 'بکاپ انتخابی'}: ${result.name} (${Math.round(result.size / 1e6)} مگابایت، ${result.tookMs}ms)`
      : `خطا: ${result.error}`,
    outcome: result.ok ? 'success' : 'failure',
  })
  if (!result.ok) {
    return NextResponse.json({ ...result }, { status: 400 })
  }
  return NextResponse.json(result)
}
