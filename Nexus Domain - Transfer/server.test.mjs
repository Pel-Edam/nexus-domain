import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SOURCE = path.dirname(fileURLToPath(import.meta.url))
const MAX_LOG_BYTES = 2 * 1024 * 1024
const PROGRAM_FILES = ['server.mjs', 'domains.mjs', 'hub.mjs', 'store.mjs', 'connection-info.mjs', 'qr.mjs', 'backup.mjs', 'routes-upload.mjs', 'routes-dm.mjs', 'range.mjs', 'transfer.mjs', 'ui-utils.mjs', 'ui-help.mjs', 'index.html', 'app.js', 'style.css', 'sw.js', 'version.txt', 'favicon.svg']
const WARNING = 'Connection logs could not be saved.'
const SECRET = {
  query: 'QUERY_SECRET_7cb41e',
  header: 'HEADER_SECRET_89babe',
  body: 'BODY_SECRET_36bfde',
  unknown: 'UNKNOWN_PATH_SECRET_276efe',
  message: 'MESSAGE_SECRET_f6ad9c',
  cookie: 'COOKIE_SECRET_54e521',
  parser: 'RAW_PACKET_SECRET_4c4bb9',
  tls: 'TLS_PACKET_SECRET_efe8a1',
  data: 'DATA_FILE_SECRET_e7d910',
  forwarded: '203.0.113.77',
}

// This wrapper is evaluated by the already-installed Node, in the copied app's
// temp directory. No host server import, startup-output parsing, --open, shell,
// signals, process-name lookup, or process-tree/global kill is involved.
const CHILD_WRAPPER = `
import { pathToFileURL } from 'node:url'
import path from 'node:path'
let server
let stopping = false
const sockets = new Set()
function stop(code = 0) {
  if (stopping) return
  stopping = true
  if (!server) process.exit(code)
  setTimeout(() => process.exit(1), 4000).unref()
  server.close(() => process.exit(code))
  server.closeAllConnections()
  for (const socket of sockets) socket.destroy()
}
process.on('message', (message) => { if (message?.type === 'stop') stop() })
process.on('disconnect', () => stop())
setTimeout(() => stop(1), 300000).unref()
try {
  if (process.env.NEXUS_DOMAIN_PORT !== '0') throw new Error('Ephemeral port required')
  const app = await import(pathToFileURL(path.join(process.cwd(), 'server.mjs')).href)
  server = app.server
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => {
    if (server.listening) setImmediate(resolve)
    else server.once('listening', () => setImmediate(resolve))
  })
  process.send({
    type: 'ready', port: server.address().port, pid: process.pid,
    code: app.domains.list()[0].code, exports: Object.keys(app).sort(),
    lanAddress: app.lanAddress(),
  })
} catch (error) {
  if (process.connected) process.send({ type: 'failed', error: error.code || error.name })
  stop(1)
}
`

function deadline(promise, ms, label) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms) }),
  ]).finally(() => clearTimeout(timer))
}

async function waitFor(check, label, ms = 8000) {
  const until = Date.now() + ms
  do {
    const found = check()
    if (found) return found
    // Filesystem/event-loop completion is asynchronous; this is a bounded poll,
    // not a startup delay or retry of a failed network operation.
    await new Promise((resolve) => setTimeout(resolve, 10))
  } while (Date.now() < until)
  assert.fail(`Timed out waiting for ${label}`)
}

function fixture(t, prepare = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-domain-server-test-'))
  const runs = []
  const app = {
    dir,
    logDir: path.join(dir, 'Logs'),
    logFile: path.join(dir, 'Logs', 'connections.txt'),
    previousFile: path.join(dir, 'Logs', 'connections.previous.txt'),
    runs,
  }
  t.after(async () => {
    try {
      for (const run of runs) await stop(run)
    } finally {
      // Never delete files while any of our children could still write to them.
      if (runs.every((run) => run.exited)) {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      }
    }
  })
  for (const name of PROGRAM_FILES) fs.copyFileSync(path.join(SOURCE, name), path.join(dir, name))
  assert.deepEqual(fs.readdirSync(dir).sort(), [...PROGRAM_FILES].sort(), 'copy program files only, never Domains/Updates/node data')
  prepare(app)
  return app
}

async function launch(app, extraEnv = {}) {
  const env = { ...process.env, NEXUS_DOMAIN_PORT: '0', ...extraEnv }
  delete env.NODE_OPTIONS
  delete env.NODE_PATH
  const child = spawn(process.execPath, ['--input-type=module', '--eval', CHILD_WRAPPER], {
    cwd: app.dir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  const run = { child, app, sockets: new Set(), stdout: '', stderr: '', exited: false }
  app.runs.push(run)
  // Retain bounded output privately. Startup output includes temporary codes;
  // it is never printed or used to discover the listening port.
  child.stdout.on('data', (data) => { run.stdout = (run.stdout + data).slice(-65536) })
  child.stderr.on('data', (data) => { run.stderr = (run.stderr + data).slice(-65536) })
  run.closed = new Promise((resolve) => {
    child.once('close', (code, signal) => { run.exited = true; resolve({ code, signal }) })
  })
  const ready = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.on('message', (message) => {
      if (message?.type === 'ready') resolve(message)
      if (message?.type === 'failed') reject(new Error(`Copied server startup failed (${message.error})`))
    })
    child.once('close', () => reject(new Error('Copied server exited before IPC readiness')))
  })
  const info = await deadline(ready, 15000, 'Copied server did not report readiness over IPC')
  Object.assign(run, info)
  assert.equal(run.pid, child.pid)
  assert.ok(Number.isInteger(run.port) && run.port > 0 && run.port <= 65535)
  assert.notEqual(run.port, 8642, 'must not use the live port')
  assert.deepEqual(run.exports, ['domains', 'lanAddress', 'server'])
  assert.ok(net.isIP(run.lanAddress))
  return run
}

async function stop(run) {
  if (!run.stopping) {
    run.stopping = (async () => {
      for (const socket of run.sockets) socket.destroy()
      if (!run.exited && run.child.connected) {
        run.child.send({ type: 'stop' }, () => {})
      }
      const result = await deadline(run.closed, 10000, 'Own test child did not close gracefully')
      assert.equal(result.signal, null, 'cleanup must not signal the child')
      assert.equal(result.code, 0, 'own test child should exit cleanly')
    })()
  }
  await run.stopping
}

function track(run, socket) {
  run.sockets.add(socket)
  socket.once('close', () => run.sockets.delete(socket))
}

function request(run, route = '/', { method = 'GET', headers = {}, body = '', raw = false } = {}) {
  assert.notEqual(run.port, 8642)
  assert.ok(Buffer.byteLength(body) < 64 * 1024, 'HTTP test input stays small')
  return new Promise((resolve, reject) => {
    let remotePort
    const req = http.request({
      host: '127.0.0.1', port: run.port, path: route, method, agent: false,
      headers: { Connection: 'close', ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) },
    }, (res) => {
      const chunks = []
      let size = 0
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > 1024 * 1024) res.destroy(new Error('Unexpectedly large test response'))
        else chunks.push(chunk)
      })
      res.once('error', reject)
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: raw ? Buffer.concat(chunks) : Buffer.concat(chunks).toString(), remotePort }))
    })
    req.once('socket', (socket) => {
      track(run, socket)
      socket.once('connect', () => { remotePort = socket.localPort })
    })
    req.setTimeout(8000, () => req.destroy(new Error('Own HTTP request timed out')))
    req.once('error', reject)
    req.end(body)
  })
}

async function tcp(run) {
  assert.notEqual(run.port, 8642)
  const socket = net.createConnection({ host: '127.0.0.1', port: run.port })
  track(run, socket)
  const chunks = []
  const errors = []
  let size = 0
  const closed = new Promise((resolve) => socket.once('close', () => resolve()))
  socket.on('error', (error) => errors.push(error.code || error.message))
  socket.on('data', (chunk) => {
    size += chunk.length
    if (size > 512 * 1024) socket.destroy(new Error('Unexpectedly large raw TCP response'))
    else chunks.push(chunk)
  })
  socket.setTimeout(8000, () => socket.destroy(new Error('Own raw TCP request timed out')))
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  return { socket, remotePort: socket.localPort, closed, errors, text: () => Buffer.concat(chunks).toString('latin1') }
}

async function raw(run, input) {
  assert.ok(Buffer.byteLength(input) < 64 * 1024, 'raw test input stays small')
  const peer = await tcp(run)
  peer.socket.write(input)
  await deadline(peer.closed, 10000, 'Server did not close the raw TCP connection')
  assert.deepEqual(peer.errors, [])
  await closedLog(run, peer.remotePort)
  return peer
}

function text(app, file = app.logFile) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}

function parseLines(rawText) {
  if (!rawText) return []
  assert.ok(rawText.endsWith('\n'), 'every JSON log record ends with a newline')
  return rawText.slice(0, -1).split('\n').map((line) => JSON.parse(line))
}

function entries(app) {
  return parseLines(text(app))
}

function closedLog(run, remotePort) {
  return waitFor(() => entries(run.app).find((entry) => entry.pid === run.pid && entry.event === 'tcp-close' && entry.remotePort === remotePort), 'tcp-close log')
}

function matchingRequest(app, remotePort, route, method = 'GET') {
  const found = entries(app).filter((entry) => entry.event === 'request' && entry.remotePort === remotePort)
  assert.equal(found.length, 1, 'one immediate request entry per HTTP request')
  assert.equal(found[0].route, route)
  assert.equal(found[0].method, method)
  assert.equal(found[0].ip, '127.0.0.1', 'log the real peer, not X-Forwarded-For')
  return found[0]
}

async function responseLog(run, result, route, method = 'GET') {
  await closedLog(run, result.remotePort)
  const req = matchingRequest(run.app, result.remotePort, route, method)
  const records = entries(run.app)
  const finished = records.filter((entry) => entry.pid === run.pid && entry.event === 'response' && entry.request === req.request)
  assert.equal(finished.length, 1)
  assert.equal(finished[0].status, result.status)
  for (const key of ['request', 'ip', 'remotePort', 'method', 'route']) assert.equal(finished[0][key], req[key])
  assert.ok(records.findIndex((entry) => entry.event === 'request' && entry.request === req.request && entry.pid === run.pid) < records.indexOf(finished[0]))
  assert.equal(records.some((entry) => entry.event === 'request-aborted' && entry.request === req.request && entry.pid === run.pid), false)
  return req
}

