import { db } from '@/lib/db'
import { PLAN_PRIORITIES, PLAN_DEFAULT_DURATION_MIN, PLAN_MIN_DURATION_MIN, PLAN_MAX_DURATION_MIN, PLAN_NOTE_MAX, PLAN_PAST_MS, PLAN_FUTURE_MS, parsePlanDate, type PlanPriority } from './planned-visit'

/**
 * Phase 19 (v1.9.16-dev.14) — GROUP planning: the shared server-side
 * rules + DDL of the group layer. Lives in ONE module (the same pattern
 * as planned-visit.ts) so the bulk API, the groups API and the boot
 * migration cannot drift apart.
 *
 * MODEL:
 *   PlannedVisitGroup       one row per bulk operation (title, employee,
 *                           scheduledAt, durationMin, priority, note)
 *   PlannedVisitGroupItem   the RELATION TABLE — one row per (group,
 *                           customer): which plan was materialized for
 *                           that customer (plannedVisitId) and why, when
 *                           nothing was (status/errorReason).
 *
 * MIGRATION SAFETY (mission: reversible):
 *  * the UP DDL is purely ADDITIVE (two new tables + indexes, IF NOT
 *    EXISTS) — no existing table, column or row is touched;
 *  * the documented DOWN path (PLAN_GROUP_DOWN_DDL) drops the two tables
 *    — the materialized PlannedVisit rows are ordinary plans and survive
 *    as exactly what single-customer planning would have produced;
 *  * the FK to Customer is RESTRICT (a customer with group items is
 *    never silently deleted — the delete endpoint already 409s), the FK
 *    to the group CASCADEs (deleting a group removes only its items).
 */

export const PLAN_GROUP_TITLE_MAX = 120
export const PLAN_GROUP_MAX_CUSTOMERS = 200
export const PLAN_GROUP_LIST_LIMIT = 100

export const PLAN_GROUP_ITEM_STATUSES = ['created', 'skipped_duplicate'] as const
export type PlanGroupItemStatus = (typeof PLAN_GROUP_ITEM_STATUSES)[number]

/** The UP path — boot-idempotent, byte-compatible with the Prisma schema
 * (the same columns/constraints/indexes `prisma db push` generates).
 * PLANNED_VISIT_GROUP_ITEM_UNIQUE_DDL is separate (the established
 * single-statement-per-DDL pattern) — the UNIQUE index on the plan link. */
export const PLANNED_VISIT_GROUP_DDL = `CREATE TABLE IF NOT EXISTS "PlannedVisitGroup" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "title" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "scheduledAt" DATETIME NOT NULL,
  "durationMin" INTEGER NOT NULL DEFAULT 30,
  "priority" TEXT NOT NULL DEFAULT 'normal',
  "note" TEXT,
  "createdById" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlannedVisitGroup_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
)`
export const PLANNED_VISIT_GROUP_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "PlannedVisitGroup_employeeId_idx" ON "PlannedVisitGroup"("employeeId")'
export const PLANNED_VISIT_GROUP_ITEM_DDL = `CREATE TABLE IF NOT EXISTS "PlannedVisitGroupItem" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "groupId" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "plannedVisitId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'created',
  "errorReason" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlannedVisitGroupItem_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "PlannedVisitGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PlannedVisitGroupItem_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
)`
export const PLANNED_VISIT_GROUP_ITEM_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "PlannedVisitGroupItem_groupId_idx" ON "PlannedVisitGroupItem"("groupId")'
export const PLANNED_VISIT_GROUP_ITEM_CUSTOMER_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "PlannedVisitGroupItem_customerId_idx" ON "PlannedVisitGroupItem"("customerId")'
export const PLANNED_VISIT_GROUP_ITEM_UNIQUE_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "PlannedVisitGroupItem_plannedVisitId_key" ON "PlannedVisitGroupItem"("plannedVisitId")'

/** The REVERSIBLE path (documented, never auto-run): dropping the two
 * tables restores the exact pre-Phase-19 schema. The materialized
 * PlannedVisit rows stay — they ARE ordinary plans. An admin who wants
 * them gone cancels the group first (the DELETE endpoint cancels the
 * group's still-open plans) or removes them one by one in the plans tab. */
export const PLAN_GROUP_DOWN_DDL = [
  'DROP TABLE IF EXISTS "PlannedVisitGroupItem"',
  'DROP TABLE IF EXISTS "PlannedVisitGroup"',
] as const

export interface PlanGroupWriteInput {
  title?: string
  employeeId?: string
  customerIds?: unknown
  scheduledAt?: string
  durationMin?: number
  priority?: string
  note?: string | null
}

export interface ValidatedPlanGroupFields {
  title: string
  employeeId: string
  customerIds: string[]
  scheduledAt: Date
  durationMin: number
  priority: PlanPriority
  note: string | null
}

