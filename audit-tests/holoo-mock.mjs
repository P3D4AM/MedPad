#!/usr/bin/env node
// holoo-mock.mjs — an EXPLICIT local mock of the Holoo TncHoloo web service
// for audit-tests/test-holoo.sh. NEVER a substitute for the real service:
// every response is hand-crafted and the suite labels all of this as MOCK.
//
//   usage: node holoo-mock.mjs <port> <state.json> <requests.log>
//
// Wire contract (per the owner's integration instruction, mirroring the
// real TncHoloo API):
//   POST {base}/Login  body {"userinfo":{"username","userpass(base64)","dbname"}}
//        → {"Login":{"State":"True","Token":"Bearer <tok>","ErrorCode":0,"Error":""}}
//   GET  {base}/Customer | /Product | /Invoice          (Authorization: the
//        EXACT Login.Token string — verbatim passthrough, Phase 15.3)
//   GET  {base}/Invoice/Invoice?type&date.from&date.to[&Code] (Phase 15.5 —
//        the DOCUMENTED filtered invoice read; date windows are inclusive
//        on both ends; the type filter matches numeric Type codes, records
//        with a blank/absent Type pass; a paramless call returns the FULL
//        list — modeling the real service's full-table report that times
//        out live. 'timeout' mode never responds: the owner's live polarity)
//   GET  {base}/Report/GetCustPay?code=… (Phase 15.5 — the DOCUMENTED
//        parameter: `code` = کد سرفصل (Sarfasl account code), keyed in
//        state.payments; the pre-15.5 UNDOCUMENTED customerErpCode
//        parameter is no longer consulted)
//   state.failPay=true → 500 on GetCustPay (exercises the spec-§9 PARTIAL
//        run: healthy sections keep their data, the run is labeled ناقص)
//   401 (JSON) when the Authorization header is missing/unknown — exercising
//        the client's ONE auto re-login.
//
// Phase 15.3 (PowerShell parity): state.tokenStyle selects the Login.Token
//   wire form — 'prefixed' (default: "Bearer mock-token-N", the documented
//   shape) or 'bare' ("mock-token-N" — the form a service that rejects a
//   "Bearer "-prefixed header issues). The client must send Authorization
//   VERBATIM either way. The request log records the auth FORM only
//   (form=bearer|bare|none — NEVER the token value), and the Login line
//   records the exact Content-Type/Accept headers the panel sent (safe —
//   no credential values beyond the base64 wire form by design).
//
// Task 12 (Nov 2026): by default every list is served inside the EXACT
// business wrapper the LIVE service was observed using (owner field test):
//     Customer -> {"Customer": [ ... ]}    Product -> {"product": [ ... ]}
//     Invoice  -> {"Invoice": [ ... ]}     GetCustPay -> {"report": [ ... ]}
// (the pre-Task-12 mock returned bare arrays - which is exactly why all
// mock tests passed while the live sync imported ZERO records.)
//
// Per-endpoint "modes" in state.json drive the extraction edge cases
// (test-holoo.sh H10 + the Phase 14 sections H11-H16):
//   "modes": { "Customer": "real|bare|raw|nonjson|fail|paginated|capped", ... }
//   real      - the observed wrapped shape (default)
//   bare      - a direct JSON array (legacy tolerance)
//   raw       - serve state.rawCustomer / rawProduct / rawGetCustPay AS-IS
//               (arbitrary envelopes: junk, nested, single-record, empty,
//                duplicates, poison records — fully hand-crafted)
//   nonjson   - an HTML body (invalid-response classification)
//   fail      - HTTP 500 (Phase 14 section isolation: one source fails,
//               the others must still run)
//   paginated - the wrapped shape PLUS pagination metadata
//               ({"<wrapper>":[...], "TotalCount": state.pagTotal (default
//               3x the list), "Page":1, "PageCount":3}) — strong evidence
//               of a possibly-incomplete response (totalCount > received)
//   capped    - the list TRUNCATED to state.cap records (default 2) with
//               "TotalCount" = the FULL list length — the response hit a
//               record-count cap with metadata proving more exists
//
// Phase 14 concurrency fixtures (all in state.json, re-read EVERY request):
//   "slow":  { "Customer": 3000, "GetCustPay": 400, ... }  — artificial
//             per-endpoint delay in ms (makes a manual run last long
//             enough for the scheduler-tick race tests)
//   "failPayFor": ["<erpCode>", ...] — 500 for THOSE customers' GetCustPay
//             only (per-customer failure isolation)
//
// The DATA is re-read from <state.json> on EVERY request so the test can
// mutate the "Holoo side" between syncs (change detection + no-delete).
// Every request line is appended to <requests.log> (auth presence, the
// BASE64 password as received — the test asserts the PLAIN password never
// appears anywhere).

