import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { getHolooConfig, sanitizeHolooConfig, saveHolooConfig } from '@/lib/holoo-config'

/**
 * Holoo integration (phase 1) — connection settings.
 *   GET /api/admin/holoo/settings → sanitized config (hasPassword, NEVER the value)
 *   PUT /api/admin/holoo/settings → validate + persist {enabled, baseUrl,
 *        dbname, username, password (write-only, empty = keep), syncIntervalMin}
 * Admin-session only; every change is audited (without secrets);
 * credential changes drop the cached login token.
 */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const cfg = await getHolooConfig()
  return NextResponse.json({ ok: true, settings: sanitizeHolooConfig(cfg) })
}

export async function PUT(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  let body: Record<string, unknown>
  try {
    body = (await req.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ ok: false, error: 'bad-json' }, { status: 400 })
  }
  try {
    const cfg = await saveHolooConfig(body)
    // audit WITHOUT the password (only the fact that it changed)
    const passwordChanged =
      body.password !== undefined && body.password !== null && body.password !== ''
    await writeAudit({
      action: 'holoo.settings.update',
      targetType: 'holoo',
      detail: `تنظیمات هلو ذخیره شد (baseUrl=${cfg.baseUrl ? 'تنظیم‌شده' : 'خالی'}، dbname=${cfg.dbname || '—'}، interval=${cfg.syncIntervalMin}دق، enabled=${cfg.enabled ? 'روشن' : 'خاموش'}، افزایشی=${cfg.incrementalEnabled ? 'روشن' : 'خاموش'} (همپوشانی ${cfg.overlapDays} روز، آشتی‌سازی ${cfg.reconcileDays} روز)${passwordChanged ? '، رمز تغییر کرد' : ''})`,
    })
    return NextResponse.json({ ok: true, settings: sanitizeHolooConfig(cfg) })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : 'خطای ناشناخته' }, { status: 400 })
  }
}
