import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { listBackups, scheduleState } from '@/lib/backup/store'

/**
 * GET /api/admin/backup/list — the existing backups with health
 * (structure + manifest validated, CRC-checked on read), kind, size and
 * schedule state. ADMIN ONLY.
 */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const [backups, schedule] = await Promise.all([listBackups(), scheduleState()])
  return NextResponse.json({ ok: true, backups, schedule })
}
