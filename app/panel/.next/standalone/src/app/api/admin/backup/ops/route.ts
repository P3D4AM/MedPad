import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { setSchedule, setBackupDir, moveBackupOut, importExternal, pruneByRetention, scheduleTick } from '@/lib/backup/store'
import { writeAudit } from '@/lib/audit'

/**
 * POST /api/admin/backup/ops — the backup-management operations:
 *   { op: 'schedule', enabled?, hour?, retention? }
 *   { op: 'set-dir', dir }
 *   { op: 'move-out', name, destDir }
 *   { op: 'import-external', path, password? }
 *   { op: 'prune' }
 *   { op: 'tick' }  — run the auto-backup check NOW (test/admin trigger)
 * ADMIN ONLY + audit-logged.
 */
export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const b = (await req.json().catch(() => null)) as {
    op?: string
    enabled?: boolean
    hour?: number
    retention?: number
    dir?: string
    name?: string
    destDir?: string
    path?: string
    /** dev.11 — encrypted backups import into the store with their password
     *  (never logged; the audit row carries only the outcome). */
    password?: string
  } | null
  switch (b?.op) {
    case 'schedule': {
      const schedule = await setSchedule({
        enabled: b.enabled, hour: b.hour, retention: b.retention,
      })
      await writeAudit({
        action: 'backup.schedule',
        detail: `زمان‌بندی بکاپ خودکار: ${schedule.enabled ? 'روشن' : 'خاموش'} · ساعت ${schedule.hour} · نگهداری ${schedule.retention}`,
      })
      return NextResponse.json({ ok: true, schedule })
    }
    case 'set-dir': {
      const r = await setBackupDir(b.dir ?? '')
      await writeAudit({
        action: 'backup.setdir',
        detail: r.ok ? `مسیر بکاپ: ${b.dir}` : `خطا در تنظیم مسیر: ${r.error}`,
        outcome: r.ok ? 'success' : 'failure',
      })
      return NextResponse.json(r, { status: r.ok ? 200 : 400 })
    }
    case 'move-out': {
      if (!b.name || !b.destDir) return NextResponse.json({ ok: false, error: 'پارامتر ناقص' }, { status: 400 })
      const r = await moveBackupOut(b.name, b.destDir)
      await writeAudit({ action: 'backup.moveout', detail: `انتقال ${b.name} به ${b.destDir}: ${r.ok ? 'ok' : r.error}` })
      return NextResponse.json(r, { status: r.ok ? 200 : 400 })
    }
    case 'import-external': {
      if (!b.path) return NextResponse.json({ ok: false, error: 'مسیر فایل لازم است' }, { status: 400 })
      const r = await importExternal(b.path, b.password ?? '')
      await writeAudit({
        action: 'backup.import',
        detail: r.ok ? `درج بکاپ خارجی ${r.name}` : `خطا: ${r.error}`,
        outcome: r.ok ? 'success' : 'failure',
      })
      return NextResponse.json(r, { status: r.ok ? 200 : 400 })
    }
    case 'prune': {
      const n = await pruneByRetention(parseInt(String(b.retention ?? '0'), 10) || 14)
      return NextResponse.json({ ok: true, pruned: n })
    }
    case 'tick': {
      const r = await scheduleTick('manual')
      return NextResponse.json({ ok: true, ...r })
    }
    default:
      return NextResponse.json({ ok: false, error: 'عملیات نامعتبر است' }, { status: 400 })
  }
}