import http from 'node:http'
import { readFileSync, appendFileSync } from 'node:fs'

const [, , portArg, stateFile, logFile] = process.argv
const PORT = Number(portArg) || 8399
if (!stateFile || !logFile) {
  console.error('usage: node holoo-mock.mjs <port> <state.json> <requests.log>')
  process.exit(1)
}

const MOCK_USER = 'holoadmin'
const MOCK_DB = 'HolooTest'
const MOCK_PASS_B64 = Buffer.from('HolooPass123!', 'utf8').toString('base64')

/** issued tokens (any of them is accepted until the process exits) */
const issued = new Set()
let loginCount = 0
// Phase 17 — the persistent (process-lifetime) per-code attempt counter
// behind the 'flaky' GetCustPay mode: the first N requests for a code fail
// with a TRANSIENT 500, the rest answer the real data — so a retry budget
// actually recovers and the wire shows attempt 1 failing + attempt 2
// succeeding for the SAME code (no duplicate dispatch, no duplicate rows).
const flakySeen = new Map()

const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'))
const log = (line) => appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── Phase 15.5 — Jalali→Gregorian day conversion for the invoice window
// filter (the panel's fixtures use Jalali dates like 1404/08/15; the wire
// window axis is Gregorian). Algorithms ported from jalaali-js (the same
// reference the panel's lib/jalali.ts is built on) — returns a UTC day
// timestamp, or null when the string is neither Gregorian nor Jalali.
const jDiv = (a, b) => Math.trunc(a / b)
const jMod = (a, b) => a - Math.trunc(a / b) * b
const J_BREAKS = [-61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210, 1635, 2060, 2097, 2192, 2262, 2324, 2394, 2456, 3178]
function jalaliDayMs(jy, jm, jd) {
  const gy = jy + 621
  let leapJ = -14
  let jp = J_BREAKS[0]
  let jump = 0
  for (let i = 1; i < J_BREAKS.length; i += 1) {
    const jm2 = J_BREAKS[i]
    jump = jm2 - jp
    if (jy < jm2) break
    leapJ += jDiv(jump, 33) * 8 + jDiv(jMod(jump, 33), 4)
    jp = jm2
  }
  let n = jy - jp
  leapJ += jDiv(n, 33) * 8 + jDiv(jMod(n, 33) + 3, 4)
  if (jMod(jump, 33) === 4 && jump - n === 4) leapJ += 1
  const leapG = jDiv(gy, 4) - jDiv((jDiv(gy, 100) + 1) * 3, 4) - 150
  const march = 20 + leapJ - leapG
  if (jump - n < 6) n = n - jump + jDiv(jump + 4, 33) * 33
  // g2d (Gregorian → Julian Day Number), jalaali-js algorithm
  const g2d = (g1, gm, gd) => {
    let d =
      jDiv((g1 + jDiv(gm - 8, 6) + 100100) * 1461, 4) +
      jDiv(153 * jMod(gm + 9, 12) + 2, 5) +
      gd -
      34840408
    d = d - jDiv(jDiv(g1 + 100100 + jDiv(gm - 8, 6), 100) * 3, 4) + 752
    return d
  }
  const jdn = g2d(gy, 3, march) + (jm - 1) * 31 - jDiv(jm, 7) * (jm - 7) + jd - 1
  return (jdn - 2440588) * 86_400_000 // JDN 2440588 = 1970-01-01 UTC
}
function dateDayMs(s) {
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(String(s || ''))
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (y > 1500) return Date.UTC(y, mo - 1, d)
  if (y >= 1200 && y <= 1500) return jalaliDayMs(y, mo, d)
  return null
}