const REQUEST_KEYS = ['request', 'ip', 'remotePort', 'method', 'route']
const PEER_KEYS = ['ip', 'remotePort', 'localIp', 'port']
const SCHEMAS = {
  'server-start': ['port', 'addresses'],
  'server-stop': ['port'],
  'tcp-open': PEER_KEYS,
  'tcp-close': [...PEER_KEYS, 'hadError', 'ms'],
  'tcp-error': [...PEER_KEYS, 'error'],
  'client-error': ['ip', 'remotePort', 'error'],
  request: REQUEST_KEYS,
  response: [...REQUEST_KEYS, 'status', 'ms'],
  'request-aborted': [...REQUEST_KEYS, 'status', 'ms'],
}
const TESTED_ROUTES = new Set(['/', '/sw.js', '/ui-utils.mjs', '/ui-help.mjs', '/api/health', '/api/join', '/api/chat', '/api/state', '/api/events', '/api/host/logs', '/api/host/logs/clear', '/api/host/uploads', '/api/host/uploads/cancel', '/api/rooms', '/api/rooms/bring-back', '/api/upload/start', '/api/upload/chunk', '/api/upload/finish', '/api/file', '/api/room/zip', '/api/versions', '/api/delete', '/api/move', '/api/restore', '/api/claim', '/api/messages/delete', '/api/dm', '/api/dm/delete', '/api/dm/file', '/api/dm/file/start', '/api/dm/file/chunk', '/api/dm/file/finish', '/api/domains/claim', '/api/sessions', '/api/watch.cmd', '/api/watch.command', '/api/qr', '/api/backup', '/api/search', '/api/note', '/api/note/create', '/api/share', '/api/guest-file', '/api/share/revoke', '/api/update/apply', '/guide', 'unrecognized'])

function validate(records, runs) {
  const byPid = new Map(runs.map((run) => [run.pid, run]))
  for (const entry of records) {
    assert.match(entry.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    assert.equal(new Date(entry.at).toISOString(), entry.at)
    assert.ok(Number.isInteger(entry.pid) && byPid.has(entry.pid))
    const schema = SCHEMAS[entry.event]
    assert.ok(schema, `unexpected log event: ${entry.event}`)
    const keys = ['at', 'pid', 'event', ...schema]
    if (entry.event === 'client-error' && 'hint' in entry) {
      keys.push('hint')
      assert.equal(entry.hint, 'https-on-http-port')
    }
    assert.deepEqual(Object.keys(entry).sort(), keys.sort(), 'log only approved metadata, never bodies/headers/codes/messages')
    if ('ip' in entry) assert.equal(entry.ip, '127.0.0.1')
    if ('localIp' in entry) assert.equal(entry.localIp, '127.0.0.1')
    if ('remotePort' in entry) assert.ok(Number.isInteger(entry.remotePort) && entry.remotePort > 0 && entry.remotePort <= 65535)
    if ('port' in entry) assert.equal(entry.port, byPid.get(entry.pid).port)
    if ('ms' in entry) assert.ok(Number.isInteger(entry.ms) && entry.ms >= 0)
    if ('hadError' in entry) assert.equal(typeof entry.hadError, 'boolean')
    if ('error' in entry) assert.match(entry.error, /^(?:HPE_[A-Z_]+|E[A-Z0-9]+|UNKNOWN)$/)
    if ('request' in entry) {
      assert.ok(Number.isInteger(entry.request) && entry.request > 0)
      assert.ok(TESTED_ROUTES.has(entry.route))
      assert.ok(http.METHODS.includes(entry.method) || entry.method === 'OTHER')
    }
    if ('status' in entry) {
      if (entry.status === null) assert.equal(entry.event, 'request-aborted')
      else assert.ok(Number.isInteger(entry.status) && entry.status >= 100 && entry.status <= 599)
    }
    if ('addresses' in entry) {
      assert.ok(Array.isArray(entry.addresses))
      for (const address of entry.addresses) assert.ok(net.isIP(address))
    }
  }
}

function checkLogs(app) {
  const rawText = text(app)
  const records = parseLines(rawText)
  assert.ok(records.length)
  validate(records, app.runs)
  for (const marker of Object.values(SECRET)) assert.equal(rawText.includes(marker), false, 'no marker secret or spoofed peer may reach the log')
  for (const run of app.runs) {
    // Match a string value, not an unrelated numeric pid/port/timestamp fragment.
    assert.equal(rawText.includes(JSON.stringify(run.code)), false, 'temporary domain access code must not be logged')
    assert.equal(run.stderr.includes(WARNING), false)
  }
  return records
}

test('HTTP statuses, immediate requests, fixed routes, peer identity and secret redaction', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const start = entries(app).filter((entry) => entry.event === 'server-start')
  assert.equal(start.length, 1)
  assert.equal(start[0].port, run.port)
  assert.equal(start[0].pid, run.pid)
  await waitFor(() => run.stdout.includes(`http://${run.lanAddress}:${run.port}`), 'startup printing the actual ephemeral port')
  assert.equal(/http:\/\/[^\s]+:0(?:\s|$)/.test(run.stdout), false)

  const headers = {
    'X-Forwarded-For': SECRET.forwarded,
    'X-Test-Secret': SECRET.header,
    Authorization: `Bearer ${SECRET.header}`,
    Cookie: `test_secret=${SECRET.cookie}`,
  }
  const page = await request(run, `/?private=${SECRET.query}`, { headers })
  assert.equal(page.status, 200)
  assert.match(page.headers['content-type'], /text\/html/)
  assert.equal(page.body, fs.readFileSync(path.join(app.dir, 'index.html'), 'utf8'))
  await responseLog(run, page, '/')

  const rejected = await request(run, `/api/join?private=${SECRET.query}`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: SECRET.body, name: SECRET.body }),
  })
  assert.equal(rejected.status, 401)
  await responseLog(run, rejected, '/api/join', 'POST')

  const joined = await request(run, '/api/join', {
    method: 'POST', headers,
    body: JSON.stringify({ code: run.code, name: SECRET.body, pc: SECRET.header, remember: true }),
  })
  assert.equal(joined.status, 200)
  assert.equal(JSON.parse(joined.body).domain.code, run.code)
  assert.ok(joined.headers['set-cookie'].some((cookie) => cookie.startsWith('nexus_domain_code=')))
  await responseLog(run, joined, '/api/join', 'POST')

  const chat = await request(run, `/api/chat?code=${run.code}&private=${SECRET.query}`, {
    method: 'POST', headers: { ...headers, 'X-Nexus-Code': run.code },
    body: JSON.stringify({ text: SECRET.message, by: SECRET.body }),
  })
  assert.equal(chat.status, 200)
  assert.equal(JSON.parse(chat.body).message.text, SECRET.message)
  await responseLog(run, chat, '/api/chat', 'POST')

  for (const route of [`/${SECRET.unknown}?private=${SECRET.query}`, `/api/${SECRET.unknown}`, '/Logs/connections.txt', '/Logs/connections.previous.txt']) {
    const missing = await request(run, route, { headers: { ...headers, 'X-Nexus-Code': run.code } })
    assert.equal(missing.status, 404)
    assert.deepEqual(JSON.parse(missing.body), { error: 'Not found' })
    await responseLog(run, missing, 'unrecognized')
  }
  await stop(run)
  const records = checkLogs(app)
  const requests = records.filter((entry) => entry.event === 'request')
  assert.deepEqual(requests.map((entry) => entry.request), Array.from({ length: requests.length }, (_, index) => index + 1))
  for (const opened of records.filter((entry) => entry.event === 'tcp-open')) {
    const closed = records.filter((entry) => entry.event === 'tcp-close' && entry.remotePort === opened.remotePort)
    assert.equal(closed.length, 1)
    for (const key of PEER_KEYS) assert.equal(closed[0][key], opened[key])
    assert.equal(closed[0].hadError, false)
  }
})

test('the health check answers without a code and reveals nothing private', { timeout: 20000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  for (const headers of [
    {},
    { 'X-Nexus-Code': '0000', Cookie: `test_secret=${SECRET.cookie}` },
    { 'X-Forwarded-For': SECRET.forwarded, Authorization: `Bearer ${SECRET.header}` },
  ]) {
    const result = await request(run, `/api/health?private=${SECRET.query}`, { headers })
    assert.equal(result.status, 200)
    assert.deepEqual(JSON.parse(result.body), { ok: true, app: 'Nexus Domain' })
    await responseLog(run, result, '/api/health')
  }
  const records = checkLogs(app)
  assert.equal(records.filter((entry) => entry.event === 'request' && entry.route === '/api/health').length, 3)
})

test('SSE is logged before completion; SSE and partial-body disconnects are aborted', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const joined = await request(run, '/api/join', { method: 'POST', body: JSON.stringify({ code: run.code, name: 'Test visitor' }) })
  assert.equal(joined.status, 200)
  await responseLog(run, joined, '/api/join', 'POST')

  const stream = await tcp(run)
  stream.socket.write(`GET /api/events?code=${run.code}&secret=${SECRET.query} HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-For: ${SECRET.forwarded}\r\n\r\n`)
  await waitFor(() => stream.text().includes('data: {"type":"hello"}'), 'SSE hello')
  assert.match(stream.text(), /^HTTP\/1\.1 200 /)
  assert.match(stream.text(), /Content-Type: text\/event-stream/i)
  const eventRequest = matchingRequest(app, stream.remotePort, '/api/events')
  assert.equal(stream.socket.destroyed, false)
  assert.equal(entries(app).some((entry) => entry.request === eventRequest.request && ['response', 'request-aborted'].includes(entry.event)), false, 'request must exist while its SSE response is still open')
  stream.socket.destroy()
  await stream.closed
  await closedLog(run, stream.remotePort)
  const abortedSse = await waitFor(() => entries(app).find((entry) => entry.event === 'request-aborted' && entry.request === eventRequest.request), 'SSE abort')
  assert.equal(abortedSse.status, 200)
  assert.equal(entries(app).some((entry) => entry.event === 'response' && entry.request === eventRequest.request), false)

  const partial = await tcp(run)
  const fragment = `{"code":"${SECRET.body}`
  partial.socket.write(`POST /api/join?secret=${SECRET.query} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 256\r\nContent-Type: application/json\r\n\r\n${fragment}`)
  await waitFor(() => entries(app).find((entry) => entry.event === 'request' && entry.remotePort === partial.remotePort), 'partial request headers')
  const partialRequest = matchingRequest(app, partial.remotePort, '/api/join', 'POST')
  partial.socket.end()
  await deadline(partial.closed, 10000, 'Partial request socket did not close')
  await closedLog(run, partial.remotePort)
  const abortedPartial = await waitFor(() => entries(app).find((entry) => entry.event === 'request-aborted' && entry.request === partialRequest.request), 'partial body abort')
  assert.equal(abortedPartial.status, null, 'no response headers were sent')
  assert.equal(entries(app).some((entry) => entry.event === 'response' && entry.request === partialRequest.request), false)

  const idle = await tcp(run)
  await waitFor(() => entries(app).find((entry) => entry.event === 'tcp-open' && entry.remotePort === idle.remotePort), 'idle TCP open')
  idle.socket.end()
  await idle.closed
  const idleClose = await closedLog(run, idle.remotePort)
  assert.equal(idleClose.hadError, false)
  assert.equal(entries(app).some((entry) => entry.event === 'request' && entry.remotePort === idle.remotePort), false)
  await stop(run)
  checkLogs(app)
})

