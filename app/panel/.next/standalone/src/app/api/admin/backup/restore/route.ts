import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { restoreBackup } from '@/lib/backup/restore'
import { readBackup, backupDir } from '@/lib/backup/store'
import { createBackup } from '@/lib/backup/create'
import { writeAudit } from '@/lib/audit'

/**
 * POST /api/admin/backup/restore — the FULL restore flow (§2.5–2.7):
 *   multipart: file (the backup) + password? + datasets? (csv) + conflict
 *   (skip|overwrite, default skip)
 * or JSON: { name, password?, datasets?, conflict? } (from the store).
 *
 * Order enforced by the lib: validate → dependency gate → disk gate →
 * PRE-RESTORE SAFETY BACKUP (never encrypted — it is the recovery
 * path) → per-dataset transactional apply → files → per-dataset report.
 * ADMIN ONLY + audit-logged.
 */
export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  let bytes: Buffer | null = null
  let password = ''
  let datasets: string[] | undefined
  let conflict: 'skip' | 'overwrite' = 'skip'
  const ctype = req.headers.get('content-type') || ''
  try {
    if (ctype.includes('multipart/form-data')) {
      const form = await req.formData()
      const f = form.get('file')
      if (f instanceof File) bytes = Buffer.from(await f.arrayBuffer())
      password = String(form.get('password') || '')
      const ds = String(form.get('datasets') || '').trim()
      if (ds) datasets = ds.split(',').map((s) => s.trim()).filter(Boolean)
      conflict = String(form.get('conflict') || '') === 'overwrite' ? 'overwrite' : 'skip'
    } else {
      const b = (await req.json()) as {
        name?: string; password?: string; datasets?: string[]; conflict?: string
      }
      password = b.password ?? ''
      if (b.datasets) datasets = b.datasets
      conflict = b.conflict === 'overwrite' ? 'overwrite' : 'skip'
      if (b.name) bytes = await readBackup(b.name)
    }
  } catch {
    return NextResponse.json({ ok: false, error: 'درخواست نامعتبر است' }, { status: 400 })
  }
  if (!bytes) return NextResponse.json({ ok: false, error: 'فایل بکاپ دریافت نشد' }, { status: 400 })

  const result = await restoreBackup({
    file: bytes,
    password: password || undefined,
    datasets,
    conflict,
    // the pre-restore safety backup — FULL, unencrypted, before ANY change
    safetyBackup: async () => {
      const r = await createBackup({ outDir: await backupDir() })
      return { name: r.name, ok: r.ok, error: r.error }
    },
  })

  await writeAudit({
    action: result.ok ? 'backup.restore' : 'backup.restore.refused',
    targetType: 'Backup',
    targetId: null,
    detail: result.ok
      ? `بازگردانی (${conflict === 'overwrite' ? 'بازنویسی' : 'ادغام ایمن'}): ${
          Object.entries(result.datasets).map(([k, v]) => `${k}=${v.inserted}/${v.replaced}/${v.skipped}`).join(' ')
        } · فایل‌ها: ${result.files.copied}`
      : `رد شد: ${result.error}`,
    outcome: result.ok ? 'success' : 'failure',
  })
  if (!result.ok) {
    return NextResponse.json({ ...result }, { status: 422 })
  }
  return NextResponse.json(result)
}
