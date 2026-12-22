import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { getHolooConfig } from '@/lib/holoo-config'
import { holooSyncState } from '@/lib/holoo-sync'

/**
 * Holoo integration (Phase 17, mission §5.4) — the SAFE GetCustPay
 * diagnostics export: GET /api/admin/holoo/paydiag?format=json|csv.
 *
 * Exports EXACTLY the non-sensitive evidence the sync already publishes
 * in the UI: the classification counters (payClasses), the explicit
 * totals (payTotals), the timing statistics (payTiming), the bounded
 * per-request samples (payDiag — sarfasl codes, shapes, key NAMES,
 * counts, timings; NEVER response VALUES, credentials, tokens, or
 * customer-identifying data), and the failed-Sarfasl list — all of the
 * LAST completed/in-flight run's payments section.
 *
 * JSON = the structured object; CSV = one row per stored sample plus
 * header summary rows. Anything that is not already public in the panel
 * UI is not added here — the export is a format convenience, not a new
 * disclosure.
 */
function csvEscape(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v)
  // quote when needed; double the quotes inside (RFC 4180)
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"'
  return s
}

export async function GET(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const format = new URL(req.url).searchParams.get('format') === 'csv' ? 'csv' : 'json'
  const cfg = await getHolooConfig()
  const state = await holooSyncState(cfg)
  const payments = state.lastRun?.sections?.payments ?? null
  if (!payments || (!payments.payClasses && !payments.payDiag)) {
    return NextResponse.json(
      { ok: false, error: 'هنوز گزارش پرداخت (GetCustPay) از سینک هلو ثبت نشده است — پس از یک اجرای سینک دوباره تلاش کنید' },
      { status: 404 },
    )
  }
  const payload = {
    ok: true,
    generatedAt: new Date().toISOString(),
    run: {
      id: state.lastRun?.id,
      kind: state.lastRun?.kind,
      status: state.lastRun?.status,
      startedAt: state.lastRun?.startedAt,
      finishedAt: state.lastRun?.finishedAt,
    },
    payments: {
      status: payments.status,
      note: payments.note ?? null,
      payClasses: payments.payClasses ?? {},
      payTotals: payments.payTotals ?? null,
      payTiming: payments.payTiming ?? null,
      payDiag: payments.payDiag ?? [],
      failedSarfasls: payments.failedSarfasls ?? [],
    },
  }
  if (format === 'csv') {
    const rows: string[] = []
    rows.push('# MedPad GetCustPay diagnostics export (safe: codes/counts/timings only)')
    rows.push('# run,' + csvEscape(payload.run.id) + ',kind,' + csvEscape(payload.run.kind) + ',status,' + csvEscape(payments.status))
    if (payments.payTotals) {
      const t = payments.payTotals
      rows.push(`# totals,requests,${t.requests},valid,${t.valid},unknown,${t.unknown},emptyObject,${t.emptyObject},samples,${t.samples},dropped,${t.dropped},emptyOutOfChart,${t.emptyOutOfChart},emptyInChart,${t.emptyInChart},outOfChart,${t.outOfChart},chart,${t.chart}`)
    }
    if (payments.payTiming) {
      const m = payments.payTiming
      rows.push(`# timing,count,${m.count},mean,${m.httpMs.mean},median,${m.httpMs.median},p90,${m.httpMs.p90},p95,${m.httpMs.p95},p99,${m.httpMs.p99},totalHttpMs,${m.totalHttpMs},totalDelayMs,${m.totalDelayMs},totalProcMs,${m.totalProcMs},concurrency,${m.concurrency},retries,${m.retries},retriedRequests,${m.retriedRequests},duplicateDispatchBlocked,${m.duplicateDispatchBlocked}`)
    }
    rows.push('sarfasl,klass,httpStatus,bodyType,keys,keyCount,received,extracted,bodyLen,customers,side,elapsedMs,httpMs,attempts,chartHit,chartForm,reason')
    for (const d of payments.payDiag ?? []) {
      rows.push([
        d.sarfasl, d.klass, d.httpStatus ?? '', d.bodyType,
        (d.keys ?? []).join('|'), d.keyCount, d.received ?? '', d.extracted,
        d.bodyLen, d.customers, d.side ?? '', d.elapsedMs ?? '', d.httpMs ?? '',
        d.attempts ?? '', d.chartHit ?? '', d.chartForm ?? '',
        (d.reason ?? '').replace(/[\n\r]/g, ' '),
      ].map(csvEscape).join(','))
    }
    return new NextResponse(rows.join('\n') + '\n', {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="holoo-paydiag.csv"',
      },
    })
  }
  return NextResponse.json(payload, {
    status: 200,
    headers: { 'Content-Disposition': 'attachment; filename="holoo-paydiag.json"' },
  })
}