test('a real TCP reset records a safe tcp-error and errored close', { timeout: 20000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const peer = await tcp(run)
  peer.socket.write(`POST /api/join HTTP/1.1\r\nHost: localhost\r\nContent-Length: 512\r\n\r\n${SECRET.body}`)
  await waitFor(() => entries(app).find((entry) => entry.event === 'request' && entry.remotePort === peer.remotePort), 'request before reset')
  peer.socket.resetAndDestroy()
  await peer.closed
  const closed = await closedLog(run, peer.remotePort)
  const errors = entries(app).filter((entry) => entry.event === 'tcp-error' && entry.remotePort === peer.remotePort)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].error, 'ECONNRESET')
  assert.equal(closed.hadError, true)
  const req = matchingRequest(app, peer.remotePort, '/api/join', 'POST')
  const aborted = await waitFor(() => entries(app).find((entry) => entry.event === 'request-aborted' && entry.request === req.request), 'reset request abort')
  assert.equal(aborted.status, null)
  await stop(run)
  checkLogs(app)
})

for (const scenario of [
  {
    name: 'malformed HTTP gets 400 and a safe parser code without raw secrets',
    input: `GET /${SECRET.unknown}?secret=${SECRET.query} HTTP/1.1\r\nHost: localhost\r\nBad Header: ${SECRET.parser}\r\n\r\n`,
    status: 400, error: 'HPE_INVALID_HEADER_TOKEN',
  },
  {
    name: 'TLS-looking bytes get 400, close, and only an https-on-http-port hint',
    input: Buffer.concat([Buffer.from([0x16, 0x03, 0x01, 0x00, 0x30]), Buffer.from(SECRET.tls)]),
    status: 400, error: 'HPE_INVALID_METHOD', hint: 'https-on-http-port',
  },
  {
    name: 'oversized headers preserve 431 and close without logging their contents',
    input: `GET / HTTP/1.1\r\nHost: localhost\r\nX-Private: ${SECRET.parser}${'x'.repeat(32768)}\r\n\r\n`,
    status: 431, error: 'HPE_HEADER_OVERFLOW',
  },
]) {
  test(scenario.name, { timeout: 20000 }, async (t) => {
    const app = fixture(t)
    const run = await launch(app)
    const peer = await raw(run, scenario.input)
    assert.match(peer.text(), new RegExp(`^HTTP/1\\.1 ${scenario.status} `))
    assert.match(peer.text(), /\r\nConnection: close\r\n/i)
    assert.match(peer.text(), /\r\nContent-Length: 0\r\n\r\n$/i)
    const errors = entries(app).filter((entry) => entry.event === 'client-error' && entry.remotePort === peer.remotePort)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].error, scenario.error)
    assert.equal(errors[0].hint, scenario.hint)
    assert.equal(entries(app).some((entry) => entry.event === 'request' && entry.remotePort === peer.remotePort), false)
    const healthy = await request(run)
    assert.equal(healthy.status, 200, 'parser failure must not stop sharing')
    await responseLog(run, healthy, '/')
    await stop(run)
    checkLogs(app)
  })
}

test('URL parsing failures return a logged 400 without exposing the address', { timeout: 20000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const peer = await raw(run, `GET http://[${SECRET.unknown}]/?secret=${SECRET.query} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`)
  assert.match(peer.text(), /^HTTP\/1\.1 400 /)
  await responseLog(run, { remotePort: peer.remotePort, status: 400 }, 'unrecognized')
  assert.equal(entries(app).some((entry) => entry.event === 'client-error' && entry.remotePort === peer.remotePort), false, 'exercise URL parsing, not HTTP parser rejection')
  await stop(run)
  checkLogs(app)
})

test('a test-owned malformed data file safely induces a logged 500', { timeout: 20000 }, async (t) => {
  const app = fixture(t, ({ dir }) => {
    const state = path.join(dir, 'Domains', 'Main', 'Rooms', 'Shared', 'state')
    fs.mkdirSync(state, { recursive: true })
    // Valid JSON with an invalid collection shape: startup stats still work,
    // while GET /api/state throws inside the handler's existing catch boundary.
    fs.writeFileSync(path.join(state, 'messages.json'), JSON.stringify({ private: SECRET.data }))
  })
  const run = await launch(app)
  const failed = await request(run, `/api/state?code=${run.code}&secret=${SECRET.query}`)
  assert.equal(failed.status, 500)
  assert.match(JSON.parse(failed.body).error, /slice.*not a function/)
  await responseLog(run, failed, '/api/state')
  const healthy = await request(run)
  assert.equal(healthy.status, 200)
  await responseLog(run, healthy, '/')
  await stop(run)
  checkLogs(app)
})

test('connection logs append across graceful launches of the same temp app', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const first = await launch(app)
  const firstPage = await request(first)
  assert.equal(firstPage.status, 200)
  await responseLog(first, firstPage, '/')
  await stop(first)
  const before = text(app)
  assert.equal(entries(app).at(-1).event, 'server-stop')

  const second = await launch(app)
  assert.notEqual(second.pid, first.pid)
  assert.equal(second.code, first.code, 'only the test domain persists between launches')
  assert.ok(text(app).startsWith(before), 'restart must not truncate or rewrite existing lines')
  const secondPage = await request(second)
  assert.equal(secondPage.status, 200)
  await responseLog(second, secondPage, '/')
  await stop(second)
  assert.ok(text(app).startsWith(before))
  const records = checkLogs(app)
  assert.deepEqual(records.filter((entry) => entry.event === 'server-start').map((entry) => entry.pid), [first.pid, second.pid])
  assert.deepEqual(records.filter((entry) => entry.event === 'server-stop').map((entry) => entry.pid), [first.pid, second.pid])
  assert.deepEqual(records.filter((entry) => entry.event === 'request').map((entry) => entry.request), [1, 1])
  assert.deepEqual(fs.readdirSync(app.logDir), ['connections.txt'])
})

function assertRotation(app, runs) {
  assert.deepEqual(fs.readdirSync(app.logDir).sort(), ['connections.previous.txt', 'connections.txt'])
  const previous = text(app, app.previousFile)
  const current = text(app)
  const previousBytes = Buffer.byteLength(previous)
  const currentBytes = Buffer.byteLength(current)
  assert.ok(previousBytes > 0 && previousBytes <= MAX_LOG_BYTES)
  assert.ok(currentBytes > 0 && currentBytes <= MAX_LOG_BYTES)
  const firstLineBytes = Buffer.byteLength(current.slice(0, current.indexOf('\n') + 1))
  assert.ok(previousBytes + firstLineBytes > MAX_LOG_BYTES, 'rotate only when the next complete UTF-8 JSON line would exceed exactly 2 MiB')
  const previousRecords = parseLines(previous)
  validate(previousRecords.filter((entry) => !entry.fixture), runs)
  validate(parseLines(current), runs)
  return previousRecords
}

test('2 MiB rotation preserves complete lines and replaces only the oldest generation', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  fs.mkdirSync(app.logDir)
  fs.writeFileSync(app.logFile, '')
  fs.writeFileSync(app.previousFile, '{"fixture":"older-generation"}\n')
  let previousMarker = 'older-generation'
  for (const marker of ['first-generation', 'second-generation']) {
    const remaining = MAX_LOG_BYTES - 4096 - fs.statSync(app.logFile).size
    fs.appendFileSync(app.logFile, JSON.stringify({ fixture: marker }).padEnd(remaining - 1, ' ') + '\n')
    const run = await launch(app)
    assert.equal(entries(app).at(-1).event, 'server-start')
    assert.ok(parseLines(text(app, app.previousFile)).some((entry) => entry.fixture === previousMarker))
    let rotated = false
    for (let index = 0; index < 16; index += 1) {
      const result = await request(run)
      assert.equal(result.status, 200)
      await closedLog(run, result.remotePort)
      const size = fs.statSync(app.logFile).size
      assert.ok(size <= MAX_LOG_BYTES)
      if (size < MAX_LOG_BYTES - 4096) {
        rotated = true
        break
      }
    }
    assert.equal(rotated, true, 'a few requests cross the prefilled boundary')
    await stop(run)
    const previous = assertRotation(app, app.runs)
    assert.ok(previous.some((entry) => entry.fixture === marker))
    assert.equal(previous.some((entry) => entry.fixture === previousMarker), false)
    checkLogs(app)
    previousMarker = marker
  }
})

test('a Logs file instead of a directory warns once but sharing continues', { timeout: 20000 }, async (t) => {
  const blocker = 'test-owned Logs blocker'
  const app = fixture(t, (owned) => fs.writeFileSync(owned.logDir, blocker))
  const run = await launch(app)
  const page = await request(run)
  assert.equal(page.status, 200)
  const rejected = await request(run, '/api/join', { method: 'POST', body: JSON.stringify({ code: SECRET.body }) })
  assert.equal(rejected.status, 401)
  const joined = await request(run, '/api/join', { method: 'POST', body: JSON.stringify({ code: run.code, name: 'Test visitor' }) })
  assert.equal(joined.status, 200)
  const peer = await tcp(run)
  peer.socket.write(`GET / HTTP/1.1\r\nBad Header: ${SECRET.parser}\r\n\r\n`)
  await deadline(peer.closed, 10000, 'Parser rejection must still close when logging fails')
  assert.match(peer.text(), /^HTTP\/1\.1 400 /)
  const again = await request(run)
  assert.equal(again.status, 200)
  await stop(run)
  assert.equal(run.stderr.split(WARNING).length - 1, 1, 'startup, TCP, request, response and stop failures share one warning')
  assert.match(run.stderr, /sharing continues/)
  for (const marker of Object.values(SECRET)) assert.equal(run.stderr.includes(marker), false)
  assert.equal(fs.readFileSync(app.logDir, 'utf8'), blocker)
  assert.equal(fs.existsSync(app.logFile), false)
})

