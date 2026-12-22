import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'

/**
 * package 4 (phase 2 / task 3) — the PANEL's own notifications (the bell).
 *
 * GET /api/panel-notifications
 *   Last 100 admin-facing notifications (check-ins, check-outs,
 *   assignments, plan changes, info) with the unread counts. Persisted in
 *   the DB — a browser refresh or server restart never loses them.
 *   ADMIN-ONLY (server-side session check).
 *
 * package 5 / phase 5-B counters (additive — package-4 consumers keep working):
 *   unread      — unread rows INSIDE the returned 100-row window (the
 *                 package-4 field, semantics unchanged).
 *   totalUnread — unread rows in the WHOLE table (badge truth). Phase 5-A
 *                 PR3 proved the window counter alone understates the
 *                 backlog once >100 rows exist (148 unread -> window said
 *                 100; older unread rows were invisible to every list
 *                 consumer). The bell badge should use totalUnread and
 *                 fall back to unread on pre-5-B bundles; the list must be
 *                 labelled "latest" (آخرین), never "all" (همه).
 */
export async function GET() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const [rows, totalUnread] = await Promise.all([
    db.panelNotification.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
    }),
    db.panelNotification.count({ where: { readAt: null } }),
  ])
  const unread = rows.filter((r) => !r.readAt).length
  return NextResponse.json({ ok: true, notifications: rows, unread, totalUnread })
}
