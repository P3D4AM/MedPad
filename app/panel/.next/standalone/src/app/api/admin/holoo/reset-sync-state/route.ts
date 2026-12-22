import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { resetHolooSyncState, type HolooSourceKey } from '@/lib/holoo-sync'

/**
 * Phase 15.6 (Task 80) — the AUTHORIZED per-source checkpoint reset
 * (POST /api/admin/holoo/reset-sync-state).
 *
 * Body (JSON, optional): { "source": "customers" | "products" |
 * "invoices" | "payments" } — omit for ALL sources.
 *
 * Effect: the durable incremental-sync state rows (HolooSyncState) are
 * DELETED. The NEXT synchronization run of a reset source performs a FULL
 * fetch again (manual runs always were full; a scheduled run re-reads the
 * whole book once and re-stamps its checkpoint). NO business data
 * (ErpCustomer/ErpProduct/ErpPayment/Purchase) is touched — this is a
 * metadata-only reset; the no-delete policy keeps every stored record.
 *
 * This route is the ONLY code path that ever resets checkpoints — the
 * sync engine and the boot migrations NEVER do (upgrades preserve state).
 * Every call is audited.
 */
const VALID_SOURCES: HolooSourceKey[] = ['customers', 'products', 'invoices', 'payments']

export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  let source: HolooSourceKey | undefined
  try {
    const body = await req.json().catch(() => ({}))
    const raw = (body as { source?: unknown })?.source
    if (raw !== undefined && raw !== null && raw !== '') {
      if (typeof raw !== 'string' || !VALID_SOURCES.includes(raw as HolooSourceKey)) {
        return NextResponse.json(
          {
            ok: false,
            error: 'منبع نامعتبر است — مقادیر مجاز: customers، products، invoices، payments (یا حذف فیلد برای بازنشانی همه)',
          },
          { status: 400 },
        )
      }
      source = raw as HolooSourceKey
    }
  } catch {
    /* empty body = reset all */
  }
  const removed = await resetHolooSyncState(source)
  await writeAudit({
    action: 'holoo.syncstate.reset',
    targetType: 'holoo',
    detail: source
      ? `ایستگاه افزایشی منبع ${source} بازنشانی شد (${removed} ردیف) — اجرای بعدی کامل خواهد بود`
      : `ایستگاه‌های افزایشی همهٔ منابع بازنشانی شد (${removed} ردیف) — اجرای بعدی کامل خواهد بود`,
  }).catch(() => {})
  return NextResponse.json({
    ok: true,
    removed,
    source: source ?? 'all',
    note: source
      ? `ایستگاه افزایشی ${source} بازنشانی شد — اجرای بعدی همان منبع کامل دریافت می‌کند (دادهٔ ذخیره‌شده دست نمی‌خورد)`
      : 'ایستگاه‌های افزایشی همهٔ منابع بازنشانی شد — اجرای بعدی همه‌چیز را کامل دریافت می‌کند (دادهٔ ذخیره‌شده دست نمی‌خورد)',
  })
}