function post(run, route, body, code = run.code) {
  return request(run, route, { method: 'POST', headers: { 'X-Nexus-Code': code, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}

function putPiece(run, id, offset, bytes, code = run.code, room = 'Shared') {
  return request(run, `/api/upload/chunk?room=${encodeURIComponent(room)}&id=${id}&offset=${offset}`, {
    method: 'PUT', headers: { 'X-Nexus-Code': code, 'Content-Type': 'application/octet-stream' }, body: bytes,
  })
}

test('a file sent in pieces resumes after a lost piece and finishes once', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const start = await post(run, '/api/upload/start', { name: 'plan.docx', size: 10 })
  assert.equal(start.status, 200)
  const begun = JSON.parse(start.body)
  assert.equal(begun.received, 0)
  assert.equal(begun.key, 'Documents/plan.docx')
  await responseLog(run, start, '/api/upload/start', 'POST')

  const first = await putPiece(run, begun.id, 0, 'hello')
  assert.equal(first.status, 200)
  assert.equal(JSON.parse(first.body).received, 5)
  await responseLog(run, first, '/api/upload/chunk', 'PUT')
  // The answer was lost on the way back, so the browser sends the same piece again.
  const again = await putPiece(run, begun.id, 0, 'hello')
  assert.equal(again.status, 409)
  assert.equal(JSON.parse(again.body).received, 5)
  await responseLog(run, again, '/api/upload/chunk', 'PUT')

  const early = await post(run, '/api/upload/finish', { id: begun.id })
  assert.equal(early.status, 409)
  assert.equal(JSON.parse(early.body).received, 5)

  const resumed = await post(run, '/api/upload/start', { name: 'plan.docx', size: 10, resume: begun.id })
  assert.equal(resumed.status, 200)
  assert.deepEqual(JSON.parse(resumed.body).id, begun.id)
  assert.equal(JSON.parse(resumed.body).received, 5)
  const rest = await putPiece(run, begun.id, 5, 'world')
  assert.equal(rest.status, 200)
  const over = await putPiece(run, begun.id, 10, '!')
  assert.equal(over.status, 400)

  const done = await post(run, '/api/upload/finish', { id: begun.id })
  assert.equal(done.status, 200)
  const saved = JSON.parse(done.body)
  assert.equal(saved.rev, 1)
  assert.equal(saved.size, 10)
  assert.equal(fs.readFileSync(path.join(app.dir, 'Domains', 'Main', 'Rooms', 'Shared', 'Library', 'Documents', 'plan.docx'), 'utf8'), 'helloworld')
  const repeated = await post(run, '/api/upload/finish', { id: begun.id })
  assert.equal(repeated.status, 200)
  assert.equal(JSON.parse(repeated.body).repeated, true)
  assert.equal(JSON.parse(repeated.body).rev, 1)

  const unknown = await putPiece(run, 'a'.repeat(32), 0, 'x')
  assert.equal(unknown.status, 404)
  const noCode = await putPiece(run, begun.id, 0, 'x', '0000')
  assert.equal(noCode.status, 401)
  const tooBig = await post(run, '/api/upload/start', { name: 'huge.bin', size: 3 * 1024 * 1024 * 1024 })
  assert.equal(tooBig.status, 413)
  const parts = fs.readdirSync(path.join(app.dir, 'Domains', 'Main', 'Rooms', 'Shared', 'state', 'uploads'))
  assert.deepEqual(parts, [], 'a finished upload leaves no partial behind')
  checkLogs(app)
})

// A join is the only way to obtain a name the server believes: it answers with
// a signed session cookie, and later requests carry that cookie instead of a
// name in a header - which the server now ignores by design.
const sessionCache = new WeakMap()

async function sessionAs(run, name, pc = 'computer') {
  let perRun = sessionCache.get(run)
  if (!perRun) {
    perRun = new Map()
    sessionCache.set(run, perRun)
  }
  if (perRun.has(name)) return perRun.get(name)
  const joined = await request(run, '/api/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: run.code, name, pc, remember: true }),
  })
  assert.equal(joined.status, 200, joined.body)
  const cookies = [].concat(joined.headers['set-cookie'] || [])
  const session = cookies.map((line) => line.split(';')[0]).find((line) => line.startsWith('nexus_domain_session='))
  assert.ok(session, 'a join must issue a signed session cookie')
  perRun.set(name, session)
  return session
}

async function postAs(run, name, route, body) {
  const cookie = await sessionAs(run, name)
  return request(run, route, {
    method: 'POST',
    headers: { 'X-Nexus-Code': run.code, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function putDmPiece(run, name, other, id, offset, bytes) {
  const cookie = await sessionAs(run, name)
  return request(run, `/api/dm/file/chunk?with=${encodeURIComponent(other)}&id=${id}&offset=${offset}`, {
    method: 'PUT', headers: { 'X-Nexus-Code': run.code, Cookie: cookie, 'Content-Type': 'application/octet-stream' }, body: bytes,
  })
}

async function getDmFile(run, name, other, id) {
  const cookie = await sessionAs(run, name)
  return request(run, `/api/dm/file?with=${encodeURIComponent(other)}&id=${encodeURIComponent(id)}`, {
    headers: { 'X-Nexus-Code': run.code, Cookie: cookie },
  })
}

function dmBlob(app, a, b, id) {
  const folder = [a.toLowerCase(), b.toLowerCase()].sort().map(encodeURIComponent).join('&')
  return path.join(app.dir, 'Domains', 'Main', 'Hub', 'dm-files', folder, 'Files', id)
}

test('a private direct-message file travels in pieces and only the pair can reach it', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)

  const start = await postAs(run, 'Pel', '/api/dm/file/start', { to: 'Ana', name: 'cover.png', size: 10 })
  assert.equal(start.status, 200)
  const begun = JSON.parse(start.body)
  assert.equal(begun.received, 0)
  assert.match(begun.id, /^[a-f0-9]{32}$/)
  await responseLog(run, start, '/api/dm/file/start', 'POST')

  const first = await putDmPiece(run, 'Pel', 'Ana', begun.id, 0, 'hello')
  assert.equal(first.status, 200)
  assert.equal(JSON.parse(first.body).received, 5)
  await responseLog(run, first, '/api/dm/file/chunk', 'PUT')
  const again = await putDmPiece(run, 'Pel', 'Ana', begun.id, 0, 'hello')
  assert.equal(again.status, 409)
  assert.equal(JSON.parse(again.body).received, 5)

  const early = await postAs(run, 'Pel', '/api/dm/file/finish', { to: 'Ana', id: begun.id })
  assert.equal(early.status, 409)

  const resumed = await postAs(run, 'Pel', '/api/dm/file/start', { to: 'Ana', name: 'cover.png', size: 10, resume: begun.id })
  assert.equal(JSON.parse(resumed.body).id, begun.id)
  assert.equal(JSON.parse(resumed.body).received, 5)
  const rest = await putDmPiece(run, 'Pel', 'Ana', begun.id, 5, 'world')
  assert.equal(rest.status, 200)

  const done = await postAs(run, 'Pel', '/api/dm/file/finish', { to: 'Ana', id: begun.id })
  assert.equal(done.status, 200)
  const sent = JSON.parse(done.body)
  assert.equal(sent.message.from, 'Pel')
  assert.equal(sent.message.to, 'Ana')
  assert.equal(sent.message.file.name, 'cover.png')
  assert.equal(sent.message.file.size, 10)
  const fileId = sent.message.file.id
  assert.equal(fileId, begun.id)
  const blob = dmBlob(app, 'Pel', 'Ana', fileId)
  assert.equal(fs.readFileSync(blob, 'utf8'), 'helloworld')
  await responseLog(run, done, '/api/dm/file/finish', 'POST')

  const repeated = await postAs(run, 'Pel', '/api/dm/file/finish', { to: 'Ana', id: begun.id })
  assert.equal(repeated.status, 200)
  assert.equal(JSON.parse(repeated.body).message.id, sent.message.id, 'a retried finish does not post it twice')

  const forAna = await getDmFile(run, 'Ana', 'Pel', fileId)
  assert.equal(forAna.status, 200)
  assert.equal(forAna.body, 'helloworld')
  assert.match(forAna.headers['content-disposition'], /attachment/)
  await responseLog(run, forAna, '/api/dm/file')
  const forPel = await getDmFile(run, 'Pel', 'Ana', fileId)
  assert.equal(forPel.status, 200)
  assert.equal(forPel.body, 'helloworld')

  const outsider = await getDmFile(run, 'Zed', 'Ana', fileId)
  assert.equal(outsider.status, 404)
  const claim = await postAs(run, 'Zed', '/api/domains/claim', {})
  assert.equal(claim.status, 200)
  assert.equal((await getDmFile(run, 'Zed', 'Pel', fileId)).status, 404, 'even the domain runner reaches nothing')
  assert.equal((await getDmFile(run, 'Zed', 'Ana', fileId)).status, 404)

  const thread = await request(run, '/api/dm?with=Ana', { headers: { 'X-Nexus-Code': run.code, Cookie: await sessionAs(run, 'Pel') } })
  assert.equal(thread.status, 200)
  const messages = JSON.parse(thread.body).messages
  assert.equal(messages.length, 1)
  assert.equal(messages[0].file.id, fileId)

  const refused = await postAs(run, 'Ana', '/api/dm/delete', { with: 'Pel', id: sent.message.id })
  assert.equal(refused.status, 403)
  assert.ok(fs.existsSync(blob), 'a refused take-back leaves the file alone')
  const taken = await postAs(run, 'Pel', '/api/dm/delete', { with: 'Ana', id: sent.message.id })
  assert.equal(taken.status, 200)
  assert.equal(fs.existsSync(blob), false, 'taking it back leaves nothing on disk')
  assert.equal((await getDmFile(run, 'Ana', 'Pel', fileId)).status, 404)

  // Even a valid session is nothing without the code: the door needs both.
  const noCode = await request(run, `/api/dm/file?with=Ana&id=${fileId}`, { headers: { Cookie: await sessionAs(run, 'Ana') } })
  assert.equal(noCode.status, 401)

  await stop(run)
  checkLogs(app)
})

test('a scratch room keeps what it held across a restart and brings it back on request', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const made = await post(run, '/api/rooms', { name: 'Scratch', permanent: false })
  assert.equal(made.status, 200)
  const start = await post(run, '/api/upload/start', { room: 'Scratch', name: 'drop.txt', size: 4 })
  const begun = JSON.parse(start.body)
  assert.equal((await putPiece(run, begun.id, 0, 'data', run.code, 'Scratch')).status, 200)
  assert.equal((await post(run, '/api/upload/finish', { room: 'Scratch', id: begun.id })).status, 200)
  await stop(run)

  const again = await launch(app)
  const rooms = await request(again, '/api/rooms', { headers: { 'X-Nexus-Code': again.code } })
  assert.equal(rooms.status, 200)
  const scratch = JSON.parse(rooms.body).rooms.find((room) => room.slug === 'Scratch')
  assert.equal(scratch.files, 0)
  assert.equal(scratch.lastCleared.files, 1)
  const saved = path.join(app.dir, 'Domains', 'Main', 'Cleared scratch', scratch.lastCleared.folder, 'Library', 'Documents', 'drop.txt')
  assert.equal(fs.readFileSync(saved, 'utf8'), 'data')
  const back = await post(again, '/api/rooms/bring-back', { slug: 'Scratch' })
  assert.equal(back.status, 200)
  assert.equal(JSON.parse(back.body).files, 1)
  assert.equal(fs.readFileSync(path.join(app.dir, 'Domains', 'Main', 'Rooms', 'Scratch', 'Library', 'Documents', 'drop.txt'), 'utf8'), 'data')
  const missing = await post(again, '/api/rooms/bring-back', { slug: 'Shared' })
  assert.equal(missing.status, 404)
  checkLogs(app)
})

test('the connection log is readable only from the host and only with a code', { timeout: 20000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const state = await request(run, '/api/state', { headers: { 'X-Nexus-Code': run.code } })
  assert.equal(JSON.parse(state.body).server.isHost, true)
  const noCode = await request(run, '/api/host/logs')
  assert.equal(noCode.status, 401)
  const logs = await request(run, '/api/host/logs?view=others', { headers: { 'X-Nexus-Code': run.code } })
  assert.equal(logs.status, 200)
  const seen = JSON.parse(logs.body)
  assert.equal(seen.view, 'others')
  assert.deepEqual(seen.peers, [], 'loopback tests are this computer, never another peer')
  assert.equal(seen.entries.length, 0)
  assert.ok(seen.total > 0)
  assert.equal(logs.body.includes(run.code), false)
  const problems = await request(run, '/api/host/logs?view=problems', { headers: { 'X-Nexus-Code': run.code } })
  assert.equal(problems.status, 200)
  assert.ok(JSON.parse(problems.body).entries.every((entry) => entry.status === 401 || entry.event === 'request-aborted'))
  const all = await request(run, '/api/host/logs?view=nonsense', { headers: { 'X-Nexus-Code': run.code } })
  assert.equal(JSON.parse(all.body).view, 'all')
  assert.ok(JSON.parse(all.body).entries.length > 1)
  assert.ok(JSON.parse(all.body).entries[0].at >= JSON.parse(all.body).entries[1].at, 'newest first')
  await responseLog(run, logs, '/api/host/logs')
  checkLogs(app)
})

test('the host offers a stable name address beside the changing number', { timeout: 20000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const state = await request(run, '/api/state', { headers: { 'X-Nexus-Code': run.code } })
  assert.equal(state.status, 200)
  const server = JSON.parse(state.body).server
  const shortName = os.hostname().split('.')[0]
  assert.equal(server.hostName, shortName)
  assert.equal(server.nameAddress, `http://${shortName}:${run.port}`)
  assert.notEqual(server.nameAddress, server.address, 'the name is an alternative to the number, not the same string')
  await responseLog(run, state, '/api/state')
  checkLogs(app)
})

// Read the downloaded archive back through its central directory, the way a
// computer would when it opens the file the browser saved.
function zipFiles(zip) {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  assert.ok(eocd >= 0, 'the archive ends with a directory of its contents')
  const count = zip.readUInt16LE(eocd + 10)
  let p = zip.readUInt32LE(eocd + 16)
  const files = {}
  for (let i = 0; i < count; i += 1) {
    assert.equal(zip.readUInt32LE(p), 0x02014b50, 'every entry is described')
    const method = zip.readUInt16LE(p + 10)
    const crc = zip.readUInt32LE(p + 16)
    const comp = zip.readUInt32LE(p + 20)
    const uncomp = zip.readUInt32LE(p + 24)
    const nameLen = zip.readUInt16LE(p + 28)
    const localStart = zip.readUInt32LE(p + 42)
    assert.equal(zip.readUInt32LE(localStart), 0x04034b50, 'every entry has its own record at the front')
    const name = zip.slice(p + 46, p + 46 + nameLen).toString('utf8')
    const dataStart = localStart + 30 + zip.readUInt16LE(localStart + 26) + zip.readUInt16LE(localStart + 28)
    const raw = zip.slice(dataStart, dataStart + comp)
    const bytes = method === 0 ? raw : zlib.inflateRawSync(raw)
    assert.equal(bytes.length, uncomp, `the whole file arrives for ${name}`)
    assert.equal(zlib.crc32(bytes) >>> 0, crc, `nothing is corrupted inside ${name}`)
    files[name] = bytes.toString('utf8')
    p += 46 + nameLen + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32)
  }
  return files
}

test('the code picture and the backup travel only to a joined computer', { timeout: 20000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const joined = { 'X-Nexus-Code': run.code }
  const firstDomain = fs.readdirSync(path.join(app.dir, 'Domains'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory()).map((entry) => entry.name)[0]
  assert.ok(firstDomain, 'a fresh copy still makes its own domain')
  const markerName = `Domains/${firstDomain}/backup-marker.txt`
  fs.writeFileSync(path.join(app.dir, 'Domains', firstDomain, 'backup-marker.txt'), 'the one thing that must travel')

  assert.equal((await request(run, `/api/qr?text=${encodeURIComponent(run.lanAddress)}`)).status, 401, 'no code, no picture')
  assert.equal((await request(run, '/api/backup')).status, 401, 'no code, no backup')

  const qr = await request(run, `/api/qr?text=${encodeURIComponent(run.lanAddress)}`, { headers: joined })
  assert.equal(qr.status, 200)
  assert.match(qr.headers['content-type'], /^image\/svg\+xml/)
  assert.ok(qr.body.startsWith('<svg'))
  assert.ok(qr.body.includes('<rect'), 'the picture is made of the dark squares')
  const spoof = await request(run, `/api/qr?text=${encodeURIComponent('<script>alert(SECRET)</script>')}`, { headers: joined })
  assert.equal(spoof.status, 200)
  for (const word of ['script', 'alert', 'SECRET']) assert.equal(spoof.body.includes(word), false, `a code picture never repeats what it was handed: ${word}`)
  assert.equal((await request(run, '/api/qr', { headers: joined })).status, 400, 'an empty picture is refused')

  const zip = await request(run, '/api/backup', { headers: joined, raw: true })
  assert.equal(zip.status, 200)
  assert.equal(zip.headers['content-type'], 'application/zip')
  assert.match(zip.headers['content-disposition'], /^attachment; filename="nexus-domain-backup-\d{8}\.zip"$/, 'it saves as a zip with the day in its name')
  assert.equal(zip.headers['cache-control'], 'no-store')
  const files = zipFiles(zip.body)
  assert.equal(files[markerName], 'the one thing that must travel', 'what is in the domains folder is in the backup')
  assert.ok(Object.keys(files).every((name) => name.startsWith('Domains/') || name.startsWith('Retired domains/')), 'a backup only ever holds the domain folders')

  await responseLog(run, qr, '/api/qr')
  await responseLog(run, zip, '/api/backup')
  checkLogs(app)
})

test('search finds a known file name and message text', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const joined = { 'X-Nexus-Code': run.code }

  // Short queries return empty.
  const short = await request(run, '/api/search?q=a', { headers: joined })
  assert.equal(short.status, 200)
  assert.deepEqual(JSON.parse(short.body), { files: [], messages: [] })

  // No code means no search.
  assert.equal((await request(run, '/api/search?q=anything')).status, 401)

  // A note file whose name carries a unique token.
  const noteName = 'search-token-note.txt'
  const created = await postAs(run, 'Ada', '/api/note/create?room=Shared', { name: noteName })
  assert.equal(created.status, 200)

  // A message carrying a unique token.
  const said = await postAs(run, 'Ada', '/api/chat?room=Shared', { text: 'search-token in a message' })
  assert.equal(said.status, 200)

  const found = await request(run, '/api/search?q=search-token', { headers: joined })
  assert.equal(found.status, 200)
  const data = JSON.parse(found.body)
  assert.ok(data.files.some((file) => file.name === noteName), 'the note file name is found')
  assert.ok(data.messages.some((message) => /search-token in a message/.test(message.text)), 'the message text is found')

  await stop(run)
  checkLogs(app)
})

test('a guest link downloads a file without a code and dies when expired or revoked', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)

  const created = await postAs(run, 'Ada', '/api/note/create?room=Shared', { name: 'guest-link-note.txt' })
  assert.equal(created.status, 200)

  // Mint a link that lasts an hour.
  const minted = await post(run, '/api/share', { key: 'Notes/guest-link-note.txt', expiresIn: 3600 })
  assert.equal(minted.status, 200)
  const mintedData = JSON.parse(minted.body)
  assert.ok(mintedData.token)
  assert.ok(mintedData.url)
  assert.ok(mintedData.expiresAt)

  // The link downloads the file with no access code at all.
  const downloaded = await request(run, `/api/guest-file?token=${encodeURIComponent(mintedData.token)}`)
  assert.equal(downloaded.status, 200)

  // An expired link is refused.
  const short = await post(run, '/api/share', { key: 'Notes/guest-link-note.txt', expiresIn: 1 })
  assert.equal(short.status, 200)
  const shortToken = JSON.parse(short.body).token
  await new Promise((resolve) => setTimeout(resolve, 1500))
  const expired = await request(run, `/api/guest-file?token=${encodeURIComponent(shortToken)}`)
  assert.equal(expired.status, 404)

  // A revoked link is refused.
  const revoked = await post(run, '/api/share', { key: 'Notes/guest-link-note.txt', expiresIn: 3600 })
  assert.equal(revoked.status, 200)
  const revokedToken = JSON.parse(revoked.body).token
  const revoke = await post(run, '/api/share/revoke', { token: revokedToken })
  assert.equal(revoke.status, 200)
  const afterRevoke = await request(run, `/api/guest-file?token=${encodeURIComponent(revokedToken)}`)
  assert.equal(afterRevoke.status, 404)

  // An unknown token is refused.
  const unknown = await request(run, '/api/guest-file?token=does-not-exist')
  assert.equal(unknown.status, 404)

  await stop(run)
  checkLogs(app)
})