const server = http.createServer((req, res) => {
  const json = (code, obj) => {
    const body = JSON.stringify(obj)
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(body)
  }
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const path = url.pathname.replace(/\/+$/, '')
  const auth = req.headers.authorization || ''

  // POST /Login (also tolerates /TncHoloo/api/Login)
  if (req.method === 'POST' && /\/Login$/.test(path)) {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      let user = ''
      let pass = ''
      let db = ''
      try {
        const body = JSON.parse(raw)
        const ui = body.userinfo || {}
        user = String(ui.username ?? '')
        pass = String(ui.userpass ?? '')
        db = String(ui.dbname ?? '')
      } catch {
        /* fall through with empties */
      }
      // Phase 15.3 — ONE log line per login attempt (success AND failure),
      // carrying the exact headers the client sent + the token wire form
      // (safe — no secret values beyond the base64 wire form by design).
      let style = 'prefixed'
      try {
        style = JSON.parse(readFileSync(stateFile, 'utf8')).tokenStyle === 'bare' ? 'bare' : 'prefixed'
      } catch {
        /* state unreadable → default prefixed */
      }
      log(`LOGIN user=${user} db=${db} pass=${pass} (base64 as received) ctype=${req.headers['content-type'] || '-'} accept=${req.headers.accept || '-'} tokenStyle=${style}`)
      const ok = user === MOCK_USER && db === MOCK_DB && pass === MOCK_PASS_B64
      if (!ok) {
        loginCount++
        json(200, { Login: { State: 'False', Token: '', ErrorCode: 1, Error: 'نام کاربری یا رمز یا پایگاه داده نادرست است' } })
        return
      }
      loginCount++
      // tokenStyle drives the Login.Token wire form (re-read live so a test
      // can flip it); the attempt itself was already logged above.
      const token = `mock-token-${loginCount}`
      const wire = style === 'bare' ? token : `Bearer ${token}`
      issued.add(wire)
      json(200, { Login: { State: 'True', Token: wire, ErrorCode: 0, Error: '' } })
    })
    return
  }

  // everything else requires a valid token. Phase 15.3 — the auth FORM is
  // logged (bare|bearer|none) — NEVER the token value itself.
  const authForm = /^bearer\s+/i.test(auth) ? 'bearer' : auth ? 'bare' : 'none'
  log(`${req.method} ${path}${url.search} auth=${auth ? 'yes' : 'NO'} form=${authForm}`)
  if (!issued.has(auth)) {
    json(401, { error: 'unauthorized' })
    return
  }

  let state
  try {
    state = readState()
  } catch (e) {
    json(500, { error: `mock state unreadable: ${e.message}` })
    return
  }

  // Phase 14 — artificial per-endpoint delay (concurrency fixtures)
  const slowFor = (ep) => {
    const ms = Number(state.slow && state.slow[ep])
    return Number.isFinite(ms) && ms > 0 ? ms : 0
  }

  // Task 12 - per-endpoint envelope modes (default: the OBSERVED live
  // wrappers; 'bare'/'raw'/'nonjson'/'fail'/'paginated'/'capped' drive
  // the H10 extraction edge cases + the Phase 14 isolation/pagination ones)
  const serve = (ep, wrappedKey, data) => {
    const m = (state.modes && state.modes[ep]) || 'real'
    if (m === 'timeout') return new Promise(() => {}) // Phase 15.4 — the owner's live Product/Invoice behavior: never answers → the client's budget ends in an honest timeout (never "empty data")
    if (m === 'http404') return json(404, { error: `not found (MOCK live parity for ${ep})` }) // Phase 15.4 — the owner's live Invoice 404 (route-level, invalid endpoint)
    if (m === 'nonjson') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end('<html><body>not json (MOCK)</body></html>')
      return
    }
    if (m === 'raw') return json(200, state['raw' + ep])
    if (m === 'bare') return json(200, data)
    if (m === 'paginated') {
      const total = Number(state.pagTotal) > 0 ? Number(state.pagTotal) : data.length * 3
      return json(200, { [wrappedKey]: data, TotalCount: total, Page: 1, PageCount: 3 })
    }
    if (m === 'capped') {
      const cap = Number(state.cap) > 0 ? Number(state.cap) : Math.min(2, data.length)
      return json(200, { [wrappedKey]: data.slice(0, cap), TotalCount: data.length })
    }
    return json(200, { [wrappedKey]: data }) // 'real' - the observed live shape
  }

  const handle = async () => {
    // Phase 15.5 — the DOCUMENTED invoice read route (longest-suffix first:
    // '/Invoice/Invoice' must not fall into the '/Invoice' handler). Modes:
    // 'timeout' (never responds — the owner's live full-scan polarity),
    // 'http404', 'fail' (500), 'nonjson', 'raw' (hand-crafted envelope for
    // the extraction edge cases), 'real' (the documented filtered read).
    if (req.method === 'GET' && path.endsWith('/Invoice/Invoice')) {
      const ii = (state.modes && state.modes['Invoice/Invoice']) || 'real'
      if (ii === 'timeout') return new Promise(() => {}) // never responds
      await sleep(slowFor('Invoice/Invoice')) // per-endpoint delay support on the REAL sync route
      if (ii === 'http404') return json(404, { error: 'not found (MOCK live parity)' })
      if (ii === 'fail') return json(500, { error: 'simulated Invoice/Invoice outage (MOCK)' })
      if (ii === 'nonjson') {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end('<html><body>not json (MOCK)</body></html>')
        return
      }
      if (ii === 'raw') return json(200, state.rawInvoice) // hand-crafted envelope (extraction edge cases)
      // the DOCUMENTED filtered read — date windows are INCLUSIVE on both
      // ends (ISO YYYY-MM-DD, like the kiarad production wire); a paramless
      // call returns the FULL list (the real service's full-table report)
      const dateFrom = url.searchParams.get('date.from')
      const dateTo = url.searchParams.get('date.to')
      const type = url.searchParams.get('type')
      const code = url.searchParams.get('Code') ?? url.searchParams.get('code')
      // Phase 15.5 suite fixture: per-WINDOW failure injection — a request
      // whose `date.from` is listed in state.failInvoiceWindows NEVER responds
      // (models one slow window while the others answer — window isolation)
      if (Array.isArray(state.failInvoiceWindows) && dateFrom && state.failInvoiceWindows.includes(dateFrom)) {
        req.on('error', () => {})
        res.on('error', () => {})
        return new Promise(() => {})
      }
      let list = Array.isArray(state.invoices) ? state.invoices : []
      if (code) list = list.filter((r) => String(r && r.Code) === String(code))
      if (type) {
        list = list.filter(
          (r) =>
            r.Type === undefined || r.Type === null || String(r.Type).trim() === '' ||
            String(r.Type).trim() === String(type).trim(),
        )
      }
      if (dateFrom || dateTo) {
        const from = dateDayMs(dateFrom || '0000-01-01')
        const toDay = dateTo ? dateDayMs(dateTo) : null
        const to = toDay !== null ? toDay + 86_400_000 - 1 : null // inclusive end
        list = list.filter((r) => {
          const d = dateDayMs(r && r.Date)
          if (d === null) return false
          if (from !== null && d < from) return false
          if (to !== null && d > to) return false
          return true
        })
      }
      return json(200, { invoice: list })
    }
    if (req.method === 'GET' && path.endsWith('/Customer')) {
      await sleep(slowFor('Customer'))
      const m = (state.modes && state.modes.Customer) || 'real'
      if (m === 'fail') return json(500, { error: 'simulated Customer outage (MOCK)' })
      // Phase 15.6 — the DOCUMENTED change-date filters (PDF §Customer:
      // date.from/date.to = بازهٔ تاریخ تغییر اشخاص). The mock filters by a
      // SYNTHETIC fixture field `LastChange` (the real service's change
      // date is server-side; the fixture field stands in for it — the
      // mock is explicitly synthetic). A mode of 'ignoredates' returns
      // the FULL list regardless of the filters (models a service that
      // ignores them — the panel's received counters make that visible).
      if (m === 'ignoredates') return serve('Customer', 'Customer', state.customers)
      let list = Array.isArray(state.customers) ? state.customers : []
      const dateFrom = url.searchParams.get('date.from')
      const dateTo = url.searchParams.get('date.to')
      if (dateFrom || dateTo) {
        const from = dateDayMs(dateFrom || '0000-01-01')
        const toDay = dateTo ? dateDayMs(dateTo) : null
        const to = toDay !== null ? toDay + 86_400_000 - 1 : null // inclusive end
        list = list.filter((r) => {
          const d = dateDayMs(r && (r.LastChange ?? r.Date))
          if (d === null) return false
          if (from !== null && d < from) return false
          if (to !== null && d > to) return false
          return true
        })
      }
      return serve('Customer', 'Customer', list)
    }
    if (req.method === 'GET' && path.endsWith('/Product')) {
      await sleep(slowFor('Product'))
      const m = (state.modes && state.modes.Product) || 'real'
      if (m === 'fail') return json(500, { error: 'simulated Product outage (MOCK)' })
      // Phase 15.6 — the DOCUMENTED change-date filters (PDF §Product),
      // same synthetic LastChange fixture field + 'ignoredates' mode.
      if (m === 'ignoredates') return serve('Product', 'product', state.products)
      let list = Array.isArray(state.products) ? state.products : []
      const dateFrom = url.searchParams.get('date.from')
      const dateTo = url.searchParams.get('date.to')
      if (dateFrom || dateTo) {
        const from = dateDayMs(dateFrom || '0000-01-01')
        const toDay = dateTo ? dateDayMs(dateTo) : null
        const to = toDay !== null ? toDay + 86_400_000 - 1 : null
        list = list.filter((r) => {
          const d = dateDayMs(r && (r.LastChange ?? r.Date))
          if (d === null) return false
          if (from !== null && d < from) return false
          if (to !== null && d > to) return false
          return true
        })
      }
      return serve('Product', 'product', list)
    }
    if (req.method === 'GET' && path.endsWith('/Invoice')) {
      await sleep(slowFor('Invoice'))
      const m = (state.modes && state.modes.Invoice) || 'real'
      if (m === 'fail') return json(500, { error: 'simulated Invoice outage (MOCK)' })
      return serve('Invoice', 'Invoice', state.invoices)
    }
    if (req.method === 'GET' && path.endsWith('/Report/GetCustPay')) {
      await sleep(slowFor('GetCustPay'))
      // Phase 15.4 — 'emptyobj' models the OWNER'S LIVE observation:
      // HTTP 200 with an EMPTY JSON object {} (no wrapper, no list). The
      // extractor classifies it unrecognized — an honest per-customer
      // failure, NEVER "successfully fetched empty payments".
      const pm = (state.modes && state.modes.GetCustPay) || 'real'
      if (pm === 'emptyobj') return json(200, {})
      // Phase 15.7 — 'raw': serve state.rawGetCustPay AS-IS (null body,
      // a JSON string, a service-error envelope, an unknown object …)
      // so the classification suite can exercise EVERY response class.
      if (pm === 'raw') return json(200, state.rawGetCustPay)
      // Phase 17 — 'flaky': a TRANSIENT NETWORK failure on the first N
      // requests per code (persistent in-process counter; state.flakyTimes,
      // default 1) — the socket is destroyed, exactly the transient class
      // the panel's bounded retry budget exists for (timeout/network).
      // With the budget the request recovers on the next attempt; without
      // it the code fails this run and is honestly re-asked next run.
      if (pm === 'flaky') {
        const seen = flakySeen.get(url.searchParams.get('code') ?? '') ?? 0
        const times = Number(state.flakyTimes) > 0 ? Number(state.flakyTimes) : 1
        flakySeen.set(url.searchParams.get('code') ?? '', seen + 1)
        if (seen < times) { res.destroy(); return new Promise(() => {}) }
      }
      // Phase 17 — 'disconnect': destroy the socket mid-flight (a genuine
      // NETWORK failure — the client's fetch throws, classified network).
      if (pm === 'disconnect') { res.destroy(); return new Promise(() => {}) }
      // Phase 17 — 'brokenjson': a 200 body that is NOT parseable JSON
      // (content-type still json) — the client's parse error class.
      if (pm === 'brokenjson') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end('{"report":[{"Code":"79001"')
        return
      }
      if (state.failPay) return json(500, { error: 'simulated GetCustPay outage (MOCK)' })
      // Phase 15.5 — the DOCUMENTED parameter ONLY: `code` = کد سرفصل.
      // (the pre-15.5 undocumented customerErpCode spelling is no longer
      // consulted — the wire is now contract-exact)
      const code = url.searchParams.get('code') ?? ''
      // Phase 15.5 — per-ACCOUNT {} polarity: the codes listed in
      // state.emptyPayFor answer 200 + an EMPTY OBJECT (exactly the owner's
      // live per-account observation) — an unextractable report, never
      // "successfully empty payments"
      if (Array.isArray(state.emptyPayFor) && state.emptyPayFor.includes(code)) {
        return json(200, {})
      }
      // Phase 14 — per-customer failure isolation fixture
      if (Array.isArray(state.failPayFor) && state.failPayFor.includes(code)) {
        return json(500, { error: `simulated per-customer outage (MOCK) for ${code}` })
      }
      const all = state.payments[code] ?? []
      return serve('GetCustPay', 'report', all)
    }
    // ── Phase 15.2 (Task 76) — the two VERIFIED statement endpoints. Wire
    // shapes per the owner's live field test: GetSarfasl → {"report":[…]}
    // list; GetKardexSarfasl?code&count → {"report":[…]} with count as a
    // record CEILING (live evidence: count=1600 returned all 718 records)
    // and records in DESCENDING date order (newest FIRST — the parser must
    // reverse them before computing running balances).
    if (req.method === 'GET' && path.endsWith('/Report/GetSarfasl')) {
      await sleep(slowFor('GetSarfasl'))
      const m = (state.modes && state.modes.GetSarfasl) || 'real'
      if (m === 'fail') return json(500, { error: 'simulated GetSarfasl outage (MOCK)' })
      if (m === 'timeout') return new Promise(() => {}) // never responds
      // Phase 17 (the connection-battery investigation) — the DOCUMENTED
      // per-account existence check `?code=`: a code present in the chart
      // answers its single record; a code ABSENT from the chart answers an
      // EMPTY list (exactly the discriminator the battery interprets).
      const sc = url.searchParams.get('code')
      let sList = Array.isArray(state.sarfasl) ? state.sarfasl : []
      if (sc) sList = sList.filter((r) => String(r && r.Code) === String(sc))
      return serve('GetSarfasl', 'report', sList)
    }
    if (req.method === 'GET' && path.endsWith('/Report/GetKardexSarfasl')) {
      await sleep(slowFor('GetKardexSarfasl'))
      const m = (state.modes && state.modes.GetKardexSarfasl) || 'real'
      if (m === 'fail') return json(500, { error: 'simulated GetKardexSarfasl outage (MOCK)' })
      if (m === 'timeout') return new Promise(() => {}) // never responds
      const code = url.searchParams.get('code') ?? ''
      const count = Number(url.searchParams.get('count'))
      let all = (state.kardex && state.kardex[code]) ?? []
      if (Number.isFinite(count) && count > 0 && count < all.length) {
        all = all.slice(0, count) // a count cap truncates the OLDEST tail
      }
      return serve('GetKardexSarfasl', 'report', all)
    }
    return json(404, { error: `mock has no handler for ${req.method} ${path}` })
  }
  handle().catch(() => json(500, { error: 'mock internal error' }))
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`holoo-mock listening on http://127.0.0.1:${PORT} (MOCK — state: ${stateFile})`)
})
