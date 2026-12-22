import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { inspectBackup } from '@/lib/backup/restore'
import { readBackup } from '@/lib/backup/store'
import { BACKUP_DATASETS } from '@/lib/backup/catalog'

/**
 * POST /api/admin/backup/inspect — validate + describe a backup BEFORE
 * any restore decision. Accepts multipart (a just-uploaded file) with an
 * optional password, or JSON { name, password } for a file already in
 * the store. ADMIN ONLY. NOTHING is modified.
 */
export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  let bytes: Buffer | null = null
  let password = ''
  const ctype = req.headers.get('content-type') || ''
  try {
    if (ctype.includes('multipart/form-data')) {
      const form = await req.formData()
      const f = form.get('file')
      if (f instanceof File) bytes = Buffer.from(await f.arrayBuffer())
      password = String(form.get('password') || '')
    } else {
      const b = (await req.json()) as { name?: string; password?: string }
      password = b.password ?? ''
      if (b.name) bytes = await readBackup(b.name)
    }
  } catch {
    return NextResponse.json({ ok: false, error: 'درخواست نامعتبر است' }, { status: 400 })
  }
  if (!bytes) return NextResponse.json({ ok: false, error: 'فایلی دریافت نشد' }, { status: 400 })
  const insp = await inspectBackup(bytes, password || undefined)
  if (!insp.ok) {
    return NextResponse.json({ ok: false, error: insp.error, warnings: insp.warnings }, { status: 422 })
  }
  // dataset metadata for the restore UI (labels + carried rows)
  const carried = (insp.datasets ?? []).map((k) => {
    const def = BACKUP_DATASETS.find((d) => d.key === k)
    return {
      key: k,
      label: def?.label ?? k,
      rows: insp.rows?.[k] ?? 0,
      depends: def?.depends ?? [],
      hasFiles: !!(def?.files?.length) || k === 'media',
    }
  })
  return NextResponse.json({
    ok: true,
    encrypted: insp.encrypted,
    manifest: insp.manifest,
    datasets: carried,
    warnings: insp.warnings,
  })
}