test('eight wrong codes from one address closes the door for a while', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const guess = () => request(run, '/api/join', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '0000' }),
  })
  for (let i = 0; i < 10; i++) assert.equal((await request(run, '/api/state')).status, 401, 'a page load with no code is not a guess')
  for (let i = 1; i <= 7; i++) assert.equal((await guess()).status, 401, `guess ${i} is refused on its own`)
  const locked = await guess()
  assert.equal(locked.status, 429)
  assert.match(JSON.parse(locked.body).error, /Too many wrong codes/)
  assert.ok(Number(locked.headers['retry-after']) > 0, 'the wait is stated so the person knows it is not broken')
  // The cool-down belongs to the address, so even a code that would work waits.
  const blocked = await request(run, '/api/state', { headers: { 'X-Nexus-Code': run.code } })
  assert.equal(blocked.status, 429, 'guessing through the ordinary routes is the same offence')
  checkLogs(app)
})

test('the right code forgets the wrong ones that came before it', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const guess = () => request(run, '/api/join', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '0000' }),
  })
  for (let i = 0; i < 7; i++) assert.equal((await guess()).status, 401)
  const joined = await request(run, '/api/join', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: run.code, name: 'Test visitor' }),
  })
  assert.equal(joined.status, 200)
  for (let i = 1; i <= 7; i++) assert.equal((await guess()).status, 401, `guess ${i} after a real join starts from nothing`)
  checkLogs(app)
})

