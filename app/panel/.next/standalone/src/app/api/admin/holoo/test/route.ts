import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { writeAudit } from '@/lib/audit'
import { db } from '@/lib/db'
import { getHolooConfig, isConfigured, clearHolooToken } from '@/lib/holoo-config'
import { HolooClient, HolooError, fStr, holooSafeError, invoiceProbeTimeoutMs, probeTimeoutMs, type HolooEndpointProbe } from '@/lib/holoo'
import { KARDEX_DEFAULT_COUNT, statementTimeoutMs } from '@/lib/holoo-kardex-service'

/**
 * Holoo integration (phase 1) — REAL connection test (POST).
 *
 * 1. performs an actual Login against the configured service (never a
 *    cached token — a fresh login proves the CURRENT credentials work);
 * 2. on success, explores the READ-ONLY endpoints the sync needs
 *    (Customer / Product / Invoice / Invoice/Invoice / Report/GetCustPay)
 *    with short timeouts and reports each one's status + response shape +
 *    sample field names — the owner's §14 mandate to OBSERVE uncertain
 *    endpoints before trusting them (e.g. whether invoice LINE ITEMS are
 *    available anywhere);
 *    PHASE 15.3 — the two VERIFIED Report endpoints join the battery so
 *    the connection test reproduces EXACTLY the owner's proven PowerShell
 *    run: Report/GetSarfasl (paramless — the verified form) and
 *    Report/GetKardexSarfasl?code&count with a REAL Sarfasl code harvested
 *    from the live Customer data (first row carrying BedSarfasl/BesSarfasl —
 *    never a hardcoded sample code) and count = 1600 (the owner's verified
 *    working value, the KARDEX_DEFAULT_COUNT constant) — and the Login
 *    budget is the proven script's own 30 s.
 *    PHASE 15.6 (audit fixes 2.1 + 2.3):
 *    (a) Customer is fetched EXACTLY ONCE — the same single response
 *        feeds BOTH the Customer diagnostic probe AND the Bed/Bes Sarfasl
 *        sample harvest (the pre-15.6 battery fired a full second Customer
 *        request just to populate a test result);
 *    (b) the probes run SEQUENTIALLY (controlled execution — one request
 *        in flight at a time), never as a concurrent burst that could
 *        overload the Holoo service; each probe keeps its INDEPENDENT
 *        error report;
 *    (c) the Bed/Bes Sarfasl probes prefer ONE REAL CUSTOMER that carries
 *        BOTH BedSarfasl and BesSarfasl (a controlled same-customer
 *        comparison — the pre-15.6 code could take Bed from one customer
 *        and Bes from ANOTHER, which is not a controlled comparison).
 *        The sample customer's identity + both account codes are echoed in
 *        `bedBesSample`. When NO customer carries both values, the two
 *        probes still fire (evidence is evidence) but the response
 *        explicitly reports `sameCustomer:false` — two unrelated customers
 *        are NOT presented as a controlled comparison.
 * 3. answers honestly: ok=false + the classified error when anything fails.
 *
 * NEVER returns or logs credentials/tokens. No write endpoint is touched.
 */
