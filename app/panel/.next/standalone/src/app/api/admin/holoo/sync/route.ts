import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { getHolooConfig, isConfigured } from '@/lib/holoo-config'
import { isSyncRunning, runHolooSync } from '@/lib/holoo-sync'

/**
 * Holoo integration (phase 1) — manual sync trigger (POST).
 *
 * Runs EVEN WHEN the scheduler switch is off (first-time setup flow:
 * test → save → «سینک دستی»), but still requires complete credentials.
 * The run itself is fire-and-forget: this answers {started:true} and the
 * panel (and the audit test) follow progress via /api/admin/holoo/status
 * — a long initial sync must never hold an HTTP request open.
 *
 * Phase 15.6 (Task 80) — POST ?kind=incremental triggers the SAME
 * incremental path the scheduler uses (checkpointed windows, changed-only
 * payments). It exists so the owner (and the audit suite) can exercise the
 * incremental code path deterministically — without waiting for the
 * scheduler tick. Default (no query) stays the full manual run.
 */
export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const cfg = await getHolooConfig()
  if (!isConfigured(cfg)) {
    return NextResponse.json(
      { ok: false, error: 'تنظیمات اتصال هلو کامل نیست — ابتدا آدرس، پایگاه داده، کاربر و رمز را ذخیره کنید' },
      { status: 400 },
    )
  }
  const wantIncremental = new URL(req.url).searchParams.get('kind') === 'incremental'
  // ── Phase 14 (Task 72): this check sits AFTER every await and is ATOMIC
  // with the fire-and-forget below — there is NO await between the check
  // and the call, and runHolooSync claims the guard SYNCHRONOUSLY at its
  // entry. Two concurrent manual requests can therefore never both start
  // a run: the loser transparently receives this 409 busy answer.
  if (isSyncRunning()) {
    return NextResponse.json({ ok: false, error: 'یک اجرای سینک هم‌اکنون در جریان است — وضعیت را از همین صفحه دنبال کنید' }, { status: 409 })
  }
  // fire-and-forget: the promise resolves into the HolooSyncLog row
  void runHolooSync(wantIncremental ? 'incremental' : 'manual').catch(() => {})
  // audited only when a run really fired (never blocks nor fails the start)
  void writeAudit({
    action: wantIncremental ? 'holoo.sync.incremental' : 'holoo.sync.manual',
    targetType: 'holoo',
    detail: wantIncremental ? 'سینک افزایشی هلو آغاز شد' : 'سینک دستی هلو آغاز شد',
  }).catch(() => {})
  return NextResponse.json({ ok: true, started: true, kind: wantIncremental ? 'incremental' : 'manual' })
}
