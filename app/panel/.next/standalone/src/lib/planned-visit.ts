import { db } from '@/lib/db'

/**
 * phase 2 / task 1 — planned field visits: shared constants + server-side
 * validation. Every write path (create / edit / cancel / reschedule) and the
 * automatic check-in linkage goes through this module so the rules exist in
 * exactly ONE place — the API routes stay thin and cannot drift apart.
 *
 * STATUS MODEL (fixed, validated — no free-text):
 *   scheduled        the plan is on the calendar
 *   needs_reschedule admin marked it as needing a new time (not done, not lost)
 *   done             a REAL visit was linked by the server on check-in.
 *                    Only the server sets 'done' — an admin can never
 *                    hand-mark a plan done, so the done-count always equals
 *                    real, linked visits (the whole point of the feature).
 *   cancelled        terminal; never counted as done.
 *
 * RESCHEDULE = the SAME row gets a new scheduledAt (identity + future visit
 * link survive); CANCEL = terminal state. A rescheduled or cancelled plan is
 * therefore never mistaken for a completed visit.
 */

export const PLAN_STATUSES = ['scheduled', 'done', 'cancelled', 'needs_reschedule'] as const
export const PLAN_PRIORITIES = ['low', 'normal', 'high'] as const
export type PlanStatus = (typeof PLAN_STATUSES)[number]
export type PlanPriority = (typeof PLAN_PRIORITIES)[number]

/** Statuses an admin may still act on (edit / cancel / reschedule). */
export const PLAN_OPEN_STATUSES: PlanStatus[] = ['scheduled', 'needs_reschedule']

/** The only transitions an admin may request through PUT {status}. */
export const PLAN_PUT_STATUSES: PlanStatus[] = ['scheduled', 'needs_reschedule']

export const PLAN_DEFAULT_DURATION_MIN = 30
export const PLAN_MIN_DURATION_MIN = 5
export const PLAN_MAX_DURATION_MIN = 480
export const PLAN_NOTE_MAX = 1000

/** scheduledAt sanity window: plans may be backfilled up to 365 days into the
 *  past and created up to 730 days ahead. Anything outside is rejected as a
 *  likely input error ( protects the day-view grouping from garbage dates). */
export const PLAN_PAST_MS = 365 * 24 * 3600 * 1000
export const PLAN_FUTURE_MS = 730 * 24 * 3600 * 1000

/** List hard cap — protects the panel from unbounded responses; a real
 *  deployment never approaches this for a day/range view. */
export const PLAN_LIST_LIMIT = 500

export interface PlanWriteInput {
  employeeId?: string
  customerId?: string
  scheduledAt?: string
  durationMin?: number
  priority?: string
  note?: string | null
}

export interface ValidatedPlanFields {
  employeeId: string
  customerId: string
  scheduledAt: Date
  durationMin: number
  priority: PlanPriority
  note: string | null
}

/** Parse + range-check an ISO 8601 timestamp. Returns null when invalid. */
export function parsePlanDate(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const d = new Date(raw.trim())
  if (isNaN(d.getTime())) return null
  return d
}

/** Validate a plan payload fragment. Returns { error } (Persian, ready for
 *  the API response) or { fields } with ONLY the keys that were provided. */