test('a file in a room answers to the person who put it there', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const key = 'Documents/plan.txt'
  const lib = path.join(app.dir, 'Domains', 'Main', 'Rooms', 'Shared', 'Library', 'Documents', 'plan.txt')
  const putFile = async (name, bytes) => request(run, `/api/file?room=Shared&key=${encodeURIComponent(key)}`, {
    method: 'PUT', headers: { 'X-Nexus-Code': run.code, Cookie: await sessionAs(run, name), 'Content-Type': 'application/octet-stream' }, body: bytes,
  })
  assert.equal((await putFile('Ada', 'first')).status, 200)
  assert.equal((await putFile('Ada', 'second')).status, 200)

  const versions = await request(run, `/api/versions?room=Shared&key=${encodeURIComponent(key)}`, { headers: { 'X-Nexus-Code': run.code, Cookie: await sessionAs(run, 'Bob') } })
  const versionId = JSON.parse(versions.body).versions[0].id

  assert.equal((await postAs(run, 'Bob', '/api/move?room=Shared', { key, category: 'Photos' })).status, 403)
  assert.equal((await postAs(run, 'Bob', '/api/restore?room=Shared', { key, versionId })).status, 403)
  const refused = await postAs(run, 'Bob', '/api/delete?room=Shared', { key })
  assert.equal(refused.status, 403)
  assert.match(JSON.parse(refused.body).error, /Ada/, 'the refusal names who to ask')
  assert.equal(fs.readFileSync(lib, 'utf8'), 'second', 'a refusal leaves the file exactly where it was')

  // Rooms hold work that came in before anybody's name was kept; that stays reachable.
  const legacy = path.join(app.dir, 'Domains', 'Main', 'Rooms', 'Shared', 'Library', 'Documents', 'legacy.txt')
  fs.writeFileSync(legacy, 'older than names')
  assert.equal((await postAs(run, 'Bob', '/api/delete?room=Shared', { key: 'Documents/legacy.txt' })).status, 200)

  assert.equal((await postAs(run, 'Ada', '/api/delete?room=Shared', { key })).status, 200)
  assert.equal(fs.existsSync(lib), false, 'the owner of the file can take it away')

  // The person who runs the room may tidy what is not theirs, and nobody else may.
  assert.equal((await putFile('Ada', 'third')).status, 200)
  assert.equal((await postAs(run, 'Bob', '/api/claim?room=Shared', {})).status, 200)
  assert.equal((await postAs(run, 'Bob', '/api/delete?room=Shared', { key })).status, 200)
  checkLogs(app)
})

test('a room message can only be taken back by the person who said it', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const said = await postAs(run, 'Ada', '/api/chat?room=Shared', { text: 'HELPER_TOKEN_KEEP_OUT_OF_LOGS' })
  assert.equal(said.status, 200)
  const id = JSON.parse(said.body).message.id
  const refused = await postAs(run, 'Bob', '/api/messages/delete?room=Shared', { id })
  assert.equal(refused.status, 403)
  const own = await postAs(run, 'Ada', '/api/messages/delete?room=Shared', { id })
  assert.equal(own.status, 200)
  assert.equal(text(app).includes('HELPER_TOKEN_KEEP_OUT_OF_LOGS'), false, 'what was said, and what was taken back, stay out of the connection log')
  checkLogs(app)
})

test('a name claimed only in a header is not believed', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)

  // Joining as Ana issues the only identity this server will accept for Ana.
  const ana = await sessionAs(run, 'Ana')

  // A request carrying Ana's session but asserting Bob in a header is Ana:
  // the signed session decides, the header is decoration.
  const spoofed = await request(run, '/api/state', {
    headers: { 'X-Nexus-Code': run.code, Cookie: ana, 'X-Nexus-User': 'Bob', 'X-Nexus-Pc': 'Bob laptop' },
  })
  assert.equal(spoofed.status, 200)
  const who = JSON.parse(spoofed.body).who
  assert.equal(who.name, 'Ana')
  assert.equal(who.pc, 'computer')

  // A request with no session at all is nobody, whatever name it asserts.
  const bare = await request(run, '/api/state', {
    headers: { 'X-Nexus-Code': run.code, 'X-Nexus-User': 'Bob' },
  })
  assert.equal(bare.status, 200)
  assert.equal(JSON.parse(bare.body).who.name, 'someone')

  // Chat goes out under the session's name, not the header's.
  const said = await request(run, '/api/chat?room=Shared', {
    method: 'POST',
    headers: { 'X-Nexus-Code': run.code, Cookie: ana, 'X-Nexus-User': 'Bob', 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'this is Ana speaking' }),
  })
  assert.equal(said.status, 200)
  assert.equal(JSON.parse(said.body).message.by, 'Ana')

  // Direct messages are pointed by the session's name: with no session there
  // is no name, so there are no threads to read - the header gets nobody's.
  const dm = await request(run, '/api/dm?with=Ana', {
    headers: { 'X-Nexus-Code': run.code, 'X-Nexus-User': 'Ana' },
  })
  assert.equal(dm.status, 200)
  assert.deepEqual(JSON.parse(dm.body).messages, [])

  await stop(run)
  checkLogs(app)
})

test('every join issues a signed session, remembered or not', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)

  const once = await request(run, '/api/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: run.code, name: 'Cara', pc: 'Bench', remember: false }),
  })
  assert.equal(once.status, 200)
  const cookies = [].concat(once.headers['set-cookie'] || [])
  const session = cookies.find((line) => line.startsWith('nexus_domain_session='))
  assert.ok(session, 'even a not-remembered join gets a session for this tab')
  assert.ok(session.includes('HttpOnly'), 'page script cannot read the session cookie')
  assert.equal(cookies.some((line) => line.startsWith('nexus_domain_code=')), false, 'remember: false still skips the door cookie')

  // The session alone names the sender - no name header anywhere.
  const state = await request(run, '/api/state', {
    headers: { 'X-Nexus-Code': run.code, Cookie: session.split(';')[0] },
  })
  assert.equal(state.status, 200)
  assert.equal(JSON.parse(state.body).who.name, 'Cara')
  assert.equal(JSON.parse(state.body).who.pc, 'Bench')

  await stop(run)
  checkLogs(app)
})

test('a tampered, forged or expired session is treated as nobody', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const value = (await sessionAs(run, 'Ana')).split('=', 2)[1]
  const [version, payload, signature] = value.split('.')

  const stateWith = async (cookieValue) => {
    const res = await request(run, '/api/state', {
      headers: { 'X-Nexus-Code': run.code, Cookie: `nexus_domain_session=${cookieValue}` },
    })
    assert.equal(res.status, 200)
    return JSON.parse(res.body).who.name
  }

  // Swap the name inside the payload, keep the real signature.
  const forgedPayload = Buffer.from(JSON.stringify({ n: 'Mallory', p: 'laptop', e: Date.now() + 86400000 })).toString('base64url')
  assert.equal(await stateWith(`${version}.${forgedPayload}.${signature}`), 'someone')

  // Flip one character of the signature.
  const flipped = signature[0] === 'A' ? `B${signature.slice(1)}` : `A${signature.slice(1)}`
  assert.equal(await stateWith(`${version}.${payload}.${flipped}`), 'someone')

  // Truncated, missing and plain garbage tokens are nobody too.
  assert.equal(await stateWith(`${version}.${payload}`), 'someone')
  assert.equal(await stateWith('not-a-session'), 'someone')
  assert.equal(await stateWith(''), 'someone')

  // A perfectly signed but expired session is refused - expiry is checked
  // with the server's own key, which the tests read straight from the folder.
  const secret = Buffer.from(fs.readFileSync(path.join(app.dir, 'session.key'), 'utf8').trim(), 'hex')
  const expiredPayload = Buffer.from(JSON.stringify({ n: 'Ana', p: 'computer', e: Date.now() - 1000 })).toString('base64url')
  const expiredSig = crypto.createHmac('sha256', secret).update(`v1.${expiredPayload}`).digest('base64url')
  assert.equal(await stateWith(`${version}.${expiredPayload}.${expiredSig}`), 'someone')

  // And the real session still works after all that.
  assert.equal(await stateWith(value), 'Ana')

  await stop(run)
  checkLogs(app)
})

test('the downloaded notifier carries a signed session, not a bare name', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const cookie = await sessionAs(run, 'Pel')

  const script = await request(run, '/api/watch.cmd', { headers: { 'X-Nexus-Code': run.code, Cookie: cookie } })
  assert.equal(script.status, 200)
  assert.ok(script.body.includes('x-nexus-session'), 'the watcher identifies with the signed session')
  assert.ok(script.body.includes('v1.'), 'the signed token itself is embedded')
  assert.equal(script.body.includes('x-nexus-user'), false, 'no bare name header is sent any more')
  assert.ok(script.body.includes('Watching as Pel for room messages'), 'the balloon still says who it watches as')

  const mac = await request(run, '/api/watch.command', { headers: { 'X-Nexus-Code': run.code, Cookie: cookie } })
  assert.equal(mac.status, 200)
  assert.ok(mac.body.includes('x-nexus-session'))
  assert.ok(mac.body.includes("SESSION='v1."))
  assert.equal(mac.body.includes('x-nexus-user'), false)

  // The token the script carries is a working session for Pel on its own -
  // that is the whole point of baking it in instead of a bare name.
  const token = script.body.match(/SESSION=([^"]+)/)?.[1]
  assert.ok(token, 'the cmd watcher embeds its session value')
  assert.ok(token.startsWith('v1.'), 'and it is a signed v1 session')
  const asWatcher = await request(run, '/api/state', {
    headers: { 'X-Nexus-Code': run.code, Cookie: `nexus_domain_session=${token}` },
  })
  assert.equal(asWatcher.status, 200)
  assert.equal(JSON.parse(asWatcher.body).who.name, 'Pel')

  await stop(run)
  checkLogs(app)
})

test('a room downloads its current files as one zip without history or state', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const joined = { 'X-Nexus-Code': run.code }

  assert.equal((await request(run, '/api/room/zip?room=Shared')).status, 401, 'no code, no room zip')

  const start = await post(run, '/api/upload/start', { name: 'brief.docx', size: 5 })
  const begun = JSON.parse(start.body)
  assert.equal((await putPiece(run, begun.id, 0, 'first')).status, 200)
  assert.equal((await post(run, '/api/upload/finish', { id: begun.id })).status, 200)
  const second = await post(run, '/api/upload/start', { name: 'brief.docx', size: 5 })
  const again = JSON.parse(second.body)
  assert.equal((await putPiece(run, again.id, 0, 'final')).status, 200)
  assert.equal((await post(run, '/api/upload/finish', { id: again.id })).status, 200)

  const zip = await request(run, '/api/room/zip?room=Shared', { headers: joined, raw: true })
  assert.equal(zip.status, 200)
  assert.equal(zip.headers['content-type'], 'application/zip')
  assert.match(zip.headers['content-disposition'], /nexus-domain-Shared\.zip/)
  const files = zipFiles(zip.body)
  assert.deepEqual(Object.keys(files), ['Shared/Documents/brief.docx'], 'only the current room file travels - no history, activity or message files')
  assert.equal(files['Shared/Documents/brief.docx'], 'final')
  await responseLog(run, zip, '/api/room/zip')

  await stop(run)
  checkLogs(app)
})

test('half-sent uploads can be listed and cancelled only with the host', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  assert.equal((await request(run, '/api/host/uploads')).status, 401, 'no code, no list')

  const start = await post(run, '/api/upload/start', { name: 'half.bin', size: 10 })
  const begun = JSON.parse(start.body)
  assert.equal((await putPiece(run, begun.id, 0, 'hello')).status, 200)

  const list = await request(run, '/api/host/uploads', { headers: { 'X-Nexus-Code': run.code } })
  assert.equal(list.status, 200)
  const rows = JSON.parse(list.body).rows
  const found = rows.find((row) => row.id === begun.id)
  assert.ok(found, 'the half-sent file is listed')
  assert.equal(found.room, 'Shared')
  assert.equal(found.received, 5)
  assert.equal(found.size, 10)

  const cancel = await post(run, '/api/host/uploads/cancel', { id: begun.id })
  assert.equal(cancel.status, 200)
  const after = await request(run, '/api/host/uploads', { headers: { 'X-Nexus-Code': run.code } })
  assert.equal(JSON.parse(after.body).rows.length, 0)
  assert.deepEqual(fs.readdirSync(path.join(app.dir, 'Domains', 'Main', 'Rooms', 'Shared', 'state', 'uploads')), [])
  assert.equal((await post(run, '/api/host/uploads/cancel', { id: begun.id })).status, 404)

  await stop(run)
  checkLogs(app)
})

