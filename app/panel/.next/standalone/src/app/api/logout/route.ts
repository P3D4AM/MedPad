import { NextResponse } from 'next/server'
import { ADMIN_COOKIE, isAdmin, setConfig } from '@/lib/auth'

/**
 * phase 1 / task 2 (G-5): admin logout REQUIRES a valid admin session.
 *
 * Before this change POST /api/logout had no authentication at all — anyone
 * on the network could clear Config.adminSession and force the admin out
 * (a nuisance-level CSRF-adjacent abuse; SameSite=lax already blunted
 * cross-site browsers, but the endpoint itself was unauthenticated).
 *
 * Scope of THIS endpoint: log out the CURRENT administrator session.
 * The request body is intentionally ignored — a caller can never select
 * another identity or session through untrusted parameters.
 *
 * Note on the architecture: the panel has ONE admin account with ONE
 * session slot (Config.adminSession) — a new login replaces the previous
 * token. "Logout all sessions" therefore shares the same storage slot and
 * is exposed as a SEPARATE endpoint (/api/logout-all) with an explicit
 * scope, so the two operations stay independently testable and the
 * distinction survives any future multi-session extension.
 */
export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  await setConfig('adminSession', '')
  const res = NextResponse.json({ ok: true, scope: 'current' })
  res.cookies.set(ADMIN_COOKIE, '', { httpOnly: true, path: '/', maxAge: 0 })
  return res
}
