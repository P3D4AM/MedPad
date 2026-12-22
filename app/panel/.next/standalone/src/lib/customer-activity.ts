import { db } from '@/lib/db'
import { isAdmin, appEmployee } from '@/lib/auth'

/**
 * Customer activity (mission part 3, v1.9.16-dev.11) — the shared
 * permission resolver for the customer notes + gallery images.
 *
 * The standing MedPad access model (G-1/G-4):
 *  * ADMIN (panel session) — full access: create/edit/delete + view on
 *    every customer's notes and images.
 *  * EMPLOYEE (app token, X-Medpad-Token / ?token=) — only customers
 *    CURRENTLY ASSIGNED to them; creation allowed (authorType='employee'),
 *    edit/delete of THEIR OWN records only.
 *  * anyone else — 401.
 *
 * One resolver for every activity route — no per-route logic drift.
 */

export interface ActivityActor {
  kind: 'admin' | 'employee'
  id?: string // employee id
  name: string
}

/** Who is calling? admin session → admin; app token → employee; else null. */
export async function activityActor(req: Request): Promise<ActivityActor | null> {
  if (await isAdmin()) return { kind: 'admin', name: 'مدیر' }
  const emp = await appEmployee(req)
  if (emp) return { kind: 'employee', id: emp.id, name: emp.name }
  return null
}

/** May this actor see/act on this customer's activity? Admin always;
 *  employee only while an Assignment row exists (the G-1 policy). */
export async function activityAccessAllowed(
  actor: ActivityActor,
  customerId: string,
): Promise<boolean> {
  if (actor.kind === 'admin') return true
  const a = await db.assignment.findFirst({
    where: { employeeId: actor.id, customerId },
    select: { id: true },
  })
  return !!a
}

export const ACTIVITY_VERSION = 'dev11-activity-1'