/** Validate the group payload (the same rules as a single plan + the
 * group-specific ones). Returns { error } (Persian, API-ready) or
 * { fields }. Duplicated customer ids are deduped server-side. */
export async function validatePlanGroupInput(
  body: PlanGroupWriteInput | null,
): Promise<{ error?: string; fields?: ValidatedPlanGroupFields }> {
  if (!body || typeof body !== 'object') return { error: 'درخواست نامعتبر است' }

  const title = typeof body.title === 'string' ? body.title.trim() : ''
  if (!title) return { error: 'عنوان برنامه‌ریزی گروهی الزامی است' }
  if (title.length > PLAN_GROUP_TITLE_MAX) {
    return { error: `عنوان حداکثر می‌تواند ${PLAN_GROUP_TITLE_MAX} نویسه باشد` }
  }

  if (!Array.isArray(body.customerIds) || body.customerIds.length === 0) {
    return { error: 'حداقل یک مشتری انتخاب کنید' }
  }
  const rawIds = body.customerIds.map((v) => (typeof v === 'string' ? v.trim() : ''))
  if (rawIds.some((id) => !id)) return { error: 'شناسهٔ مشتری نامعتبر است' }
  const customerIds = [...new Set(rawIds)]
  if (customerIds.length > PLAN_GROUP_MAX_CUSTOMERS) {
    return { error: `هر برنامه‌ریزی گروهی حداکثر ${PLAN_GROUP_MAX_CUSTOMERS} مشتری می‌تواند داشته باشد` }
  }

  const n = await db.customer.count({ where: { id: { in: customerIds } } })
  if (n !== customerIds.length) return { error: 'یک یا چند مشتری پیدا نشد' }

  const id = String(body.employeeId ?? '')
  if (!id) return { error: 'کارمند انتخاب نشده است' }
  const emp = await db.employee.findUnique({ where: { id }, select: { id: true, active: true } })
  if (!emp) return { error: 'کارمند پیدا نشد' }
  if (!emp.active) return { error: 'این کارمند غیرفعال است — ابتدا او را فعال کنید' }

  const d = parsePlanDate(body.scheduledAt)
  if (!d) return { error: 'تاریخ و ساعت برنامه نامعتبر است (ISO 8601)' }
  const now = Date.now()
  if (d.getTime() < now - PLAN_PAST_MS) return { error: 'تاریخ برنامه بیش از یک سال در گذشته است' }
  if (d.getTime() > now + PLAN_FUTURE_MS) return { error: 'تاریخ برنامه بیش از دو سال در آینده است' }

  let durationMin = PLAN_DEFAULT_DURATION_MIN
  if (body.durationMin !== undefined) {
    const dv = Number(body.durationMin)
    if (!Number.isFinite(dv) || Math.trunc(dv) !== dv || dv < PLAN_MIN_DURATION_MIN || dv > PLAN_MAX_DURATION_MIN) {
      return { error: `مدت بازدید باید عددی صحیح بین ${PLAN_MIN_DURATION_MIN} و ${PLAN_MAX_DURATION_MIN} دقیقه باشد` }
    }
    durationMin = dv
  }

  let priority: PlanPriority = 'normal'
  if (body.priority !== undefined) {
    if (!PLAN_PRIORITIES.includes(body.priority as PlanPriority)) {
      return { error: 'اولویت باید یکی از مقادیر کم / معمولی / مهم باشد' }
    }
    priority = body.priority as PlanPriority
  }

  let note: string | null = null
  if (body.note !== undefined) {
    const nv = typeof body.note === 'string' ? body.note.trim() : ''
    if (nv.length > PLAN_NOTE_MAX) return { error: `توضیحات حداکثر می‌تواند ${PLAN_NOTE_MAX} نویسه باشد` }
    note = nv || null
  }

  return {
    fields: { title, employeeId: emp.id, customerIds, scheduledAt: d, durationMin, priority, note },
  }
}

/** Prisma select shared by the group list/detail so responses stay uniform. */
export const PLAN_GROUP_SELECT = {
  id: true,
  title: true,
  employeeId: true,
  scheduledAt: true,
  durationMin: true,
  priority: true,
  note: true,
  createdById: true,
  createdAt: true,
  employee: { select: { id: true, name: true, username: true, active: true } },
  items: {
    select: {
      id: true,
      customerId: true,
      plannedVisitId: true,
      status: true,
      errorReason: true,
      customer: { select: { id: true, name: true, type: true } },
    },
    orderBy: { createdAt: 'asc' as const },
  },
} as const

/** The per-group progress stats (one grouped query — no N+1). */
export interface PlanGroupStats {
  total: number
  created: number
  skipped: number
  plansDone: number
  plansCancelled: number
  plansOpen: number
}
