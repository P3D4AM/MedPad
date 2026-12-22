import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { getHolooConfig, sanitizeHolooConfig } from '@/lib/holoo-config'
import { holooSyncState } from '@/lib/holoo-sync'

/**
 * Holoo integration (phase 1) — full sync status (GET).
 * Sanitized settings + scheduler state + counts + the last 10 sync logs
 * (with their SAFE error strings). No secrets, ever.
 */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const cfg = await getHolooConfig()
  const state = await holooSyncState(cfg)
  return NextResponse.json({
    ok: true,
    settings: sanitizeHolooConfig(cfg),
    sync: state,
  })
}