test('the host can clear its connection logs and sharing continues', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const page = await request(run, '/')
  assert.equal(page.status, 200)
  await responseLog(run, page, '/')
  assert.ok(entries(app).length > 0)

  const cleared = await post(run, '/api/host/logs/clear', {})
  assert.equal(cleared.status, 200)
  await closedLog(run, cleared.remotePort)
  assert.equal(fs.existsSync(app.previousFile), false)
  const kept = entries(app)
  assert.equal(kept.some((entry) => entry.event === 'response' && entry.route === '/'), false, 'old entries are gone')
  assert.ok(kept.some((entry) => entry.event === 'response' && entry.route === '/api/host/logs/clear'), 'the clear response itself is recorded after the files are removed')

  const again = await request(run, '/')
  assert.equal(again.status, 200, 'the host keeps answering after a clear')
  await responseLog(run, again, '/')
  await stop(run)
  checkLogs(app)
})

test('cross-site and form-style state changes are refused, ordinary calls still work', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const code = { 'X-Nexus-Code': run.code, 'Content-Type': 'application/json' }

  const evil = await request(run, '/api/chat', {
    method: 'POST', headers: { ...code, Origin: 'http://evil.example' }, body: JSON.stringify({ text: 'cross site' }),
  })
  assert.equal(evil.status, 403)
  await responseLog(run, evil, '/api/chat', 'POST')

  const form = await request(run, '/api/chat', {
    method: 'POST', headers: { 'X-Nexus-Code': run.code, 'Content-Type': 'text/plain' }, body: JSON.stringify({ text: 'form style' }),
  })
  assert.equal(form.status, 415)
  await responseLog(run, form, '/api/chat', 'POST')

  const fetchSite = await request(run, '/api/chat', {
    method: 'POST', headers: { ...code, 'Sec-Fetch-Site': 'cross-site' }, body: JSON.stringify({ text: 'fetch metadata' }),
  })
  assert.equal(fetchSite.status, 403)
  await responseLog(run, fetchSite, '/api/chat', 'POST')

  const own = await request(run, '/api/chat', {
    method: 'POST', headers: { ...code, Origin: `http://127.0.0.1:${run.port}` }, body: JSON.stringify({ text: 'hello from this page' }),
  })
  assert.equal(own.status, 200)
  assert.equal(JSON.parse(own.body).message.text, 'hello from this page')
  await responseLog(run, own, '/api/chat', 'POST')

  await stop(run)
  checkLogs(app)
})

test('a malformed session registry is cleaned on load, not trusted', { timeout: 30000 }, async (t) => {
  const app = fixture(t, ({ dir }) => {
    fs.writeFileSync(path.join(dir, 'session-registry.json'), JSON.stringify([
      { h: 'a'.repeat(64), n: ['bad'], p: { name: 'x' }, c: 'not a date', s: 42, e: 'also not a date' },
      { h: 'not-hex', n: 'Mallory' },
      null,
      'plain text',
      { h: 'B'.repeat(64), n: 'Ana', p: 'Bench', c: '2026-01-02T03:04:05.000Z', s: '2026-01-02T03:04:05.000Z', e: '2027-01-02T03:04:05.000Z' },
    ]))
  })
  const run = await launch(app)
  const listed = await request(run, '/api/sessions', { headers: { 'X-Nexus-Code': run.code } })
  assert.equal(listed.status, 200)
  const rows = JSON.parse(listed.body).rows
  assert.equal(rows.length, 2, 'invalid entries are ignored')
  for (const row of rows) {
    assert.equal(typeof row.name, 'string')
    assert.equal(typeof row.pc, 'string')
    assert.equal(typeof row.created, 'string')
    assert.ok(Number.isFinite(Date.parse(row.created)), 'created is a real date')
    assert.ok(Number.isFinite(Date.parse(row.lastSeen)), 'last seen is a real date')
    assert.ok(row.ended === '' || Number.isFinite(Date.parse(row.ended)), 'ended is a real date or empty')
    assert.match(row.id, /^[0-9a-f]{12}$/)
  }
  const clean = rows.find((row) => row.name === 'Ana')
  assert.ok(clean)
  assert.equal(clean.ended, '2027-01-02T03:04:05.000Z')
  const bad = rows.find((row) => row.name !== 'Ana')
  assert.equal(bad.ended, '', 'an unreadable end date is dropped')
  await stop(run)
  checkLogs(app)
})

test('the picture guide opens from Help at /guide, and a missing guide explains itself', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)

  // A transfer copy holds program files only, so the guide may be missing.
  const missing = await request(run, '/guide')
  assert.equal(missing.status, 404)
  assert.match(missing.headers['content-type'], /text\/html/)
  assert.ok(missing.body.includes('picture guide is not in this copy'))
  await responseLog(run, missing, '/guide')

  const guideDir = path.join(app.dir, 'Guide with pictures')
  fs.mkdirSync(guideDir, { recursive: true })
  fs.writeFileSync(path.join(guideDir, 'Guide with pictures.html'), '<!doctype html><title>Guide with pictures</title>')
  const guide = await request(run, '/guide')
  assert.equal(guide.status, 200)
  assert.match(guide.headers['content-type'], /text\/html/)
  assert.ok(guide.body.includes('Guide with pictures'))
  await responseLog(run, guide, '/guide')

  const page = await request(run, '/')
  assert.ok(page.body.includes('id="help-picture-guide"'), 'Help has the picture guide link')
  assert.ok(page.body.includes('href="/guide"'), 'the link points at the served guide')
  await responseLog(run, page, '/')

  await stop(run)
  checkLogs(app)
})

test('the page learns the running and on-disk version, and the service worker cache follows it', { timeout: 30000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const first = await request(run, '/sw.js')
  assert.equal(first.status, 200)
  assert.ok(first.body.includes('nexus-shell-1.8'), 'cache name uses the version on disk')
  assert.equal(first.body.includes('__NEXUS_VERSION__'), false)
  await responseLog(run, first, '/sw.js')

  // The page scripts are served to the browser as ES modules.
  const utils = await request(run, '/ui-utils.mjs')
  assert.equal(utils.status, 200)
  assert.match(utils.headers['content-type'], /text\/javascript/)
  assert.ok(utils.body.includes('export function el'))
  await responseLog(run, utils, '/ui-utils.mjs')
  const help = await request(run, '/ui-help.mjs')
  assert.equal(help.status, 200)
  assert.ok(help.body.includes('export function createHelp'))
  await responseLog(run, help, '/ui-help.mjs')

  const page = await request(run, '/')
  assert.match(page.body, /<script type="module" src="\/app\.js"><\/script>/)
  await responseLog(run, page, '/')

  const state = await request(run, '/api/state', { headers: { 'X-Nexus-Code': run.code } })
  const server = JSON.parse(state.body).server
  assert.equal(server.version, '1.8')
  assert.equal(server.installedVersion, '1.8')
  assert.equal(typeof server.lastBackup, 'string')

  fs.writeFileSync(path.join(app.dir, 'version.txt'), '1.9\n')
  const second = await request(run, '/sw.js')
  await responseLog(run, second, '/sw.js')
  assert.ok(second.body.includes('nexus-shell-1.9'), 'new files mean a new cache name')
  const later = await request(run, '/api/state', { headers: { 'X-Nexus-Code': run.code } })
  const info = JSON.parse(later.body).server
  assert.equal(info.version, '1.8', 'the running server keeps its own version')
  assert.equal(info.installedVersion, '1.9', 'and reports the newer files on disk')
  await responseLog(run, later, '/api/state')
  await stop(run)
  checkLogs(app)
})

// Minimal stored zip for the update tests, using the same central-directory
// shape the server and Windows both read.
function makeZip(files) {
  const chunks = []
  const central = []
  const day = ((2026 - 1980) << 9) | (1 << 5) | 1
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const data = Buffer.from(text, 'utf8')
    const crc = zlib.crc32(data) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(day, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    chunks.push(local, nameBuf, data)
    central.push({ nameBuf, crc, size: data.length, offset })
    offset += 30 + nameBuf.length + data.length
  }
  const start = offset
  for (const e of central) {
    const head = Buffer.alloc(46)
    head.writeUInt32LE(0x02014b50, 0)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(20, 6)
    head.writeUInt16LE(day, 14)
    head.writeUInt32LE(e.crc, 16)
    head.writeUInt32LE(e.size, 20)
    head.writeUInt32LE(e.size, 24)
    head.writeUInt16LE(e.nameBuf.length, 28)
    head.writeUInt32LE(e.offset, 42)
    chunks.push(head, e.nameBuf)
    offset += 46 + e.nameBuf.length
  }
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(central.length, 8)
  end.writeUInt16LE(central.length, 10)
  end.writeUInt32LE(offset - start, 12)
  end.writeUInt32LE(start, 16)
  chunks.push(end)
  return Buffer.concat(chunks)
}

test('one-click update refuses a caller that is not the host', { timeout: 20000 }, async (t) => {
  const app = fixture(t, ({ dir }) => {
    fs.writeFileSync(path.join(dir, 'settings.txt'), 'trusted-proxy = 127.0.0.1\n')
  })
  const run = await launch(app)
  const refused = await request(run, '/api/update/apply', {
    method: 'POST',
    headers: { 'X-Nexus-Code': run.code, 'Content-Type': 'application/json', 'X-Forwarded-For': SECRET.forwarded },
    body: '{}',
  })
  assert.equal(refused.status, 403)
  assert.match(JSON.parse(refused.body).error, /main computer only/)
  assert.equal(fs.existsSync(path.join(app.dir, 'Updates')), false, 'a visitor never makes the server touch the Updates folder')
  await stop(run)
})

