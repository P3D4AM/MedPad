import { db } from '@/lib/db'
import { getConfig } from '@/lib/auth'

/**
 * phase 1 / task 2 (G-3): administrative audit trail.
 *
 * Records WHO (the panel's single admin account — Config.adminUser), WHAT
 * (action), on WHICH target, WHEN and with which outcome. `detail` is a
 * short human-readable summary; it must NEVER contain passwords, token
 * values or other secrets (tests assert this).
 *
 * Audit writes are best-effort by design: a failing audit row must not
 * abort the security operation itself — but the failure is logged loudly
 * to the server console so an operator notices.
 */

export interface AuditInput {
  action: string
  /** package 6: by default the actor is the panel's admin account; the
   *  app-side assignment-request creation overrides this with the acting
   *  employee (actorType='employee', actorId=employee id — the schema's
   *  actorType column anticipated non-admin actors). */
  actorType?: 'admin' | 'employee'
  actorId?: string
  targetType?: string
  /** null = the action has no single target row (bulk operations).
   *  The DB column is nullable and writeAudit maps undefined the same
   *  way (`?? null`) — Phase 13 typing fix, no runtime change. */
  targetId?: string | null
  detail?: string
  outcome?: 'success' | 'failure'
}

export async function writeAudit(input: AuditInput): Promise<void> {
  try {
    const actorType = input.actorType ?? 'admin'
    const actorId = input.actorId ?? (await getConfig('adminUser', 'admin'))
    await db.auditLog.create({
      data: {
        actorType,
        actorId,
        action: input.action,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        detail: input.detail ?? null,
        outcome: input.outcome ?? 'success',
      },
    })
  } catch (e) {
    console.error('[medpad][audit] failed to write audit row:', input.action, e)
  }
}