export async function POST() {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const cfg = await getHolooConfig()
  if (!isConfigured(cfg)) {
    return NextResponse.json(
      { ok: false, error: 'تنظیمات اتصال هلو کامل نیست — ابتدا آدرس، پایگاه داده، کاربر و رمز را ذخیره کنید' },
      { status: 400 },
    )
  }
  // force a FRESH login (drop the cache first)
  await clearHolooToken()
  // Phase 15.3 — 30 s login budget: the proven PowerShell reference grants
  // Login `-TimeoutSec 30` (the pre-15.3 route used 15 s — a deviation from
  // the proven request's own conditions).
  const client = new HolooClient(cfg, { timeoutMs: 30_000 })
  try {
    await client.login()
  } catch (e) {
    await writeAudit({
      action: 'holoo.test',
      outcome: 'failure',
      targetType: 'holoo',
      detail: `تست اتصال ناموفق: ${holooSafeError(e)}`,
    })
    return NextResponse.json({ ok: false, error: holooSafeError(e), login: { ok: false }, endpoints: [] })
  }

  // ── Phase 15.6 (audit 2.1) — the ONE Customer fetch ─────────────────
  // The battery's Customer diagnostic AND the Sarfasl sample harvest both
  // read THIS single response (probe budget — the same short timeout the
  // old probe used). A second full Customer request is never sent.
  const probeCustomerClient = new HolooClient(cfg, { timeoutMs: probeTimeoutMs() })
  const custStartedAt = Date.now()
  let custItems: Record<string, unknown>[] = []
  let pCustomer: HolooEndpointProbe
  try {
    const cust = await probeCustomerClient.get('Customer')
    custItems = cust.items
    pCustomer = {
      path: 'Customer',
      ok: true,
      status: 200,
      elapsedMs: Date.now() - custStartedAt,
      timeoutMs: probeTimeoutMs(),
      shape: cust.extraction.shape,
      kind: cust.extraction.kind,
      wrapper: cust.extraction.wrapper,
      count: cust.extraction.count,
      firstRecordKeys: cust.extraction.firstRecordKeys,
      pagination: cust.extraction.pagination,
    }
  } catch (e) {
    const he = e instanceof HolooError ? e : null
    pCustomer = {
      path: 'Customer',
      ok: false,
      status: he?.status ?? 0,
      elapsedMs: Date.now() - custStartedAt,
      timeoutMs: probeTimeoutMs(),
      shape: '-',
      errorKind: he?.kind ?? 'unknown',
      error: holooSafeError(e),
    }
  }

  // ── Phase 15.6 (audit 2.3) — same-customer Bed/Bes selection ─────────
  // Prefer ONE real customer carrying BOTH BedSarfasl and BesSarfasl (a
  // controlled comparison on one counterparty); only when no such record
  // exists fall back to the first Bed and the first Bes — which may belong
  // to DIFFERENT customers (reported as such — never as a controlled pair).
  let bedBesSample: {
    sameCustomer: boolean
    customerName: string | null
    customerCode: string | null
    bedSarfasl: string
    besSarfasl: string
    note: string
  } | null = null
  let sameCustomer: { name: string | null; code: string | null; bed: string; bes: string } | null = null
  let firstBed: { name: string | null; code: string | null; bed: string } | null = null
  let firstBes: { name: string | null; code: string | null; bes: string } | null = null
  for (const rec of custItems) {
    const bed = fStr(rec, ['BedSarfasl', 'bedSarfasl'])?.trim() || null
    const bes = fStr(rec, ['BesSarfasl', 'besSarfasl'])?.trim() || null
    const name = fStr(rec, ['Name', 'name', 'c_Name', 'C_Name']) ?? null
    const code = fStr(rec, ['Code', 'code']) ?? null
    if (!sameCustomer && bed && bes) sameCustomer = { name, code, bed, bes }
    if (!firstBed && bed) firstBed = { name, code, bed }
    if (!firstBes && bes) firstBes = { name, code, bes }
  }
  const sampleBedSarfasl = sameCustomer?.bed ?? firstBed?.bed ?? undefined
  const sampleBesSarfasl = sameCustomer?.bes ?? firstBes?.bes ?? undefined
  if (sameCustomer) {
    bedBesSample = {
      sameCustomer: true,
      customerName: sameCustomer.name,
      customerCode: sameCustomer.code,
      bedSarfasl: sameCustomer.bed,
      besSarfasl: sameCustomer.bes,
      note: 'مقایسهٔ Bed/Bes روی یک مشتری واحد انجام می‌شود — هر دو سرفصل به همین مشتری تعلق دارد',
    }
  } else if (sampleBedSarfasl || sampleBesSarfasl) {
    bedBesSample = {
      sameCustomer: false,
      customerName: firstBed?.name ?? firstBes?.name ?? null,
      customerCode: firstBed?.code ?? firstBes?.code ?? null,
      bedSarfasl: sampleBedSarfasl ?? '',
      besSarfasl: sampleBesSarfasl ?? '',
      note: 'هیچ رکورد مشتری هم‌زمان BedSarfasl و BesSarfasl نداشت — دو سرفصل از مشتری‌های متفاوت برداشت شد؛ مقایسهٔ کنترل‌شده روی یک مشتری واحد ممکن نبود',
    }
  }

  // ── Phase 15.5 — the invoice probes are FILTERED (the discovery doc's
  // T1-b/T1-c designs): a bounded 7-day window (T1-b: WITHOUT type — no
  // type-code assumption is smuggled in) and the same window WITH the
  // configured type read-code (T1-c — comparing the two answers T3). A
  // paramless Invoice/Invoice probe (the full-table scan that timed out
  // live at 30 s) is deliberately NOT sent.
  const probeWindowFrom = new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10)
  const probeWindowTo = new Date().toISOString().slice(0, 10)

  // ── Phase 15.6 (audit 2.1) — CONTROLLED sequential execution ─────────
  // One probe in flight at a time (never a concurrent burst that could
  // overload the Holoo service). Every probe still gets its OWN short
  // timeout and its INDEPENDENT error report (probe() never throws).
  const pProduct = await client.probe('Product')
  // the dead Gen-1 route — kept as EVIDENCE of the live route-level 404
  const pInvoice = await client.probe('Invoice')
  // Phase 15.5 — T1-b: the SAME 7-day window WITHOUT type (no type-code
  // assumption); T1-c: the window WITH the configured type read-code.
  const pInvoiceWindow = await client.probe(
    'Invoice/Invoice',
    { 'date.from': probeWindowFrom, 'date.to': probeWindowTo },
    { timeoutMs: invoiceProbeTimeoutMs() },
  )
  const pInvoiceWindowType = await client.probe(
    'Invoice/Invoice',
    { type: cfg.invoiceType, 'date.from': probeWindowFrom, 'date.to': probeWindowTo },
    { timeoutMs: invoiceProbeTimeoutMs() },
  )
  // Phase 15.5/15.6 — P2 primary: GetCustPay with the REAL Sarfasl code
  // (documented `code` parameter ONLY — customerErpCode is gone). With the
  // same-customer sample both sides belong to ONE counterparty (audit 2.3).
  const pPayBed = sampleBedSarfasl
    ? await client.probe('Report/GetCustPay', { code: sampleBedSarfasl })
    : ({
        path: 'Report/GetCustPay',
        ok: false,
        status: 0,
        elapsedMs: 0,
        timeoutMs: probeTimeoutMs(),
        shape: '-',
        errorKind: 'no-sample-sarfasl',
        error: 'کد سرفصل (BedSarfasl) نمونه‌ای از دادهٔ Customer به‌دست نیامد — probe پرداخت در این اجرا انجام نشد',
      } satisfies HolooEndpointProbe)
  // P2 alternative side: the BesSarfasl probe runs ONLY when it differs
  // from the Bed sample (the same account would be a duplicate request —
  // removed by construction)
  const pPayBes = sampleBesSarfasl && sampleBesSarfasl !== sampleBedSarfasl
    ? await client.probe('Report/GetCustPay', { code: sampleBesSarfasl })
    : ({
        path: 'Report/GetCustPay',
        ok: false,
        status: 0,
        elapsedMs: 0,
        timeoutMs: probeTimeoutMs(),
        shape: '-',
        errorKind: 'no-alt-sarfasl',
        error: 'سرفصل بستانکار متفاوتی در دادهٔ Customer یافت نشد — probe سمت Bes در این اجرا انجام نشد',
      } satisfies HolooEndpointProbe)
  // Phase 15.3 — the two VERIFIED statement endpoints (the golden
  // PowerShell battery) under the statement budget (the proven Kardex
  // window). No sample Sarfasl code → the Kardex probe is reported as
  // honestly skipped instead of firing a meaningless paramless request.
  const pSarfasl = await client.probe('Report/GetSarfasl', undefined, { timeoutMs: statementTimeoutMs() })
  const pKardex = (sampleBedSarfasl || sampleBesSarfasl)
    ? await client.probe(
        'Report/GetKardexSarfasl',
        { code: sampleBedSarfasl ?? sampleBesSarfasl, count: KARDEX_DEFAULT_COUNT },
        { timeoutMs: statementTimeoutMs() },
      )
    : ({
        path: 'Report/GetKardexSarfasl',
        ok: false,
        status: 0,
        elapsedMs: 0,
        timeoutMs: statementTimeoutMs(),
        shape: '-',
        errorKind: 'no-sample-sarfasl',
        error: 'کد سرفصل نمونه‌ای از دادهٔ Customer به‌دست نیامد — probe کاردکس در این اجرا انجام نشد',
      } satisfies HolooEndpointProbe)

  // Phase 15.4 — echo the QUERY parameters the parametric probes actually
  // sent (the GetCustPay sample code + the Kardex Sarfasl `code`/`count`),
  // so the owner can cross-check them against the PowerShell reference run
  // (code=1030026&count=1600 → 718 rows). Account codes are NOT sensitive
  // (they already travel in the request URL); credentials never appear.
  const probes: HolooEndpointProbe[] = [
    pCustomer,
    pProduct,
    pInvoice,
    pInvoiceWindow,
    pInvoiceWindowType,
    pPayBed,
    pPayBes,
    pSarfasl,
    pKardex,
  ]
  // ── Phase 15.4/15.5 — echo the QUERY parameters each parametric probe
  // actually sent (the owner cross-checks them against the PowerShell
  // reference). Account codes are NOT sensitive (they already travel in
  // the request URL); credentials never appear.
  pInvoiceWindow.params = { 'date.from': probeWindowFrom, 'date.to': probeWindowTo }
  pInvoiceWindowType.params = {
    type: cfg.invoiceType,
    'date.from': probeWindowFrom,
    'date.to': probeWindowTo,
  }
  if (sampleBedSarfasl) pPayBed.params = { code: sampleBedSarfasl }
  if (sampleBesSarfasl && sampleBesSarfasl !== sampleBedSarfasl) {
    pPayBes.params = { code: sampleBesSarfasl }
  }
  const kardexCode = sampleBedSarfasl ?? sampleBesSarfasl
  if (kardexCode) {
    pKardex.params = { code: kardexCode, count: KARDEX_DEFAULT_COUNT }
  }
  // ── Phase 17 (mission §3) — the ROOT-CAUSE INVESTIGATION battery ────
  // BOUNDED (≤3 empty + ≤2 valid codes × ≤3 probes = ≤11 extra requests),
  // READ-ONLY, and driven by the LAST sync run's OWN evidence: for a code
  // that answered `{}` and a control code that answered valid records,
  // re-ask GetCustPay (reproducibility), ask the DOCUMENTED per-account
  // existence check (GetSarfasl?code=…), and for the empty ones ask the
  // bounded Kardex probe (count=1 — any movement at all for that account).
  // Interpretation guide (returned to the UI with the data):
  //   GetCustPay `{}` + GetSarfasl?code empty  → the code is not a live
  //     Sarfasl account (same signature the pre-15.5 ErpCode era produced)
  //   GetCustPay `{}` + GetSarfasl?code non-empty + Kardex non-empty →
  //     account exists WITH movement but no GetCustPay payment data
  //   control code behaves the opposite way → the difference between the
  //     successful and failing accounts is the account itself, not the wire
  let investigation: {
    ok: boolean
    note: string
    targets: Array<{
      sarfasl: string
      role: 'empty' | 'valid-control'
      probes: HolooEndpointProbe[]
    }>
  } = { ok: false, note: '', targets: [] }
  try {
    const lastRun = await db.holooSyncLog.findFirst({ orderBy: { startedAt: 'desc' } })
    const sections = lastRun?.sections
      ? (JSON.parse(lastRun.sections) as Record<string, { payDiag?: Array<{ sarfasl: string; klass: string }>; failedSarfasls?: string[]; validSarfasls?: string[] }>)
      : null
    const pay = sections?.payments ?? null
    const emptyCodes: string[] = []
    for (const d of pay?.payDiag ?? []) {
      if (d?.klass === 'empty_object' && typeof d.sarfasl === 'string' && !emptyCodes.includes(d.sarfasl)) {
        emptyCodes.push(d.sarfasl)
        if (emptyCodes.length >= 3) break
      }
    }
    for (const f of pay?.failedSarfasls ?? []) {
      if (emptyCodes.length >= 3) break
      if (typeof f === 'string' && f && !emptyCodes.includes(f)) emptyCodes.push(f)
    }
    const validCodes = (pay?.validSarfasls ?? [])
      .filter((v) => typeof v === 'string' && v && !emptyCodes.includes(v))
      .slice(0, 2)
    if (emptyCodes.length > 0) {
      const targets: Array<{ sarfasl: string; role: 'empty' | 'valid-control'; probes: HolooEndpointProbe[] }> = []
      for (const code of emptyCodes) {
        const probes2: HolooEndpointProbe[] = []
        const p1 = await client.probe('Report/GetCustPay', { code })
        p1.params = { code }
        probes2.push(p1)
        const p2 = await client.probe('Report/GetSarfasl', { code }, { timeoutMs: statementTimeoutMs() })
        p2.params = { code }
        probes2.push(p2)
        const p3 = await client.probe('Report/GetKardexSarfasl', { code, count: 1 }, { timeoutMs: statementTimeoutMs() })
        p3.params = { code, count: 1 }
        probes2.push(p3)
        targets.push({ sarfasl: code, role: 'empty', probes: probes2 })
      }
      for (const code of validCodes) {
        const probes2: HolooEndpointProbe[] = []
        const p1 = await client.probe('Report/GetCustPay', { code })
        p1.params = { code }
        probes2.push(p1)
        const p2 = await client.probe('Report/GetSarfasl', { code }, { timeoutMs: statementTimeoutMs() })
        p2.params = { code }
        probes2.push(p2)
        targets.push({ sarfasl: code, role: 'valid-control', probes: probes2 })
      }
      investigation = {
        ok: true,
        note: 'بررسی علت پاسخ‌های {}: کدهای نمونه (تا ۳ کد پاسخ‌خالی از آخرین سینک + کدهای کنترل معتبر) هرکدام با GetCustPay مجدد + آزمون وجود کد در چارت (GetSarfasl?code) + کاردکس تک‌ردیفی بررسی شد — اگر GetSarfasl برای کد خالی تهی بود، آن کد به‌عنوان سرفصل وجود ندارد؛ اگر پُر بود و کاردکس رکورد داشت، حساب موجود است ولی دادهٔ پرداخت ندارد',
        targets,
      }
    } else {
      investigation = {
        ok: false,
        note: 'در آخرین اجرای سینک نمونهٔ پاسخ خالی ثبت نشده بود — بررسی اختصاصی انجام نشد (پس از یک اجرای سینک با پاسخ خالی دوباره تست بگیرید)',
        targets: [],
      }
    }
  } catch {
    investigation = { ok: false, note: 'آخرین گزارش سینک قابل خواندن نبود — بررسی اختصاصی انجام نشد', targets: [] }
  }
  await writeAudit({
    action: 'holoo.test',
    targetType: 'holoo',
    detail: `تست اتصال موفق؛ کاوش فقط-خواندنی: ${probes.map((p) => `${p.path}=${p.ok ? 'OK' : 'ناموفق'}`).join('، ')}`,
  })
  return NextResponse.json({
    ok: true,
    login: { ok: true },
    endpoints: probes,
    // ── Phase 15.6 (audit 2.3) — the Bed/Bes sample evidence: WHO the
    // sample customer is (identity is not sensitive — it is accounting
    // data the admin already sees) and BOTH account codes under test.
    // null = no Sarfasl-bearing customer existed at all.
    bedBesSample,
    // ── Phase 17 (mission §3) — the root-cause investigation battery
    investigation,
    probeTimeouts: { default: probeTimeoutMs(), invoice: invoiceProbeTimeoutMs() },
  })
}