export async function validatePlanInput(
  body: PlanWriteInput | null,
  opts: { requireAll: boolean },
): Promise<{ error?: string; fields?: Partial<ValidatedPlanFields> }> {
  const f: Partial<ValidatedPlanFields> = {}

  if (body?.employeeId !== undefined || opts.requireAll) {
    const id = String(body?.employeeId ?? '')
    if (!id) return { error: 'کارمند انتخاب نشده است' }
    const emp = await db.employee.findUnique({ where: { id }, select: { id: true, active: true, name: true } })
    if (!emp) return { error: 'کارمند پیدا نشد' }
    if (!emp.active) return { error: 'این کارمند غیرفعال است — ابتدا او را فعال کنید' }
    f.employeeId = emp.id
  }

  if (body?.customerId !== undefined || opts.requireAll) {
    const id = String(body?.customerId ?? '')
    if (!id) return { error: 'مشتری انتخاب نشده است' }
    const cust = await db.customer.findUnique({ where: { id }, select: { id: true, name: true } })
    if (!cust) return { error: 'مشتری پیدا نشد' }
    f.customerId = cust.id
  }

  if (body?.scheduledAt !== undefined || opts.requireAll) {
    const d = parsePlanDate(body?.scheduledAt)
    if (!d) return { error: 'تاریخ و ساعت برنامه نامعتبر است (ISO 8601)' }
    const now = Date.now()
    if (d.getTime() < now - PLAN_PAST_MS) return { error: 'تاریخ برنامه بیش از یک سال در گذشته است' }
    if (d.getTime() > now + PLAN_FUTURE_MS) return { error: 'تاریخ برنامه بیش از دو سال در آینده است' }
    f.scheduledAt = d
  }

  if (body?.durationMin !== undefined) {
    const n = Number(body.durationMin)
    if (!Number.isFinite(n) || Math.trunc(n) !== n || n < PLAN_MIN_DURATION_MIN || n > PLAN_MAX_DURATION_MIN) {
      return { error: `مدت بازدید باید عددی صحیح بین ${PLAN_MIN_DURATION_MIN} و ${PLAN_MAX_DURATION_MIN} دقیقه باشد` }
    }
    f.durationMin = n
  } else if (opts.requireAll) {
    f.durationMin = PLAN_DEFAULT_DURATION_MIN
  }

  if (body?.priority !== undefined) {
    if (!PLAN_PRIORITIES.includes(body.priority as PlanPriority)) {
      return { error: 'اولویت باید یکی از مقادیر کم / معمولی / مهم باشد' }
    }
    f.priority = body.priority as PlanPriority
  } else if (opts.requireAll) {
    f.priority = 'normal'
  }

  if (body?.note !== undefined) {
    const note = typeof body.note === 'string' ? body.note.trim() : ''
    if (note.length > PLAN_NOTE_MAX) {
      return { error: `توضیحات حداکثر می‌تواند ${PLAN_NOTE_MAX} نویسه باشد` }
    }
    f.note = note || null
  }

  return { fields: f }
}

/** True when an existing 'scheduled' plan already covers the exact same
 *  employee + customer + timestamp (double-click / duplicate submit guard). */
export async function isDuplicatePlan(
  employeeId: string,
  customerId: string,
  scheduledAt: Date,
  excludeId?: string,
): Promise<boolean> {
  const dup = await db.plannedVisit.findFirst({
    where: {
      employeeId,
      customerId,
      scheduledAt,
      status: 'scheduled',
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true },
  })
  return !!dup
}

/** Server-local-day range [start, end) around a moment. Day grouping follows
 *  the SERVER's local timezone — the same clock MedPad already trusts for the
 *  clientAt health window and every timestamp it stores. */
export function localDayRange(at: Date): { start: Date; end: Date } {
  const start = new Date(at)
  start.setHours(0, 0, 0, 0)
  const end = new Date(start)
  end.setDate(end.getDate() + 1)
  return { start, end }
}

/** Parse a YYYY-MM-DD string into a server-local day range. Null when the
 *  string is not a real calendar date. */
export function parseDayParam(raw: string | null): { start: Date; end: Date } | null {
  if (!raw) return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null
  const [y, m, d] = raw.split('-').map(Number)
  const start = new Date(y, m - 1, d, 0, 0, 0, 0)
  // reject e.g. 2026-02-31 (Date auto-rolls it)
  if (start.getFullYear() !== y || start.getMonth() !== m - 1 || start.getDate() !== d) return null
  const end = new Date(start)
  end.setDate(end.getDate() + 1)
  return { start, end }
}

/** Prisma select shared by list + detail so responses stay uniform. */
export const PLAN_SELECT = {
  id: true,
  employeeId: true,
  customerId: true,
  scheduledAt: true,
  durationMin: true,
  priority: true,
  status: true,
  note: true,
  visitId: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
  employee: { select: { id: true, name: true, username: true, active: true } },
  customer: { select: { id: true, name: true, type: true } },
  visit: { select: { id: true, startAt: true, endAt: true, open: true, deviationMin: true } },
} as const

/** Server-local "YYYY-MM-DDTHH:mm" mirror of scheduledAt — the exact format a
 *  <input type="datetime-local"> expects and the exact format the server
 *  parses back. Returning it precomputed keeps the BROWSER entirely out of
 *  timezone arithmetic (the panel may run on a machine with a different
 *  timezone than the server; plan times are defined in SERVER-local time,
 *  consistent with the day grouping and the clientAt policy). */
export function withScheduledAtLocal<T extends { scheduledAt: Date }>(plan: T): T & { scheduledAtLocal: string } {
  const p = (n: number) => String(n).padStart(2, '0')
  const d = plan.scheduledAt
  return {
    ...plan,
    scheduledAtLocal: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`,
  }
}

/** Server-local "YYYY-MM-DD" of a moment (the API's canonical day key). */
export function localDayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