test('one-click update refuses when no newer pack is available', { timeout: 20000 }, async (t) => {
  const app = fixture(t)
  const run = await launch(app)
  const res = await request(run, '/api/update/apply', {
    method: 'POST', headers: { 'X-Nexus-Code': run.code, 'Content-Type': 'application/json' }, body: '{}',
  })
  assert.equal(res.status, 400)
  assert.match(JSON.parse(res.body).error, /No newer pack is in the Updates folder/)
  assert.equal(fs.existsSync(path.join(app.dir, 'Updates')), false)
  await responseLog(run, res, '/api/update/apply', 'POST')
  await stop(run)
  checkLogs(app)
})

test('one-click update refuses a missing download and a bad download hash', { timeout: 30000 }, async (t) => {
  const pack = makeZip({ 'version.txt': '9.9\n' })
  let mode = 'missing'
  const download = http.createServer((req, res) => {
    if (mode === 'missing') { res.writeHead(404); res.end('not here'); return }
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="nexus-domain-update-9.9.zip"',
    })
    res.end(pack)
  })
  await new Promise((resolve) => download.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => download.close(resolve)))
  const port = download.address().port
  const app = fixture(t, ({ dir }) => {
    fs.writeFileSync(path.join(dir, 'settings.txt'), [
      `update-pack-url = http://127.0.0.1:${port}/nexus-domain-update-9.9.zip`,
      `update-sha256 = ${'0'.repeat(64)}`,
    ].join('\n') + '\n')
  })
  const run = await launch(app)
  const send = () => request(run, '/api/update/apply', {
    method: 'POST', headers: { 'X-Nexus-Code': run.code, 'Content-Type': 'application/json' }, body: '{}',
  })

  const missing = await send()
  assert.equal(missing.status, 502)
  assert.match(JSON.parse(missing.body).error, /download failed \(404\)/)
  assert.equal(fs.existsSync(path.join(app.dir, 'Updates', 'nexus-domain-update-9.9.zip')), false, 'a missing download saves nothing')

  mode = 'pack'
  const bad = await send()
  assert.equal(bad.status, 502)
  assert.match(JSON.parse(bad.body).error, /hash does not match update-sha256/)
  assert.equal(fs.existsSync(path.join(app.dir, 'Updates', 'nexus-domain-update-9.9.zip')), false, 'a pack with a bad hash is never saved')
  assert.equal(fs.readFileSync(path.join(app.dir, 'version.txt'), 'utf8').trim(), '1.8', 'nothing is replaced')
  await responseLog(run, missing, '/api/update/apply', 'POST')
  await responseLog(run, bad, '/api/update/apply', 'POST')
  await stop(run)
  checkLogs(app)
})

test('one-click update refuses a local pack that does not match Updates/manifest.txt', { skip: process.platform !== 'win32', timeout: 20000 }, async (t) => {
  const app = fixture(t, ({ dir }) => {
    fs.mkdirSync(path.join(dir, 'Updates'))
    fs.copyFileSync(path.join(SOURCE, 'Update from pack.cmd'), path.join(dir, 'Update from pack.cmd'))
    fs.writeFileSync(path.join(dir, 'Updates', 'nexus-domain-update-9.9.zip'), makeZip({ 'version.txt': '9.9\n' }))
    fs.writeFileSync(path.join(dir, 'Updates', 'manifest.txt'), `nexus-domain-update-9.9.zip ${'a'.repeat(64)}\n`)
  })
  const run = await launch(app)
  const res = await request(run, '/api/update/apply', {
    method: 'POST', headers: { 'X-Nexus-Code': run.code, 'Content-Type': 'application/json' }, body: '{}',
  })
  assert.equal(res.status, 400)
  assert.match(JSON.parse(res.body).error, /does not match the hash in Updates\/manifest\.txt/)
  assert.equal(fs.readFileSync(path.join(app.dir, 'version.txt'), 'utf8').trim(), '1.8', 'nothing is replaced')
  await responseLog(run, res, '/api/update/apply', 'POST')
  await stop(run)
  checkLogs(app)
})

test('Update from pack.cmd auto mode applies a good pack and stops on an error without prompts', { skip: process.platform !== 'win32', timeout: 120000 }, async (t) => {
  const scriptSource = path.join(SOURCE, 'Update from pack.cmd')
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-update-cmd-test-'))
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-update-cmd-bad-'))
  t.after(() => {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    fs.rmSync(badDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  // Pick a closed port so the script's running-server check fails at once and
  // no real Nexus Domain server on this computer is touched.
  const closedPort = await new Promise((resolve) => {
    const probe = net.createServer()
    probe.listen(0, '127.0.0.1', () => {
      const found = probe.address().port
      probe.close(() => resolve(found))
    })
  })
  const runCmd = (dir, zipPath) => spawnSync('cmd.exe', ['/c', path.join(dir, 'Update from pack.cmd'), zipPath], {
    cwd: dir, encoding: 'utf8', timeout: 60000, windowsHide: true,
    env: { ...process.env, NEXUS_DOMAIN_PORT: String(closedPort) },
  })

  fs.copyFileSync(scriptSource, path.join(work, 'Update from pack.cmd'))
  fs.writeFileSync(path.join(work, 'version.txt'), '1.8\n')

  // A missing pack fails at once, with no prompt and no pause.
  const missing = runCmd(work, path.join(work, 'nexus-domain-update-9.9.zip'))
  assert.equal(missing.error, undefined, 'auto mode must not wait for a key press')
  assert.equal(missing.status, 1, missing.stdout + missing.stderr)
  assert.match(missing.stdout, /does not exist/)
  assert.equal(missing.stdout.includes('Press any key'), false)
  assert.equal(fs.readFileSync(path.join(work, 'version.txt'), 'utf8').trim(), '1.8')

  // A good pack in the right name unpacks with no question and no pause.
  const goodZip = path.join(work, 'nexus-domain-update-9.9.zip')
  fs.writeFileSync(goodZip, makeZip({ 'version.txt': '9.9\n', 'app.js': '// new version\n' }))
  const good = runCmd(work, goodZip)
  assert.equal(good.error, undefined, 'auto mode must not wait for a key press')
  assert.equal(good.status, 0, good.stdout + good.stderr)
  assert.equal(good.stdout.includes('Press any key'), false)
  assert.equal(good.stdout.includes('Zip file:'), false, 'auto mode asks no questions')
  assert.match(good.stdout, /Done\. This folder is now version 9\.9/)
  assert.equal(fs.readFileSync(path.join(work, 'version.txt'), 'utf8').trim(), '9.9')
  assert.equal(fs.readFileSync(path.join(work, 'app.js'), 'utf8'), '// new version\n')

  // A bad hash stops with exit code 1 and leaves the files alone.
  fs.copyFileSync(scriptSource, path.join(badDir, 'Update from pack.cmd'))
  fs.writeFileSync(path.join(badDir, 'version.txt'), '1.8\n')
  fs.mkdirSync(path.join(badDir, 'Updates'))
  const badZip = path.join(badDir, 'nexus-domain-update-9.9.zip')
  fs.writeFileSync(badZip, makeZip({ 'version.txt': '9.9\n' }))
  fs.writeFileSync(path.join(badDir, 'Updates', 'manifest.txt'), `nexus-domain-update-9.9.zip ${'b'.repeat(64)}\n`)
  const bad = runCmd(badDir, badZip)
  assert.equal(bad.error, undefined, 'auto mode must not wait for a key press')
  assert.equal(bad.status, 1, bad.stdout + bad.stderr)
  assert.match(bad.stdout, /Nothing was changed/)
  assert.equal(bad.stdout.includes('Press any key'), false)
  assert.equal(fs.readFileSync(path.join(badDir, 'version.txt'), 'utf8').trim(), '1.8')
})

test('packaged layout keeps update packs in the data folder, not the read-only program folder', { timeout: 30000 }, async (t) => {
  const downloaded = makeZip({ 'version.txt': '9.10\n' })
  const download = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="nexus-domain-update-9.10.zip"',
    })
    res.end(downloaded)
  })
  await new Promise((resolve) => download.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => download.close(resolve)))
  const port = download.address().port
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-data-folder-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const localPack = makeZip({ 'version.txt': '1.8\n' })
  const app = fixture(t, ({ dir }) => {
    // A decoy in the program folder must be ignored.
    fs.mkdirSync(path.join(dir, 'Updates'))
    fs.writeFileSync(path.join(dir, 'Updates', 'nexus-domain-update-9.9.zip'), 'decoy in the program folder')
    fs.mkdirSync(path.join(dataDir, 'Updates'), { recursive: true })
    fs.writeFileSync(path.join(dataDir, 'Updates', 'nexus-domain-update-1.8.zip'), localPack)
    fs.writeFileSync(path.join(dataDir, 'settings.txt'), `update-pack-url = http://127.0.0.1:${port}/nexus-domain-update-9.10.zip\n`)
  })
  const run = await launch(app, { NEXUS_DOMAIN_DATA: dataDir })
  const joined = { 'X-Nexus-Code': run.code }

  const listed = await request(run, '/api/updates', { headers: joined })
  assert.equal(listed.status, 200)
  const packs = JSON.parse(listed.body).packs
  assert.deepEqual(packs.map((pack) => pack.file), ['nexus-domain-update-1.8.zip'], 'only packs in the data folder are listed')

  const take = await request(run, '/api/updates/file?name=nexus-domain-update-1.8.zip', { headers: joined, raw: true })
  assert.equal(take.status, 200)
  assert.equal(Buffer.compare(take.body, localPack), 0, 'the pack comes from the data folder')

  const applied = await request(run, '/api/update/apply', {
    method: 'POST', headers: { ...joined, 'Content-Type': 'application/json' }, body: '{}',
  })
  // No Update from pack.cmd beside the copied program files, so the server
  // stops before starting the script. The downloaded pack must still be saved
  // in the data folder, never in the program folder.
  assert.equal(applied.status, 400)
  assert.match(JSON.parse(applied.body).error, /One-click update needs/)
  assert.equal(Buffer.compare(fs.readFileSync(path.join(dataDir, 'Updates', 'nexus-domain-update-9.10.zip')), downloaded), 0)
  assert.deepEqual(fs.readdirSync(path.join(app.dir, 'Updates')), ['nexus-domain-update-9.9.zip'], 'the program folder is not written to')
  assert.equal(fs.readFileSync(path.join(app.dir, 'Updates', 'nexus-domain-update-9.9.zip'), 'utf8'), 'decoy in the program folder')
  await stop(run)
})
