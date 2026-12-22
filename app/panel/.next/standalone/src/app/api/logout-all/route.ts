import { NextResponse } from 'next/server'
import { ADMIN_COOKIE, isAdmin, setConfig } from '@/lib/auth'

/**
 * phase 1 / task 2 (G-5): log out ALL administrator sessions.
 *
 * Requires a valid admin session (identity + role + session validity are
 * verified server-side by isAdmin()). Unauthenticated or non-admin callers
 * get 401 — nobody can force the administrator out from outside.
 *
 * Single-session architecture: Config.adminSession holds THE one valid
 * admin token, so "all sessions" = clearing that slot. The endpoint is
 * kept separate from /api/logout (scope: 'current') so the two operations
 * have clearly defined, independently testable scopes and the distinction
 * survives a future multi-session/multi-admin extension unchanged.
 * No untrusted request parameter can select another administrator's
 * identity or session — the target is always the caller's own session
 * storage.
 */
export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  await setConfig('adminSession', '')
  const res = NextResponse.json({ ok: true, scope: 'all' })
  res.cookies.set(ADMIN_COOKIE, '', { httpOnly: true, path: '/', maxAge: 0 })
  return res
}
