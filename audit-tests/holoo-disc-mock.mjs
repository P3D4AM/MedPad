#!/usr/bin/env node
// holoo-disc-mock.mjs — the DEDICATED mock for audit-tests/
// test-holoo-discovery.sh (Task 75.1, correction 4).
//
// The COMMON mock (holoo-mock.mjs) intentionally models the OPPOSITE
// polarity — its Task-12 fixture serves GET /Invoice as readable and GET
// /Invoice/Invoice as 404 — and is deliberately left untouched by this
// work. The owner's LIVE deployment showed the opposite polarity, so this
// dedicated mock exists (in parallel, without touching the shared file) to
// model the LIVE polarity for the discovery suite's D7/D8 scenarios:
//
//     GET /Invoice          -> 404  (the route-level 404 the owner observed)
//     GET /Invoice/Invoice  -> the documented read route, mode-driven:
//         state.mode = "documented" -> {"invoice": [{...the documented
//                                    invoice record...}]}
//         state.mode = "timeout"    -> NEVER responds (the connection hangs;
//                                    the probe's budget ends and the
//                                    classifier must report a timeout)
//
// It also serves the minimum the panel's probe round needs from a single
// base URL: POST /Login, GET /Customer (wrapper `Customer`), GET /Product
// (wrapper `product`) and GET /Report/GetCustPay (wrapper `report`).
//
// HONEST SCOPE (discovery doc §۸): D7/D8 prove that MedPad's extractor and
// classifier are COMPATIBLE with both polarities. They prove NOTHING about
// the real service's responsiveness — /Invoice/Invoice on the owner's real
// deployment stays NOT VERIFIED (PENDING OWNER VALIDATION, doc §۷.۱).
//
//   usage: node holoo-disc-mock.mjs <port> <state.json> <requests.log>
//
// The state file is re-read on EVERY request so the suite can flip
// "documented" -> "timeout" between probe rounds; every request line is
// appended to <requests.log> BEFORE handling (the D8 check greps it to
// prove the probe really reached this mock before its budget ended).
// ALL DATA IS SYNTHETIC (bBAP… prefixes are invented; no real customer,
// payment or token ever appears here).

import http from 'node:http'
import { readFileSync, appendFileSync } from 'node:fs'

const [, , portArg, stateFile, logFile] = process.argv
const PORT = Number(portArg) || 8414
if (!stateFile || !logFile) {
  console.error('usage: node holoo-disc-mock.mjs <port> <state.json> <requests.log>')
  process.exit(1)
}

const MOCK_USER = 'holoadmin'
const MOCK_DB = 'HolooTest'
const MOCK_PASS_B64 = Buffer.from('HolooPass123!', 'utf8').toString('base64')

/** issued tokens (any of them is accepted until the process exits) */
const issued = new Set()
let loginCount = 0

const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'))
const log = (line) => appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`)

const server = http.createServer((req, res) => {
  const json = (code, obj) => {
    const body = JSON.stringify(obj)
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(body)
  }
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const path = url.pathname.replace(/\/+$/, '')
  const auth = req.headers.authorization || ''

  // POST /Login (also tolerates /TncHoloo/api/Login) — same wire contract
  // as the common mock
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
      log(`LOGIN user=${user} db=${db} pass=${pass} (base64 as received)`)
      const ok = user === MOCK_USER && db === MOCK_DB && pass === MOCK_PASS_B64
      if (!ok) {
        loginCount++
        json(200, { Login: { State: 'False', Token: '', ErrorCode: 1, Error: 'نام کاربری یا رمز یا پایگاه داده نادرست است' } })
        return
      }
      loginCount++
      const token = `disc-token-${loginCount}`
      issued.add(`Bearer ${token}`)
      json(200, { Login: { State: 'True', Token: `Bearer ${token}`, ErrorCode: 0, Error: '' } })
    })
    return
  }

  // everything else requires a valid token; the request line is logged
  // BEFORE handling so even the never-answered timeout request leaves
  // evidence behind (the D8 log check depends on this)
  log(`${req.method} ${path}${url.search} auth=${auth ? 'yes' : 'NO'}`)
  if (!issued.has(auth)) {
    json(401, { error: 'unauthorized' })
    return
  }

  let state
  try {
    state = readState()
  } catch (e) {
    json(500, { error: `disc-mock state unreadable: ${e.message}` })
    return
  }
  const mode = state.mode === 'timeout' ? 'timeout' : 'documented'

  // LIVE POLARITY — longest suffix first: '/Invoice/Invoice' must not fall
  // into the '/Invoice' handler just because it shares the suffix
  if (req.method === 'GET' && path.endsWith('/Invoice/Invoice')) {
    if (mode === 'timeout') {
      // never respond (the live unfiltered-timeout parity): just keep the
      // connection open; the probe's budget ends client-side. Error events
      // after the client aborts are ignored on purpose.
      req.on('error', () => {})
      res.on('error', () => {})
      return
    }
    return json(200, state.invoice) // documented: {"invoice":[{...}]}
  }
  if (req.method === 'GET' && path.endsWith('/Invoice')) {
    // the live build's honest route-level 404 (NOT a fixture choice here)
    return json(404, { error: 'not found (live polarity: this route 404s on this deployment)' })
  }
  if (req.method === 'GET' && path.endsWith('/Customer')) {
    return json(200, { Customer: state.customers })
  }
  if (req.method === 'GET' && path.endsWith('/Product')) {
    return json(200, { product: state.products })
  }
  if (req.method === 'GET' && path.endsWith('/Report/GetCustPay')) {
    return json(200, state.custPay)
  }
  return json(404, { error: `disc-mock has no handler for ${req.method} ${path}` })
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`holoo-disc-mock listening on http://127.0.0.1:${PORT} (DEDICATED live-polarity MOCK — state: ${stateFile})`)
})
