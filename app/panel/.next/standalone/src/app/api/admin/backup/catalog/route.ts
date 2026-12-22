import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { BACKUP_DATASETS, datasetCounts } from '@/lib/backup/catalog'
import { scheduleState, backupDir } from '@/lib/backup/store'
import { freeDiskBytes } from '@/lib/backup/restore'

/**
 * GET /api/admin/backup/catalog — the dataset catalog with LIVE row
 * counts (approximate sizes), the schedule state, the storage dir and
 * the free disk space. ADMIN ONLY (the whole backup system is).
 */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const keys = BACKUP_DATASETS.map((d) => d.key)
  const [counts, schedule, dir, free] = await Promise.all([
    datasetCounts(keys),
    scheduleState(),
    backupDir(),
    freeDiskBytes(),
  ])
  return NextResponse.json({
    ok: true,
    datasets: BACKUP_DATASETS.map((d) => ({
      key: d.key, label: d.label, desc: d.desc,
      depends: d.depends ?? [],
      tables: d.tables,
      hasFiles: (d.files ?? []).length > 0,
      rows: counts[d.key] ?? 0,
    })),
    schedule,
    dir,
    freeBytes: free,
    excludedByDesign: [
      'توکن‌های نشست (AppToken)', 'اعلان‌های در انتظار دستگاه‌ها',
      'اشتراک‌های Push مرورگر', 'ردیابی لحظه‌ای موقعیت (LocationPing/TrackStatus)',
    ],
  })
}
