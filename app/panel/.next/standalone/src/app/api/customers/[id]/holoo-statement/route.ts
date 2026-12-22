import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import {
  getCustomerStatement,
  buildFromFetch,
  kardexMaxCount,
  statementCacheInfo,
} from '@/lib/holoo-kardex-service'
import { jalaliBoundToGregorian, type GregYMD } from '@/lib/holoo-kardex'

/**
 * Phase 15.2 (Task 76) — the admin's LIVE Holoo account statement (کاردکس)
 * for ONE customer: `GET /api/customers/[id]/holoo-statement`.
 *
 * Query params (all optional):
 *   from, to — Jalali date bounds ("1405/09/21", Persian digits tolerated);
 *              inclusive; malformed values are REJECTED with a Persian 400
 *   count    — the Kardex record-count ceiling (1..MAX, default 1600 —
 *              the owner's verified working value); the server NEVER
 *              issues an unbounded full-history request
 *   refresh  — "1" bypasses the request cache and re-reads the live
 *              service (explicit, safe — read-only GETs)
 *
 * Everything is READ-ONLY: the two verified Report endpoints, no writes
 * to Holoo, no writes to MedPad tables, no credentials/tokens in any
 * response (Task 67 rules), admin session required.
 *
 * Honest states, never fabricated numbers:
 *   · customer unlinked / no accounting Sarfasl code → available:false +
 *     the Persian reason (HTTP 200 — a STATE, not an error);
 *   · Holoo fetch failure → HTTP 502 with the classified SAFE error kind;
 *   · GetSarfasl unavailable → statement still served with
 *     anchored=false + an explicit warning (the balance column is
 *     labeled «نسبی», never shown as the account's real مانده).
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const { id } = await ctx.params

  const customer = await db.customer.findUnique({
    where: { id },
    select: { id: true, erpCode: true },
  })
  if (!customer) {
    return NextResponse.json({ ok: false, error: 'پیدا نشد' }, { status: 404 })
  }

  // ── validate the query params (Persian 400s, nothing inferred) ──────
  const u = new URL(req.url)
  const bad = (msg: string) => NextResponse.json({ ok: false, error: msg }, { status: 400 })

  const maxCount = kardexMaxCount()
  let count: number | undefined
  const countRaw = u.searchParams.get('count')
  if (countRaw !== null && countRaw !== '') {
    if (!/^\d+$/.test(countRaw)) return bad('پارامتر count باید عدد صحیح مثبت باشد')
    count = Number(countRaw)
    if (count < 1 || count > maxCount) {
      return bad(`پارامتر count باید بین ۱ تا ${maxCount} باشد`)
    }
  }

  const parseBound = (name: string): GregYMD | null | 'bad' => {
    const v = u.searchParams.get(name)
    if (v === null || v.trim() === '') return null
    const g = jalaliBoundToGregorian(v)
    return g ?? 'bad'
  }
  const from = parseBound('from')
  if (from === 'bad') return bad('پارامتر from باید تاریخ شمسی معتبر به شکل «۱۴۰۵/۰۹/۲۱» باشد')
  const to = parseBound('to')
  if (to === 'bad') return bad('پارامتر to باید تاریخ شمسی معتبر به شکل «۱۴۰۵/۰۹/۲۱» باشد')
  if (from && to) {
    const k = (g: GregYMD) => g.y * 10000 + g.m * 100 + g.d
    if (k(from) > k(to)) return bad('بازهٔ تاریخ نامعتبر است — «از» بعد از «تا» است')
  }

  const refresh = u.searchParams.get('refresh') === '1' || u.searchParams.get('refresh') === 'true'

  // ── the live statement (fetch + cache + single-flight live in the service) ──
  const result = await getCustomerStatement(id, { count, refresh })

  if (result.status === 'not-linked' || result.status === 'no-account-code') {
    return NextResponse.json({
      ok: true,
      available: false,
      reason: result.status,
      reasonFa: result.reasonFa,
    })
  }
  if (result.status === 'error') {
    // classified SAFE error (never credentials) — 502 Bad Gateway semantics
    return NextResponse.json(
      { ok: false, available: false, errorKind: result.errorKind, error: result.errorFa },
      { status: 502 },
    )
  }

  // build the display statement for THIS request's range (pure functions)
  const built = buildFromFetch(result, { from, to })
  const ci = statementCacheInfo(customer.erpCode)
  // per-row ISO display field (the panel's faDate renders Jalali from it)
  const rows = built.rows.map((r) => ({
    code: r.code,
    dateStr: r.dateStr,
    dateIso:
      r.date && r.date.y > 1
        ? new Date(Date.UTC(r.date.y, r.date.m - 1, r.date.d)).toISOString()
        : null,
    bed: r.bed,
    bes: r.bes,
    comment: r.comment,
    balance: r.balance,
  }))

  const warnings: string[] = []
  if (result.sarfaslWarning) warnings.push(result.sarfaslWarning)
  if (built.undatedRows > 0) {
    warnings.push(`${built.undatedRows} ردیف تاریخ قابل‌تجزیه نداشت و در نمای بازه‌ای نمایش داده نمی‌شود`)
  }
  // (No Price-vs-ledger cross-check warning by design: the running
  // balances are DERIVED from the authoritative Price — see
  // holoo-kardex.ts — so they are consistent by construction; a truncated
  // fetch surfaces as the honest openingBalance, never a mismatch.)

  const sourceFa = result.account.source === 'bedSarfasl' ? 'سرفصل بدهکار' : 'سرفصل بستانکار'
  return NextResponse.json({
    ok: true,
    available: true,
    account: {
      code: result.account.accountCode,
      source: result.account.source,
      sourceFa,
      erpCode: result.erpCode,
    },
    balance: result.sarfasl
      ? {
          price: result.sarfasl.price,
          name: result.sarfasl.name,
          fetchedAt: result.fetchedAt,
          sourceFa: 'Report/GetSarfasl (مانده قطعی سرفصل)',
        }
      : null,
    statement: {
      rows,
      // rows are CHRONOLOGICAL (oldest first); the UI reverses for display
      order: 'chronological',
      openingBalance: built.openingBalance,
      anchored: built.anchored,
      fullNet: built.fullNet,
      fullTotals: built.fullTotals,
      rangeTotals: built.rangeTotals,
      receivedCount: built.receivedCount,
      undatedRows: built.undatedRows,
    },
    range: {
      from: from ? `${from.y}/${String(from.m).padStart(2, '0')}/${String(from.d).padStart(2, '0')}` : null,
      to: to ? `${to.y}/${String(to.m).padStart(2, '0')}/${String(to.d).padStart(2, '0')}` : null,
    },
    cache: { hit: result.cacheHit, ageSec: ci.ageSec, ttlSec: ci.ttlSec, refreshed: refresh },
    fetchedAt: result.fetchedAt,
    warnings,
  })
}

export const dynamic = 'force-dynamic'
