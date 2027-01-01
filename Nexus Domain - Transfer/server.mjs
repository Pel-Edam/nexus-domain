import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Domains, MAX_DOMAINS } from './domains.mjs'
import { CATEGORIES, normalizeKey, sanitizeName } from './store.mjs'
import { isHostAddress, readConnectionLogs } from './connection-info.mjs'
import { qrSvg } from './qr.mjs'
import { writeBackupZip } from './backup.mjs'
import { sendFileWithRange } from './range.mjs'
import { createUploadRoutes } from './routes-upload.mjs'
import { createDmRoutes } from './routes-dm.mjs'
import { isTransferCopy, transferLeftovers } from './transfer.mjs'
import * as sea from 'node:sea'

const SEA_MODE = sea.isSea()
// Program files (read-only when packaged as a single executable) live here.
const ROOT = import.meta.dirname || path.dirname(fileURLToPath(import.meta.url))
// User data (Domains, Logs, keys, backups) must be writable, so it is kept
// beside the executable when packaged, or in the program folder otherwise.
function pickDataRoot() {
  const override = String(process.env.NEXUS_DOMAIN_DATA || '').trim()
  if (override) return path.resolve(override)
  if (!SEA_MODE) return ROOT
  const beside = path.dirname(process.execPath)
  try {
    const test = path.join(beside, '.nexus-write-test')
    fs.writeFileSync(test, 'x')
    fs.rmSync(test)
    return beside
  } catch {}
  const base = process.env.APPDATA || process.env.LOCALAPPDATA || os.homedir()
  const dir = path.join(base, 'Nexus Domain')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
const DATA_ROOT = pickDataRoot()
const RUNNING_VERSION = currentVersion()
// settings.txt - plain "key = value" lines beside the program, all optional.
// Environment variables still win, so a launcher can override the file.
function loadSettings() {
  const out = {}
  try {
    let text = ''
    const dataFile = path.join(DATA_ROOT, 'settings.txt')
    const progFile = path.join(ROOT, 'settings.txt')
    if (fs.existsSync(dataFile)) text = fs.readFileSync(dataFile, 'utf8')
    else if (fs.existsSync(progFile)) text = fs.readFileSync(progFile, 'utf8')
    for (const line of text.split(/\r?\n/)) {
      const clean = line.replace(/#.*$/, '').trim()
      if (!clean) continue
      const found = clean.match(/^([A-Za-z0-9-]+)\s*=\s*(.*)$/)
      if (found) out[found[1].toLowerCase()] = found[2].trim()
    }
  } catch {}
  return out
}
const SETTINGS = loadSettings()
let HTTPS_MODE = false
let PROTOCOL = 'http'
const PREFERRED_PORT = Number(process.env.NEXUS_DOMAIN_PORT || SETTINGS.port || 8642)
// Online mode (deliberate, off by default): which local socket may speak for
// visitors through X-Forwarded-For. Set with --trusted-proxy=127.0.0.1 or a
// trusted-proxy line in settings.txt. Nothing else ever believes the header.
const TRUSTED_PROXY = (() => {
  const fromArgv = (process.argv.find((arg) => arg.startsWith('--trusted-proxy=')) || '').split('=')[1] || ''
  const raw = String(fromArgv || SETTINGS['trusted-proxy'] || '').trim()
  if (!raw || raw.toLowerCase() === 'off') return ''
  const clean = raw.toLowerCase()
  if (clean === 'localhost') return '127.0.0.1'
  return clean.startsWith('::ffff:') ? clean.slice(7) : clean
})()

function cleanAddr(value) {
  const clean = String(value || '').toLowerCase()
  return clean.startsWith('::ffff:') ? clean.slice(7) : clean
}

function viaTrustedProxy(req) {
  return Boolean(TRUSTED_PROXY) && cleanAddr(req.socket.remoteAddress) === TRUSTED_PROXY
}

// The address the visitor really came from. With online mode off this is the
// socket - exactly as always. On, the local tunnel's first X-Forwarded-For is
// believed, but only from that one socket, so a device on the LAN cannot
// borrow it to look like the host or to hide its guesses.
function visitorAddress(req) {
  const socket = cleanAddr(req.socket.remoteAddress)
  if (viaTrustedProxy(req)) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    if (forwarded) return cleanAddr(forwarded)
  }
  return socket
}

// Cookies gain the Secure flag only when the tunnel says the visit arrived
// over https; plain-http on the LAN is untouched.
function isSecureRequest(req) {
  if (HTTPS_MODE) return true
  return viaTrustedProxy(req) && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https'
}

// Digits in new access codes: 4 at home, 6 in online mode. An explicit
// --code-digits flag wins, then the environment, then settings.txt.
const CODE_DIGITS = (() => {
  const fromArgv = (process.argv.find((arg) => arg.startsWith('--code-digits=')) || '').split('=')[1] || ''
  const value = Number(fromArgv || process.env.NEXUS_DOMAIN_CODE_DIGITS || SETTINGS['code-digits'] || 4)
  return Math.min(10, Math.max(4, value || 4))
})()
process.env.NEXUS_DOMAIN_CODE_DIGITS = String(CODE_DIGITS)
const PORT_SPARE_TRIES = 11
let PORT = PREFERRED_PORT
const MAX_UPLOAD = 2 * 1024 * 1024 * 1024
const MAX_JSON = 8 * 1024 * 1024
const COOKIE = 'nexus_domain_code'
const LOG_DIR = path.join(DATA_ROOT, 'Logs')
const LOG_FILE = path.join(LOG_DIR, 'connections.txt')
const PREVIOUS_LOG = path.join(LOG_DIR, 'connections.previous.txt')
const MAX_LOG_BYTES = 2 * 1024 * 1024
let logBytes = null
let logWarningShown = false
let requestNumber = 0
const pendingResponses = new WeakMap()
const invalidSockets = new WeakSet()

// Only fixed routes are recorded; arbitrary paths and queries can contain private data.
const LOG_ROUTES = new Set([
  '/', '/app.js', '/style.css', '/favicon.svg', '/icon.png', '/manifest.webmanifest', '/sw.js', '/api/health', '/api/join', '/api/state',
  '/api/rooms', '/api/rooms/retire', '/api/file', '/api/versions', '/api/version',
  '/api/restore', '/api/delete', '/api/move', '/api/note/create', '/api/note',
  '/api/editing', '/api/open', '/api/chat', '/api/announce', '/api/messages',
  '/api/messages/delete', '/api/messages/deleted', '/api/dms', '/api/dm',
  '/api/dm/delete', '/api/claim', '/api/handover', '/api/domains',
  '/api/domains/claim', '/api/domains/rename', '/api/domains/code',
  '/api/domains/retire', '/api/updates', '/api/updates/file', '/api/update-check', '/api/update/apply', '/api/watch.txt',
  '/api/watch.cmd', '/api/watch.command', '/api/events', '/api/rooms/bring-back',
  '/api/upload/start', '/api/upload/chunk', '/api/upload/finish', '/api/host/logs',
  '/api/dm/file/start', '/api/dm/file/chunk', '/api/dm/file/finish', '/api/dm/file',
  '/api/qr', '/api/backup', '/api/backup/copy', '/api/backups', '/api/backups/file', '/api/restore-backup', '/api/search', '/api/trash', '/api/trash/restore', '/api/share', '/api/share/revoke', '/api/guest-file',
  '/api/sessions', '/api/sessions/end', '/api/room/zip', '/api/host/uploads',
  '/api/host/uploads/cancel', '/api/host/logs/clear', '/ui-utils.mjs', '/ui-help.mjs', '/guide',
])
const MAX_CHUNK = 8 * 1024 * 1024

function connectionLog(event, details = {}) {
  try {
    if (logBytes === null) {
      fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 })
      logBytes = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE).size : 0
    }
    const line = JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...details }) + '\n'
    const bytes = Buffer.byteLength(line)
    if (logBytes + bytes > MAX_LOG_BYTES) {
      fs.rmSync(PREVIOUS_LOG, { force: true })
      fs.renameSync(LOG_FILE, PREVIOUS_LOG)
      logBytes = 0
    }
    fs.appendFileSync(LOG_FILE, line, { mode: 0o600 })
    logBytes += bytes
  } catch {
    logBytes = null
    if (!logWarningShown) {
      logWarningShown = true
      console.error('Connection logs could not be saved. Check free disk space and write access to the Logs folder; sharing continues.')
    }
  }
}

function networkErrorCode(error) {
  return /^(?:HPE_[A-Z_]+|ERR_[A-Z_]+|E[A-Z0-9]+)$/.test(error.code || '') ? error.code : 'UNKNOWN'
}

const domains = new Domains(DATA_ROOT)
// Each live channel remembers which domain it belongs to and whose name is
// watching it, so a file event never crosses into another domain and a direct
// message never reaches a third person.
const listeners = new Map()

const UI_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

const FILE_TYPES = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.doc': 'application/msword',
  '.xls': 'application/vnd.ms-excel',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.odt': 'text/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.rtf': 'application/rtf',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.zip': 'application/zip',
}

// Virtual adapters (VMs, VPNs, WSL, docker, Bluetooth) carry IPv4 numbers too,
// and a number from one of those reaches nobody on the Wi-Fi. Physical adapters
// come first and private ranges before anything else, so the printed address is
// the usable one - and the whole list travels with it, for the rare machine
// where the first guess is the wrong one.
const VIRTUAL_ADAPTER = /^(vEthernet|VMware|VirtualBox|veth|docker|br-|tun|tap|utun|WireGuard|ZeroTier|Hamachi|Bluetooth|isatap|Teredo|Local Area Connection\*)/i

function lanAddresses() {
  const physical = []
  const virtual = []
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const entry of list || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      ;(VIRTUAL_ADAPTER.test(name) ? virtual : physical).push(entry.address)
    }
  }
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3)
  return [...physical.sort((a, b) => rank(a) - rank(b)), ...virtual.sort((a, b) => rank(a) - rank(b))]
}

function lanAddress() {
  return lanAddresses()[0] || '127.0.0.1'
}

// The Wi-Fi hands this computer a new number whenever it reconnects, but its
// name stays put. On a network that can look names up, this address keeps
// working after the number moves - Windows finds it on the same subnet with no
// internet at all. Some school Wi-Fi blocks name lookup, so it is an option
// beside the number, never a replacement for it.
function hostName() {
  return os.hostname().split('.')[0]
}

function nameAddress() {
  return `${PROTOCOL}://${hostName()}:${PORT}`
}

// A watcher file is handed to someone who is already reaching this page, so the
// address in their browser bar is the one proven to work from their computer.
// Our own first guess could name the wrong adapter and make it deaf on arrival.
function clientAddress(req) {
  const host = String(req.headers.host || '').split(':')[0]
  const usable = /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/.test(host) && !host.startsWith('127.')
  return `${PROTOCOL}://${usable ? host : lanAddress()}:${PORT}`
}

function broadcast(event, hub = null) {
  const body = `data: ${JSON.stringify(event)}\n\n`
  for (const [res, sub] of listeners) {
    if (hub && sub.hub !== hub) continue
    try {
      res.write(body)
    } catch {
      listeners.delete(res)
    }
  }
}

// The two names in a direct message, and nobody else in the domain - not even
// the person who runs the room they are both sitting in.
function sendToPeople(event, hub, names) {
  const wanted = new Set(names.map((name) => String(name || '').toLowerCase()))
  const body = `data: ${JSON.stringify(event)}\n\n`
  for (const [res, sub] of listeners) {
    if (sub.hub !== hub || !wanted.has(String(sub.name || '').toLowerCase())) continue
    try {
      res.write(body)
    } catch {
      listeners.delete(res)
    }
  }
}

function send(res, status, payload, headers = {}) {
  const body = typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(body)
}

function readBody(req, limit = MAX_JSON) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('That is too large'), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJson(req) {
  const raw = await readBody(req)
  if (!raw.length) return {}
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    throw Object.assign(new Error('The request was not readable'), { statusCode: 400 })
  }
}

function cookieValue(req, name) {
  const header = req.headers.cookie || ''
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index === -1) continue
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim())
  }
  return null
}

function presentedCode(req, url, body = {}) {
  return String(body.code || req.headers['x-nexus-code'] || cookieValue(req, COOKIE) || url.searchParams.get('code') || '')
}

// The code is the whole location of a domain: one computer, one port, and the
// digits decide which set of rooms and which people you land among.
function domainFor(req, url, body = {}) {
  return domains.byCode(presentedCode(req, url, body))
}

// Nine thousand codes is nothing to a machine that can knock on the door twice a
// second, and there are no accounts here to lock, so this is the only thing
// standing between a stranger on the network and everything in a domain.
// Only a code that was typed and found wrong is counted; a request carrying no
// code is somebody opening the page for the first time, not somebody guessing.
const CODE_ATTEMPT_LIMIT = Math.max(1, Number(process.env.NEXUS_DOMAIN_CODE_ATTEMPTS || SETTINGS['code-attempts'] || 8))
const CODE_BLOCK_MS = 5 * 60 * 1000
const CODE_ATTEMPT_WINDOW_MS = 15 * 60 * 1000
const codeAttempts = new Map()

function attemptKey(req) {
  return visitorAddress(req) || 'unknown-address'
}

function blockedSeconds(addr) {
  const record = codeAttempts.get(addr)
  if (!record || !record.blockedUntil) return 0
  // Only a finished cool-down is forgotten here; a running count of wrong guesses
  // has to survive the requests that come between one guess and the next.
  if (record.blockedUntil > Date.now()) return Math.ceil((record.blockedUntil - Date.now()) / 1000)
  codeAttempts.delete(addr)
  return 0
}

function noteWrongCode(addr) {
  const now = Date.now()
  const record = codeAttempts.get(addr)
  if (!record || now - record.first > CODE_ATTEMPT_WINDOW_MS) {
    if (codeAttempts.size > 512) {
      for (const [key, tried] of codeAttempts) if (now - tried.first > CODE_ATTEMPT_WINDOW_MS) codeAttempts.delete(key)
    }
    codeAttempts.set(addr, { first: now, count: 1, blockedUntil: 0 })
    return 0
  }
  record.count += 1
  if (record.count < CODE_ATTEMPT_LIMIT) return 0
  record.blockedUntil = now + CODE_BLOCK_MS
  return Math.ceil(CODE_BLOCK_MS / 1000)
}

// The cool-down belongs to the network address, so everyone sharing that router
// waits together. The message says so, rather than making one person think only
// their own browser is stuck.
function tooManyWrongCodes(res, seconds) {
  send(res, 429, { error: `Too many wrong codes. Everyone on this network address must wait ${seconds} seconds and try again.`, retryInSeconds: seconds }, { 'Retry-After': String(seconds) })
}

// Returns true when the caller must stop because this address is in a cool-down.
function rejectWhileBlocked(req, res) {
  const seconds = blockedSeconds(attemptKey(req))
  if (!seconds) return false
  tooManyWrongCodes(res, seconds)
  return true
}

function rejectCode(req, res, url, body, message) {
  if (presentedCode(req, url, body)) {
    const seconds = noteWrongCode(attemptKey(req))
    if (seconds) {
      tooManyWrongCodes(res, seconds)
      return
    }
  }
  send(res, 401, { error: message })
}

function codeCookie(code, secure = false) {
  return `${COOKIE}=${encodeURIComponent(code)}; Path=/; Max-Age=31536000; SameSite=Lax${secure ? '; Secure' : ''}`
}

/* ---------- signed sessions: who a browser is ---------- */

// A join issues a session token signed by this server. Every later request
// carries it (in a cookie, or in the x-nexus-session header for the desktop
// notifier), and identity is read from the token alone - a header or body field
// that merely claims somebody else's name is ignored. The cookie is HttpOnly:
// no script can read it, only send it, so a page cannot forge or swap it.
const SESSION_COOKIE = 'nexus_domain_session'
const SESSION_DAYS = 365
let sessionSecretCache = null

function sessionSecret() {
  if (sessionSecretCache) return sessionSecretCache
  // One key beside the program signs this machine's sessions. It never travels
  // in an update pack or a backup, so a copy of the program starts fresh.
  try {
    const file = path.join(DATA_ROOT, 'session.key')
    let hex = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : ''
    if (!/^[0-9a-f]{64}$/i.test(hex)) {
      hex = crypto.randomBytes(32).toString('hex')
      fs.writeFileSync(file, `${hex}\n`, { mode: 0o600 })
    }
    sessionSecretCache = Buffer.from(hex, 'hex')
  } catch {
    // Read-only folder: sign in memory only, so sessions end at the next start.
    sessionSecretCache = crypto.randomBytes(32)
  }
  return sessionSecretCache
}

function mintSession(name, pc, days = SESSION_DAYS) {
  const payload = Buffer.from(JSON.stringify({
    n: sanitizeName(name).slice(0, 32),
    p: sanitizeName(pc || 'computer').slice(0, 40),
    e: Date.now() + days * 86400000,
  })).toString('base64url')
  const sig = crypto.createHmac('sha256', sessionSecret()).update(`v1.${payload}`).digest('base64url')
  const token = `v1.${payload}.${sig}`
  recordSession(token, sanitizeName(name).slice(0, 32), sanitizeName(pc || 'computer').slice(0, 40))
  return token
}

function verifySession(token) {
  try {
    if (typeof token !== 'string' || token.length > 4096) return null
    const [version, payload, signature, extra] = token.split('.')
    if (version !== 'v1' || !payload || !signature || extra !== undefined) return null
    const expect = crypto.createHmac('sha256', sessionSecret()).update(`v1.${payload}`).digest()
    const got = Buffer.from(signature, 'base64url')
    if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) return null
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (typeof data.e !== 'number' || data.e < Date.now()) return null
    if (sessionIsEnded(token)) return null
    touchSession(token)
    return { name: sanitizeName(data.n).slice(0, 32), pc: sanitizeName(data.p || 'computer').slice(0, 40) }
  } catch {
    return null
  }
}

function sessionOf(req) {
  const raw = String(req.headers['x-nexus-session'] || '') || cookieValue(req, SESSION_COOKIE) || ''
  return verifySession(raw)
}

function sessionCookie(token, remember, secure = false) {
  const maxAge = remember ? '; Max-Age=31536000' : ''
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${maxAge}${secure ? '; Secure' : ''}`
}

// Which door keys exist, so the host can see them and end one. The list sits
// beside session.key and never travels in a pack. Keys issued before this
// list existed simply stay valid until they expire on their own.
const SESSION_REGISTRY_FILE = path.join(DATA_ROOT, 'session-registry.json')
let sessionRegistry = null

function sessionRegistryMap() {
  if (sessionRegistry) return sessionRegistry
  sessionRegistry = new Map()
  try {
    const rows = JSON.parse(fs.readFileSync(SESSION_REGISTRY_FILE, 'utf8'))
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row !== 'object' || !/^[0-9a-f]{64}$/i.test(row.h || '')) continue
      const iso = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : '')
      const created = iso(row.c) || new Date().toISOString()
      const clean = {
        h: row.h.toLowerCase(),
        n: sanitizeName(typeof row.n === 'string' ? row.n : '').slice(0, 32) || 'someone',
        p: sanitizeName(typeof row.p === 'string' ? row.p : '').slice(0, 40) || 'computer',
        c: created,
        s: iso(row.s) || created,
      }
      const ended = iso(row.e)
      if (ended) clean.e = ended
      sessionRegistry.set(clean.h, clean)
    }
  } catch {}
  for (const [h, row] of [...sessionRegistry]) {
    const ended = Date.parse(row.e || '') || 0
    const last = Date.parse(row.s || '') || 0
    if ((ended && ended < Date.now() - 30 * 86400000) || (!ended && last && last < Date.now() - 400 * 86400000)) {
      sessionRegistry.delete(h)
    }
  }
  return sessionRegistry
}

function sessionRegistrySave() {
  try {
    const tmp = `${SESSION_REGISTRY_FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify([...sessionRegistryMap().values()]))
    fs.renameSync(tmp, SESSION_REGISTRY_FILE)
  } catch {}
}

function recordSession(token, name, pc) {
  try {
    const h = crypto.createHash('sha256').update(token).digest('hex')
    const map = sessionRegistryMap()
    const now = new Date().toISOString()
    map.set(h, { h, n: name, p: pc, c: now, s: now })
    while (map.size > 500) {
      let oldest = null
      for (const [key, row] of map) if (!oldest || String(row.s) < String(map.get(oldest).s)) oldest = key
      if (!oldest) break
      map.delete(oldest)
    }
    sessionRegistrySave()
  } catch {}
}

function touchSession(token) {
  try {
    const h = crypto.createHash('sha256').update(token).digest('hex')
    const row = sessionRegistryMap().get(h)
    if (!row) return
    if (Date.now() - (Date.parse(row.s) || 0) < 300000) return
    row.s = new Date().toISOString()
    sessionRegistrySave()
  } catch {}
}

function sessionIsEnded(token) {
  try {
    const h = crypto.createHash('sha256').update(token).digest('hex')
    const row = sessionRegistryMap().get(h)
    return Boolean(row && row.e)
  } catch {
    return false
  }
}

function listSessions() {
  return [...sessionRegistryMap().values()]
    .map((row) => ({ id: row.h.slice(0, 12), name: row.n, pc: row.p, created: row.c, lastSeen: row.s, ended: row.e || '' }))
    .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)))
}

function endSession(id) {
  const prefix = String(id || '')
  if (!/^[0-9a-f]{6,12}$/i.test(prefix)) return 0
  let ended = 0
  for (const row of sessionRegistryMap().values()) {
    if (row.h.startsWith(prefix) && !row.e) {
      row.e = new Date().toISOString()
      ended += 1
    }
  }
  if (ended) sessionRegistrySave()
  return ended
}

// The identity of a request. EventSource and plain download links cannot carry
// a header of their own, which is why the session lives in a cookie those
// requests send by themselves - so no path needs to trust a name it was told.
function actorOf(req) {
  return sessionOf(req) || { name: 'someone', pc: 'computer' }
}

function knownName(req, actor) {
  return sessionOf(req)?.name || actor.name
}

function sameName(a, b) {
  const first = String(a || '').trim().toLowerCase()
  return Boolean(first) && first === String(b || '').trim().toLowerCase()
}

// A file in a shared room is somebody's work, and the access code says nothing
// about whose. The person who runs the domain and the person who opened the room
// can always tidy it; for everyone else the hand that last touched the file is
// the hand allowed to move or remove it. Files that predate this rule - and
// anything carried in from an older room, where the name was lost - stay free for
// anybody, because locking a stranger out of work he already owns is worse than
// the mistake this stops.
function fileOwnershipProblem(store, hub, slug, actor, key) {
  if (sameName(hub.runner, actor.name)) return null
  if (sameName(hub.owner(slug), actor.name)) return null
  const resolved = store.resolve(key)
  const last = String(store.meta[resolved.key]?.updatedBy || '').trim()
  if (!last || last === 'unknown' || last === 'previous owner') return null
  if (sameName(last, actor.name)) return null
  return { key: resolved.key, by: last }
}

function rejectFileOwnership(res, store, hub, slug, actor, key) {
  const problem = fileOwnershipProblem(store, hub, slug, actor, key)
  if (!problem) return false
  send(res, 403, { ok: false, error: `${problem.by} put that file here - only they, or the person who runs this room, can change it.`, key: problem.key })
  return true
}

function serveEvents(req, res, hub, name) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  })
  res.write('data: {"type":"hello"}\n\n')
  listeners.set(res, { hub, name })
  const heartbeat = setInterval(() => {
    try {
      res.write(': keep\n\n')
    } catch {}
  }, 25_000)
  req.on('close', () => {
    clearInterval(heartbeat)
    listeners.delete(res)
  })
}

const GUIDE_FILE = path.join('Guide with pictures', 'Guide with pictures.html')

async function serveStatic(res, pathname) {
  const map = { '/': 'index.html', '/app.js': 'app.js', '/ui-utils.mjs': 'ui-utils.mjs', '/ui-help.mjs': 'ui-help.mjs', '/style.css': 'style.css', '/favicon.svg': 'favicon.svg', '/icon.png': 'icon.png', '/manifest.webmanifest': 'manifest.webmanifest', '/sw.js': 'sw.js', '/guide': GUIDE_FILE }
  const file = map[pathname]
  // Transfer copies carry program files only, so the picture guide can be
  // absent. Say where it lives instead of showing a bare "Not found".
  if (file === GUIDE_FILE && !fs.existsSync(path.join(ROOT, file))) {
    const body = Buffer.from(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Picture guide not found</title></head>' +
      '<body style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5;">' +
      '<h1>The picture guide is not in this copy</h1>' +
      '<p>This copy of Nexus Domain holds the program files only. On the computer that runs the app, open <strong>Guide with pictures.html</strong> in the <strong>Guide with pictures</strong> folder beside the program, or open <strong>Nexus Domain - Guide with pictures.docx</strong> in Word.</p>' +
      '</body></html>', 'utf8')
    res.writeHead(404, { 'Content-Type': UI_TYPES['.html'], 'Content-Length': body.length, 'Cache-Control': 'no-store' })
    res.end(body)
    return
  }
  if (!file || !fs.existsSync(path.join(ROOT, file))) {
    send(res, 404, { error: 'Not found' })
    return
  }
  // The service worker cache name follows the program version on disk, so a
  // new version starts a fresh cache and the old cached files are removed.
  const body = pathname === '/sw.js'
    ? Buffer.from(fs.readFileSync(path.join(ROOT, file), 'utf8').replaceAll('__NEXUS_VERSION__', currentVersion().replace(/[^0-9A-Za-z._-]/g, '') || 'unknown'), 'utf8')
    : fs.readFileSync(path.join(ROOT, file))
  res.writeHead(200, {
    'Content-Type': UI_TYPES[path.extname(file)] || 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

const uploadRoutes = createUploadRoutes({ send, readBody, broadcast, FILE_TYPES, MAX_UPLOAD, MAX_CHUNK })
const dmRoutes = createDmRoutes({ send, readBody, sendToPeople, knownName, FILE_TYPES, MAX_UPLOAD, MAX_CHUNK })

/* ---------- guest read-only links with an expiry time ---------- */
// A guest link lets one file be downloaded without the access code. It is
// stored beside the other server data and survives a restart.
const GUEST_LINKS_FILE = path.join(DATA_ROOT, 'guest-links.json')
let guestLinksCache = null
function guestLinks() {
  if (guestLinksCache) return guestLinksCache
  guestLinksCache = new Map()
  try {
    const rows = JSON.parse(fs.readFileSync(GUEST_LINKS_FILE, 'utf8'))
    const now = Date.now()
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row !== 'object' || typeof row.token !== 'string') continue
      const expiresAt = Date.parse(row.expiresAt)
      if (!Number.isFinite(expiresAt) || expiresAt <= now) continue
      guestLinksCache.set(row.token, {
        token: row.token,
        code: String(row.code || ''),
        room: String(row.room || ''),
        key: String(row.key || ''),
        name: String(row.name || ''),
        expiresAt: new Date(expiresAt).toISOString(),
      })
    }
  } catch {}
  return guestLinksCache
}
function guestLinksSave() {
  try {
    const tmp = `${GUEST_LINKS_FILE}.tmp`
    fs.writeFileSync(tmp, JSON.stringify([...guestLinks().values()]), { mode: 0o600 })
    fs.renameSync(tmp, GUEST_LINKS_FILE)
  } catch {}
}
function mintGuestToken() {
  return crypto.randomBytes(24).toString('base64url')
}
function parseGuestExpiryMs(body, url) {
  const now = Date.now()
  const max = 30 * 86400000
  const asDate = (value) => {
    if (typeof value !== 'string') return null
    const t = Date.parse(value)
    return Number.isFinite(t) && t > now ? Math.min(t - now, max) : null
  }
  for (const value of [body.expiresAt, url.searchParams.get('expiresAt')]) {
    const got = asDate(value)
    if (got) return got
  }
  const named = [
    ['expiresInMinutes', 60000], ['expiresInHours', 3600000], ['expiresInDays', 86400000],
  ]
  for (const [name, factor] of named) {
    const raw = body[name] !== undefined ? body[name] : url.searchParams.get(name)
    if (raw === null || raw === undefined || raw === '') continue
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return Math.min(n * factor, max)
  }
  const raw = body.expiresIn !== undefined ? body.expiresIn : url.searchParams.get('expiresIn')
  if (raw !== null && raw !== undefined && raw !== '') {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return Math.min(n * 1000, max)
  }
  return 3600000
}
const GUEST_CREATE_PATHS = new Set(['/api/share'])
const GUEST_DOWNLOAD_PATHS = new Set(['/api/guest-file'])
const GUEST_REVOKE_PATHS = new Set(['/api/share/revoke'])

function guestTokenFromRequest(url) {
  const q = url.searchParams.get('token')
  return q ? String(q) : ''
}

async function serveGuestDownload(req, res, token) {
  const record = guestLinks().get(String(token || ''))
  if (!record) { send(res, 404, { error: 'That link is not here' }); return }
  if (Date.parse(record.expiresAt) <= Date.now()) {
    guestLinks().delete(record.token)
    guestLinksSave()
    send(res, 404, { error: 'That link has expired' })
    return
  }
  const hub = domains.byCode(record.code)
  if (!hub) { send(res, 404, { error: 'That link is not here' }); return }
  const store = hub.store(hub.resolveSlug(record.room))
  const resolved = store.resolve(record.key)
  if (!fs.existsSync(resolved.file)) { send(res, 404, { error: 'That file is not here any more' }); return }
  const url = new URL(req.url, 'http://localhost')
  const inline = url.searchParams.get('open') === '1'
  const ext = path.extname(resolved.name).toLowerCase()
  const type = FILE_TYPES[ext] || 'application/octet-stream'
  const disposition = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(resolved.name)}`
  sendFileWithRange(req, res, resolved.file, type, disposition)
}

// A browser on another website should never be able to make a visitor's browser
// send files, chat or change settings here. Browsers mark such requests with an
// Origin or Sec-Fetch-Site value; normal page calls match this host, and simple
// test clients send neither. JSON routes also refuse a form-style content type,
// which is the one kind of cross-site POST that needs no permission prompt.
function rejectCrossSite(req, res, jsonRoute) {
  const origin = req.headers.origin
  if (origin) {
    let same = false
    try { same = new URL(origin).host === req.headers.host } catch {}
    if (!same) {
      send(res, 403, { error: 'Cross-site requests are not accepted' })
      return true
    }
  }
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
    send(res, 403, { error: 'Cross-site requests are not accepted' })
    return true
  }
  if (jsonRoute) {
    const type = String(req.headers['content-type'] || '').toLowerCase()
    if (type && !type.startsWith('application/json')) {
      send(res, 415, { error: 'Send this request as JSON' })
      return true
    }
  }
  return false
}

const requestHandler = async (req, res) => {
  const began = performance.now()
  const responses = pendingResponses.get(req.socket) || new Set()
  pendingResponses.set(req.socket, responses)
  responses.add(res)
  const request = {
    request: ++requestNumber,
    ip: visitorAddress(req),
    remotePort: req.socket.remotePort,
    method: http.METHODS.includes(req.method) ? req.method : 'OTHER',
    route: 'unrecognized',
  }
  res.once('finish', () => {
    responses.delete(res)
    connectionLog('response', {
      ...request, status: res.statusCode, ms: Math.round(performance.now() - began),
    })
  })
  res.once('close', () => {
    responses.delete(res)
    if (!res.writableFinished) connectionLog('request-aborted', {
      ...request, status: res.headersSent ? res.statusCode : null, ms: Math.round(performance.now() - began),
    })
  })
  let url
  try {
    url = new URL(req.url, 'http://localhost')
  } catch {
    connectionLog('request', request)
    send(res, 400, { error: 'The address was not readable' })
    return
  }
  const pathname = url.pathname
  request.route = LOG_ROUTES.has(pathname) ? pathname : 'unrecognized'
  connectionLog('request', request)

  try {
    if (!pathname.startsWith('/api/')) {
      await serveStatic(res, pathname)
      return
    }

    if (pathname === '/api/health' && req.method === 'GET') {
      send(res, 200, { ok: true, app: 'Nexus Domain' })
      return
    }

    const readsJson = ['POST', 'PUT', 'DELETE'].includes(req.method) && pathname !== '/api/file' && pathname !== '/api/upload/chunk' && pathname !== '/api/dm/file/chunk'
    if (rejectCrossSite(req, res, readsJson)) return
    const preBody = readsJson ? await readJson(req).catch(() => ({})) : {}

    if (pathname === '/api/join' && req.method === 'POST') {
      if (rejectWhileBlocked(req, res)) return
      const hub = domainFor(req, url, preBody)
      if (!hub) {
        rejectCode(req, res, url, preBody, 'That code did not work')
        return
      }
      codeAttempts.delete(attemptKey(req))
      // The join is the one moment a name is taken from the request itself:
      // it signs a session for that name, and every later call is believed
      // through the session rather than through whatever name it carries.
      const pc = sanitizeName(req.headers['x-nexus-pc'] || preBody.pc || 'computer').slice(0, 40)
      const joined = sanitizeName(preBody.name || '') || 'someone'
      const user = hub.touchUser(joined, pc)
      hub.touchPeer(pc, visitorAddress(req))
      const secure = isSecureRequest(req)
      const cookies = [sessionCookie(mintSession(joined, pc), Boolean(preBody.remember), secure)]
      if (preBody.remember) cookies.push(codeCookie(hub.roomCode, secure))
      broadcast({ type: 'people', by: user.name, pc }, hub)
      send(res, 200, { ok: true, who: user, domain: domainInfo(hub) }, { 'Set-Cookie': cookies })
      return
    }

    // Guest read-only links work without an access code: serve the file they
    // point at and return before the code check below.
    if (GUEST_DOWNLOAD_PATHS.has(pathname) && req.method === 'GET') {
      const token = guestTokenFromRequest(url)
      await serveGuestDownload(req, res, token)
      return
    }

    if (rejectWhileBlocked(req, res)) return
    const hub = domainFor(req, url, preBody)
    if (!hub) {
      rejectCode(req, res, url, preBody, 'Code needed')
      return
    }
    codeAttempts.delete(attemptKey(req))

    const actor = actorOf(req)
    const slug = hub.resolveSlug(preBody.room || url.searchParams.get('room'))
    const store = hub.store(slug)
    // Show the visitor the address they reached us on, not our best guess: they
    // already proved it works. The rest follow, so the Help page can list them.
    const here = clientAddress(req)
    const also = lanAddresses().map((ip) => `${PROTOCOL}://${ip}:${PORT}`).filter((a) => a !== here)
    const info = { address: here, nameAddress: nameAddress(), hostName: hostName(), port: PORT, categories: CATEGORIES, addresses: [here, ...also], isHost: isHostAddress(visitorAddress(req)), version: RUNNING_VERSION, installedVersion: currentVersion(), lastBackup: (() => { try { return     fs.readFileSync(path.join(DATA_ROOT, 'last-backup.txt'), 'utf8').trim() } catch { return '' } })() }

    // Routes kept in their own modules: uploads/downloads and direct messages.
    if (await uploadRoutes.handle(req, res, url, preBody, { hub, store, slug, actor })) return
    if (await dmRoutes.handle(req, res, url, preBody, { hub, actor })) return

    if (GUEST_CREATE_PATHS.has(pathname) && (req.method === 'POST' || req.method === 'PUT')) {
      const roomSlug = hub.resolveSlug(preBody.room || slug)
      const store2 = hub.store(roomSlug)
      const key = normalizeKey(preBody.key || '', preBody.name)
      const resolved = store2.resolve(key)
      if (!fs.existsSync(resolved.file)) { send(res, 404, { error: 'That file is not here any more' }); return }
      const expiresInMs = parseGuestExpiryMs(preBody, url)
      const token = mintGuestToken()
      const record = {
        token, code: hub.roomCode, room: roomSlug, key: resolved.key, name: resolved.name,
        expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
      }
      guestLinks().set(token, record)
      guestLinksSave()
      const linkPath = `/api/guest-file?token=${token}`
      send(res, 200, { ok: true, token, url: linkPath, link: linkPath, expiresAt: record.expiresAt, name: record.name, room: roomSlug })
      return
    }

    if (GUEST_REVOKE_PATHS.has(pathname) && (req.method === 'POST' || req.method === 'DELETE')) {
      const token = String(preBody.token || url.searchParams.get('token') || '')
      const record = guestLinks().get(token)
      if (!record || record.code !== hub.roomCode) { send(res, 404, { error: 'That link is not here' }); return }
      guestLinks().delete(token)
      guestLinksSave()
      send(res, 200, { ok: true })
      return
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      send(res, 200, {
        ok: true,
        code: hub.roomCode,
        domain: domainInfo(hub),
        who: { name: actor.name, pc: actor.pc },
        server: info,
        rooms: hub.rooms(),
        users: hub.users(),
        computers: hub.peers(),
        dms: hub.dmThreadsFor(actor.name),
        room: { slug, ...store.state() },
      })
      return
    }

    if (pathname === '/api/rooms' && req.method === 'GET') {
      send(res, 200, {
        ok: true,
        code: hub.roomCode,
        domain: domainInfo(hub),
        rooms: hub.rooms(),
        users: hub.users(),
        computers: hub.peers(),
        dms: hub.dmThreadsFor(actor.name),
        server: info,
      })
      return
    }

    if (pathname === '/api/rooms' && req.method === 'POST') {
      const room = hub.createRoom({ name: preBody.name, permanent: preBody.permanent !== false, note: preBody.note || '', by: actor.name })
      broadcast({ type: 'rooms', by: actor.name }, hub)
      send(res, 200, { ok: true, room })
      return
    }

    if (pathname === '/api/rooms/retire' && req.method === 'POST') {
      const result = hub.removeRoom(preBody.slug)
      broadcast({ type: 'rooms', by: actor.name }, hub)
      send(res, 200, { ok: true, ...result })
      return
    }

    if (pathname === '/api/rooms/bring-back' && req.method === 'POST') {
      const result = await hub.bringBack({ slug: preBody.slug, by: actor.name, pc: actor.pc })
      broadcast({ type: 'brought-back', room: result.slug, files: result.files, by: actor.name }, hub)
      send(res, 200, { ok: true, ...result })
      return
    }

    if (pathname === '/api/host/logs' && req.method === 'GET') {
      if (!info.isHost) {
        send(res, 403, { error: 'The connection log can only be read on the main computer' })
        return
      }
      const view = url.searchParams.get('view') || 'all'
      send(res, 200, { ok: true, file: LOG_FILE, ...readConnectionLogs([PREVIOUS_LOG, LOG_FILE], view) })
      return
    }

    // The host can clear its own connection logs. Sharing continues and a new
    // file starts with the next event.
    if (pathname === '/api/host/logs/clear' && req.method === 'POST') {
      if (!info.isHost) {
        send(res, 403, { error: 'The connection log can only be cleared on the main computer' })
        return
      }
      try {
        fs.rmSync(LOG_FILE, { force: true })
        fs.rmSync(PREVIOUS_LOG, { force: true })
        logBytes = 0
      } catch {}
      send(res, 200, { ok: true })
      return
    }

    // Half-sent files waiting across every room on this computer, and a way to
    // cancel one that nobody will finish. Host only, like the logs above.
    if (pathname === '/api/host/uploads' && req.method === 'GET') {
      if (!info.isHost) {
        send(res, 403, { error: 'Half-sent files can only be seen on the main computer' })
        return
      }
      const rows = []
      for (const [domain, each] of domains.hubs) {
        for (const room of each.rooms()) {
          let parts = []
          try { parts = each.store(room.slug).listParts() } catch { continue }
          for (const part of parts) {
            rows.push({ domain, label: each.name || domain, room: room.slug, ...part })
          }
        }
      }
      rows.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
      send(res, 200, { ok: true, rows: rows.slice(0, 200) })
      return
    }

    if (pathname === '/api/host/uploads/cancel' && req.method === 'POST') {
      if (!info.isHost) {
        send(res, 403, { error: 'Half-sent files can only be cancelled on the main computer' })
        return
      }
      const id = String(preBody.id || '')
      let removed = false
      for (const each of domains.hubs.values()) {
        for (const room of each.rooms()) {
          try {
            if (each.store(room.slug).cancelPart(id)) { removed = true; break }
          } catch {}
        }
        if (removed) break
      }
      if (!removed) {
        send(res, 404, { error: 'That half-sent file is not here any more' })
        return
      }
      send(res, 200, { ok: true })
      return
    }

    // Every current file in this room as one ordinary zip download, streamed
    // from disk. History, messages and room details are not included.
    if (pathname === '/api/room/zip' && req.method === 'GET') {
      const label = sanitizeName(roomName(hub, slug)).slice(0, 40) || 'room'
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`nexus-domain-${label}.zip`)}`,
        'Cache-Control': 'no-store',
      })
      try {
        await writeBackupZip(res, [{ base: store.libraryDir, prefix: label }])
      } catch {
        if (!res.writableEnded) res.destroy()
      }
      return
    }

    if (pathname === '/api/versions' && req.method === 'GET') {
      send(res, 200, { ok: true, room: slug, ...store.versionList(url.searchParams.get('key') || '') })
      return
    }

    if (pathname === '/api/version' && req.method === 'GET') {
      const blob = store.versionBlob(url.searchParams.get('key') || '', url.searchParams.get('id') || '')
      if (!blob) {
        send(res, 404, { error: 'That saved copy is not here' })
        return
      }
      const ext = path.extname(blob.name).toLowerCase()
      const label = `${blob.name.replace(/\.[^.]+$/, '')} (rev ${blob.version.rev})${ext}`
      res.writeHead(200, {
        'Content-Type': FILE_TYPES[ext] || 'application/octet-stream',
        'Content-Length': fs.statSync(blob.file).size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(label)}`,
        'Cache-Control': 'no-store',
      })
      fs.createReadStream(blob.file).pipe(res)
      return
    }

    if (pathname === '/api/qr' && req.method === 'GET') {
      const svg = qrSvg(url.searchParams.get('text') || '')
      send(res, 200, svg, { 'Content-Type': 'image/svg+xml; charset=utf-8' })
      return
    }

    // The host's recycle bin: files deleted from any room, waiting two weeks.
    if (pathname === '/api/trash' && req.method === 'GET') {
      if (!isHostAddress(visitorAddress(req))) {
        send(res, 403, { error: 'The recently removed list opens on the main computer only.' })
        return
      }
      const rows = []
      for (const [domain, hub] of domains.hubs) {
        const label = hub.name || domain
        for (const room of hub.rooms()) {
          try {
            for (const row of hub.store(room).listDeleted()) {
              rows.push({
                domain,
                label,
                room,
                key: row.key,
                name: row.key.split('/').pop(),
                removedAt: row.removedAt,
                removedBy: row.removedBy,
              })
            }
          } catch {}
        }
      }
      rows.sort((a, b) => String(b.removedAt).localeCompare(String(a.removedAt)))
      send(res, 200, { ok: true, rows: rows.slice(0, 100) })
      return
    }

    if (pathname === '/api/trash/restore' && req.method === 'POST') {
      if (!isHostAddress(visitorAddress(req))) {
        send(res, 403, { error: 'Files come back on the main computer only.' })
        return
      }
      const hub = domains.hubs.get(String(preBody.domain || ''))
      if (!hub) {
        send(res, 404, { error: 'That domain is not open.' })
        return
      }
      const wanted = String(preBody.room || '')
      if (!hub.rooms().includes(wanted)) {
        send(res, 404, { error: 'That room is not open.' })
        return
      }
      try {
        const who = actor ? actor.name : 'host'
        const pc = actor ? actor.pc : ''
        const result = await hub.store(wanted).restoreDeleted({ key: String(preBody.key || ''), by: who, pc })
        broadcast({ type: 'file', room: wanted, action: 'restore', key: result.key, by: who, pc }, hub)
        send(res, 200, { ok: true, ...result })
      } catch (error) {
        send(res, 400, { error: (error && error.message) || 'That file could not come back.' })
      }
      return
    }

    // Every sign-in keeps its own door key; the host can see them and end one.
    if (pathname === '/api/sessions' && req.method === 'GET') {
      if (!isHostAddress(visitorAddress(req))) {
        send(res, 403, { error: 'The device list opens on the main computer only.' })
        return
      }
      send(res, 200, { ok: true, rows: listSessions() })
      return
    }

    if (pathname === '/api/sessions/end' && req.method === 'POST') {
      if (!isHostAddress(visitorAddress(req))) {
        send(res, 403, { error: 'Devices are ended on the main computer only.' })
        return
      }
      const ended = endSession(preBody.id)
      if (!ended) {
        send(res, 404, { error: 'That device is not on the list.' })
        return
      }
      send(res, 200, { ok: true, ended })
      return
    }

    if (pathname === '/api/backups/file' && req.method === 'GET') {
      if (!isHostAddress(visitorAddress(req))) {
        send(res, 403, { error: 'Backups are downloaded on the main computer only.' })
        return
      }
      const name = String(url.searchParams.get('name') || '')
      if (!/^[A-Za-z0-9._-]+\.zip$/.test(name)) { send(res, 400, { error: 'Bad backup name.' }); return }
      const file = path.join(DATA_ROOT, 'Backups', name)
      if (!fs.existsSync(file)) { send(res, 404, { error: 'Not found.' }); return }
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' })
      fs.createReadStream(file).pipe(res)
      return
    }

    if (pathname === '/api/restore-backup' && req.method === 'POST') {
      if (!isHostAddress(visitorAddress(req))) {
        send(res, 403, { error: 'Restore runs on the main computer only.' })
        return
      }
      const name = String(preBody.name || '')
      if (!/^[A-Za-z0-9._-]+\.zip$/.test(name)) { send(res, 400, { error: 'Bad backup name.' }); return }
      const zipPath = path.join(DATA_ROOT, 'Backups', name)
      if (!fs.existsSync(zipPath)) { send(res, 404, { error: 'Backup not found.' }); return }
      const domainsDir = path.join(DATA_ROOT, 'Domains')
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const stageDir = path.join(DATA_ROOT, `.restore-stage-${stamp}`)
      const keptDir = path.join(DATA_ROOT, `Domains.before-restore-${stamp}`)
      const keptRetired = path.join(DATA_ROOT, `Retired domains.before-restore-${stamp}`)
      // Extract into a staging folder first, so a failed or partial
      // extraction can never leave a half-written Domains folder.
      try { fs.rmSync(stageDir, { recursive: true, force: true }) } catch {}
      fs.mkdirSync(stageDir, { recursive: true })
      const ok = extractZip(zipPath, stageDir)
      const stagedDomains = path.join(stageDir, 'Domains')
      if (!ok || !fs.existsSync(stagedDomains)) {
        try { fs.rmSync(stageDir, { recursive: true, force: true }) } catch {}
        send(res, 500, { error: 'Could not extract the backup.' })
        return
      }
      // Swap the live folders for the extracted ones, keeping the old data.
      try {
        if (fs.existsSync(domainsDir)) fs.renameSync(domainsDir, keptDir)
        fs.renameSync(stagedDomains, domainsDir)
        const stagedRetired = path.join(stageDir, 'Retired domains')
        if (fs.existsSync(stagedRetired)) {
          const retiredDir = path.join(DATA_ROOT, 'Retired domains')
          if (fs.existsSync(retiredDir)) fs.renameSync(retiredDir, keptRetired)
          fs.renameSync(stagedRetired, retiredDir)
        }
      } catch (error) {
        // Roll back: restore any moved folder whose live replacement is missing.
        try { if (fs.existsSync(keptDir) && !fs.existsSync(domainsDir)) fs.renameSync(keptDir, domainsDir) } catch {}
        try { if (fs.existsSync(keptRetired) && !fs.existsSync(path.join(DATA_ROOT, 'Retired domains'))) fs.renameSync(keptRetired, path.join(DATA_ROOT, 'Retired domains')) } catch {}
        try { fs.rmSync(stageDir, { recursive: true, force: true }) } catch {}
        send(res, 500, { error: 'Could not apply the restored data: ' + error.message })
        return
      }
      try { fs.rmSync(stageDir, { recursive: true, force: true }) } catch {}
      send(res, 200, { ok: true, kept: path.basename(keptDir), message: 'Restart Nexus Domain to use the restored data.' })
      return
    }

    if (pathname === '/api/backups' && req.method === 'GET') {
      if (!isHostAddress(visitorAddress(req))) {
        send(res, 403, { error: 'Backups are listed on the main computer only.' })
        return
      }
      const dir = path.join(DATA_ROOT, 'Backups')
      let files = []
      try {
        files = fs.readdirSync(dir)
          .filter((name) => name.endsWith('.zip'))
          .map((name) => {
            const stat = fs.statSync(path.join(dir, name))
            return { name, size: stat.size, mtime: stat.mtime.toISOString() }
          })
          .sort((a, b) => (a.mtime < b.mtime ? 1 : -1))
      } catch {}
      send(res, 200, { files })
      return
    }

    if (pathname === '/api/search' && req.method === 'GET') {
      if (!isHostAddress(visitorAddress(req))) {
        send(res, 403, { error: 'Search runs on the main computer only.' })
        return
      }
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase()
      if (q.length < 2) { send(res, 200, { files: [], messages: [] }); return }
      const files = []
      const messages = []
      const textExt = new Set(['txt', 'md', 'markdown', 'csv', 'json', 'xml', 'html', 'htm', 'css', 'js', 'log', 'ts', 'yaml', 'yml'])
      for (const room of hub.rooms()) {
        const store = hub.store(room.slug)
        for (const file of store.entries()) {
          const name = String(file.name)
          if (name.toLowerCase().includes(q)) {
            files.push({ room: room.name, slug: room.slug, name, key: file.key })
            continue
          }
          const ext = name.split('.').pop().toLowerCase()
          if (!textExt.has(ext) || (file.size || 0) > 200000) continue
          try {
            const resolved = store.resolve(file.key)
            const content = fs.readFileSync(resolved.file, 'utf8')
            const lower = content.toLowerCase()
            const at = lower.indexOf(q)
            if (at >= 0) {
              const start = Math.max(0, at - 60)
              const snippet = content.slice(start, start + 160).replace(/\s+/g, ' ').trim()
              files.push({ room: room.name, slug: room.slug, name, key: file.key, snippet })
            }
          } catch {}
        }
        for (const message of store.messageLog || []) {
          const text = String(message.text || (message.file ? message.file.name : '') || '')
          if (text.toLowerCase().includes(q)) {
            messages.push({ room: room.name, slug: room.slug, by: message.by, text: text.slice(0, 200), at: message.at })
          }
        }
      }
      send(res, 200, { files: files.slice(0, 100), messages: messages.slice(0, 100) })
      return
    }

    if (pathname === '/api/backup/copy' && req.method === 'POST') {
      if (!isHostAddress(visitorAddress(req))) {
        send(res, 403, { error: 'Off-site backup runs on the main computer only.' })
        return
      }
      const target = offsiteBackupFolder()
      if (!target) {
        send(res, 400, { error: 'No off-site folder found. Set a backup folder, or sign in to OneDrive, Dropbox, Google Drive or iCloud on this computer. Nothing was copied.' })
        return
      }
      const folder = target.folder
      try { fs.mkdirSync(folder, { recursive: true }) } catch {}
      await runNightlyBackup()
      const dir = path.join(DATA_ROOT, 'Backups')
      const zips = fs.readdirSync(dir)
        .filter((name) => name.endsWith('.zip'))
        .map((name) => ({ name, t: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.t - a.t)
      if (!zips.length) { send(res, 500, { error: 'No backup was created.' }); return }
      const src = path.join(dir, zips[0].name)
      const dest = path.join(folder, zips[0].name)
      try {
        fs.copyFileSync(src, dest)
      } catch (error) {
        send(res, 500, { error: `Could not copy the backup: ${error.message}` })
        return
      }
      send(res, 200, { ok: true, file: zips[0].name, folder, offsite: true, kind: target.kind, service: target.service || '' })
      return
    }

    if (pathname === '/api/backup' && req.method === 'GET') {
      if (!isHostAddress(visitorAddress(req))) {
        send(res, 403, { error: 'A backup runs on the main computer only.' })
        return
      }
      const dirs = backupDirs()
      const now = new Date()
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="nexus-domain-backup-${stamp}.zip"`,
        'Cache-Control': 'no-store',
      })
      try {
        await writeBackupZip(res, dirs)
        try { fs.writeFileSync(path.join(DATA_ROOT, 'last-backup.txt'), new Date().toISOString()) } catch {}
      } catch {
        if (!res.writableEnded) res.destroy()
        return
      }
      return
    }

    if (pathname === '/api/restore' && req.method === 'POST') {
      if (rejectFileOwnership(res, store, hub, slug, actor, preBody.key)) return
      const result = await store.restore({ key: preBody.key, versionId: preBody.versionId, by: actor.name, pc: actor.pc })
      broadcast({ type: 'file', room: slug, action: 'restore', key: result.key, by: actor.name, pc: actor.pc }, hub)
      send(res, 200, { ok: true, room: slug, ...result })
      return
    }

    if (pathname === '/api/delete' && req.method === 'POST') {
      if (rejectFileOwnership(res, store, hub, slug, actor, preBody.key)) return
      const result = await store.remove({ key: preBody.key, by: actor.name, pc: actor.pc })
      broadcast({ type: 'file', room: slug, action: 'delete', key: result.key, by: actor.name, pc: actor.pc }, hub)
      send(res, 200, { ok: true, room: slug, ...result })
      return
    }

    if (pathname === '/api/move' && req.method === 'POST') {
      if (rejectFileOwnership(res, store, hub, slug, actor, preBody.key)) return
      const result = await store.move({
        key: preBody.key,
        category: preBody.category,
        name: preBody.name,
        by: actor.name,
        pc: actor.pc,
      })
      broadcast({ type: 'file', room: slug, action: 'move', key: result.key, by: actor.name, pc: actor.pc }, hub)
      send(res, 200, { ok: true, room: slug, ...result })
      return
    }

    if (pathname === '/api/note/create' && req.method === 'POST') {
      const result = await store.createNote({ name: preBody.name, by: actor.name, pc: actor.pc })
      broadcast({ type: 'file', room: slug, action: 'add', key: result.key, by: actor.name, pc: actor.pc }, hub)
      send(res, 200, { ok: true, room: slug, ...result })
      return
    }

    if (pathname === '/api/note' && req.method === 'GET') {
      send(res, 200, { ok: true, room: slug, ...store.readNote(url.searchParams.get('key') || '') })
      return
    }

    if (pathname === '/api/note' && req.method === 'PUT') {
      const result = await store.writeNote({
        key: preBody.key,
        text: preBody.text ?? '',
        baseRev: preBody.baseRev ?? null,
        by: actor.name,
        pc: actor.pc,
      })
      if (result.conflict) {
        send(res, 409, { ok: false, room: slug, ...result })
        return
      }
      broadcast({ type: 'note', room: slug, key: result.key, by: actor.name, pc: actor.pc, rev: result.rev }, hub)
      send(res, 200, { ok: true, room: slug, ...result })
      return
    }

    if (pathname === '/api/editing' && req.method === 'POST') {
      store.markEditing(preBody.key, actor.name)
      broadcast({ type: 'editing', room: slug, key: preBody.key, by: actor.name }, hub)
      send(res, 200, { ok: true })
      return
    }

    if (pathname === '/api/open' && req.method === 'POST') {
      const result = preBody.cancel
        ? store.endOutForEdit({ key: preBody.key, by: actor.name })
        : store.markOutForEdit({ key: preBody.key, by: actor.name, pc: actor.pc, app: preBody.app })
      broadcast({ type: 'open', room: slug, key: result.key, by: actor.name, pc: actor.pc, app: preBody.app || '', cancel: !!preBody.cancel }, hub)
      send(res, 200, { ok: true, room: slug, ...result })
      return
    }

    if (pathname === '/api/chat' && req.method === 'POST') {
      const message = store.postMessage({ by: actor.name, pc: actor.pc, kind: 'chat', text: preBody.text })
      broadcast({ type: 'msg', room: slug, message }, hub)
      send(res, 200, { ok: true, room: slug, message })
      return
    }

    if (pathname === '/api/announce' && req.method === 'POST') {
      const roomOwner = hub.owner(slug)
      if (!roomOwner) {
        send(res, 409, { ok: false, needsClaim: true, room: slug, name: roomName(hub, slug) })
        return
      }
      if (roomOwner !== actor.name) {
        send(res, 403, { ok: false, error: `${roomOwner} runs this room`, owner: roomOwner })
        return
      }
      const message = store.postMessage({ by: actor.name, pc: actor.pc, kind: 'announce', text: preBody.text })
      broadcast({ type: 'announce', room: slug, roomName: roomName(hub, slug), message }, hub)
      send(res, 200, { ok: true, room: slug, message })
      return
    }

    if (pathname === '/api/messages' && req.method === 'GET') {
      send(res, 200, { ok: true, room: slug, messages: store.messagesSince(url.searchParams.get('since')) })
      return
    }

    // Taking back your own words. The line stays in the list as "deleted" so
    // nobody reads a conversation with a hole punched silently in it, and the
    // original goes to the room's deleted log for the person running the room.
    if (pathname === '/api/messages/delete' && req.method === 'POST') {
      const result = store.removeMessage({ id: preBody.id, by: actor.name })
      broadcast({ type: 'msg-delete', room: slug, id: result.message.id, by: actor.name }, hub)
      send(res, 200, { ok: true, room: slug, message: result.message })
      return
    }

    if (pathname === '/api/messages/deleted' && req.method === 'GET') {
      const roomOwner = hub.owner(slug)
      if (!roomOwner || roomOwner !== actor.name) {
        send(res, 403, { ok: false, error: `Only ${roomOwner || 'the person who runs this room'} can read deleted messages` })
        return
      }
      send(res, 200, { ok: true, room: slug, deleted: store.deletedMessages() })
      return
    }

    if (pathname === '/api/claim' && req.method === 'POST') {
      const result = hub.claimRoom({ slug, by: actor.name })
      broadcast({ type: 'rooms', by: actor.name }, hub)
      send(res, 200, { ok: true, ...result })
      return
    }

    if (pathname === '/api/handover' && req.method === 'POST') {
      const result = hub.handoverRoom({ slug, by: actor.name, to: preBody.to })
      broadcast({ type: 'rooms', by: actor.name }, hub)
      send(res, 200, { ok: true, ...result })
      return
    }

    // Domains. Your code puts you in one of them; these are the only ways to
    // make or change one, and every one of them needs you to be the person who
    // runs that domain - the same rule that governs a room.
    if (pathname === '/api/domains' && req.method === 'GET') {
      const managed = domains.list().filter((entry) => entry.runner && entry.runner === actor.name)
      send(res, 200, { ok: true, current: domainInfo(hub), managed, limit: MAX_DOMAINS })
      return
    }

    if (pathname === '/api/domains' && req.method === 'POST') {
      const made = domains.create({ name: preBody.name, by: actor.name })
      send(res, 200, { ok: true, domain: domainInfo(made), code: made.roomCode })
      return
    }

    if (pathname === '/api/domains/claim' && req.method === 'POST') {
      if (hub.runner && hub.runner !== actor.name) {
        send(res, 409, { ok: false, error: `${hub.runner} runs ${hub.name}`, runner: hub.runner })
        return
      }
      hub.setRunner(actor.name)
      send(res, 200, { ok: true, domain: domainInfo(hub) })
      return
    }

    if (pathname === '/api/domains/rename' && req.method === 'POST') {
      requireRunner(hub, actor)
      hub.setName(preBody.name)
      send(res, 200, { ok: true, domain: domainInfo(hub) })
      return
    }

    if (pathname === '/api/domains/code' && req.method === 'POST') {
      requireRunner(hub, actor)
      // newCode, not code: the presented code picks which domain you are
      // standing in, and it must not be overwritten by the number you are
      // trying to give it.
      const clean = String(preBody.newCode ?? '').trim()
      const clash = domains.byCode(clean)
      if (clash && clash !== hub) {
        send(res, 409, { ok: false, error: `${clash.name} already uses ${clean}` })
        return
      }
      hub.setCode(clean)
      // Everyone sitting in this domain is now holding a code that no longer
      // opens it, so the live channel tells them rather than leaving them stuck.
      broadcast({ type: 'domain-code', domain: domainInfo(hub) }, hub)
      send(res, 200, { ok: true, domain: domainInfo(hub), code: hub.roomCode })
      return
    }

    if (pathname === '/api/domains/retire' && req.method === 'POST') {
      requireRunner(hub, actor)
      const result = domains.retire({ slug: hub.slug })
      broadcast({ type: 'domain-closed', domain: domainInfo(hub) }, hub)
      send(res, 200, { ok: true, ...result })
      return
    }

    // Updates. The packs live on this computer's own disk, so this answers with
    // no internet anywhere in it - it is simply a list of what is in the folder.
    if (pathname === '/api/update-check' && req.method === 'GET') {
      sendJson(res, 200, { current: currentVersion(), latest: LATEST_VERSION, updateUrl: process.env.NEXUS_UPDATE_URL || SETTINGS['update-url'] || null })
      return true
    }

    // One-click update: download the newest pack if needed, check it, then let
    // "Update from pack.cmd" do the replacing after this process stops.
    if (pathname === '/api/update/apply' && req.method === 'POST') {
      if (!isHostAddress(visitorAddress(req))) {
        send(res, 403, { error: 'Updates run on the main computer only.' })
        return
      }
      let packs = updatePacks().filter((pack) => compareVersions(pack.version, currentVersion()) > 0)
      if (!packs.length) {
        const packUrl = process.env.NEXUS_UPDATE_PACK_URL || SETTINGS['update-pack-url']
        if (!packUrl) {
          send(res, 400, { error: 'No newer pack is in the Updates folder. Download the pack from the updates page, put it in the Updates folder, then press Update again.' })
          return
        }
        try {
          const response = await fetch(packUrl, { cache: 'no-store' })
          if (!response.ok) throw new Error(`download failed (${response.status})`)
          const fromHeader = String(response.headers.get('content-disposition') || '').match(/nexus-domain-(?:update|full)-\d+(?:\.\d+){0,3}\.zip/)
          const name = fromHeader ? fromHeader[0] : path.basename(new URL(packUrl).pathname)
          if (!UPDATE_PACK.test(name)) throw new Error('the download is not a Nexus Domain pack')
          const bytes = Buffer.from(await response.arrayBuffer())
          if (bytes.length > 500 * 1024 * 1024) throw new Error('the pack is too large')
          const want = String(process.env.NEXUS_UPDATE_SHA256 || SETTINGS['update-sha256'] || '').toLowerCase()
          const got = crypto.createHash('sha256').update(bytes).digest('hex')
          if (want && got !== want) throw new Error('the pack hash does not match update-sha256')
          fs.mkdirSync(UPDATE_DIR, { recursive: true })
          fs.writeFileSync(path.join(UPDATE_DIR, name), bytes)
        } catch (error) {
          send(res, 502, { error: `Could not download the pack: ${error.message}` })
          return
        }
        packs = updatePacks().filter((pack) => compareVersions(pack.version, currentVersion()) > 0)
      }
      const pack = packs[0]
      if (!pack) { send(res, 400, { error: 'No newer pack is available.' }); return }
      const script = path.join(SEA_MODE ? path.dirname(process.execPath) : ROOT, 'Update from pack.cmd')
      if (process.platform !== 'win32' || !fs.existsSync(script)) {
        send(res, 400, { error: process.platform !== 'win32'
          ? 'One-click update needs Windows. Download the pack from the updates page and follow the manual steps for this computer.'
          : 'One-click update needs "Update from pack.cmd" beside the program. Use the manual steps in Help.' })
        return
      }
      let expected = ''
      try {
        for (const line of fs.readFileSync(path.join(UPDATE_DIR, 'manifest.txt'), 'utf8').split(/\r?\n/)) {
          if (!line.includes(pack.file)) continue
          const found = /[a-f0-9]{64}/i.exec(line)
          if (found) { expected = found[0].toLowerCase(); break }
        }
      } catch {}
      if (expected) {
        const got = crypto.createHash('sha256').update(fs.readFileSync(path.join(UPDATE_DIR, pack.file))).digest('hex')
        if (got !== expected) { send(res, 400, { error: 'The pack does not match the hash in Updates/manifest.txt. Nothing was changed.' }); return }
      }
      try {
        spawn('cmd.exe', ['/c', 'start', '""', script, path.join(UPDATE_DIR, pack.file)], { cwd: path.dirname(script), detached: true, stdio: 'ignore' }).unref()
      } catch (error) {
        send(res, 500, { error: `Could not start the update script: ${error.message}` })
        return
      }
      send(res, 200, { ok: true, pack: pack.file, version: pack.version })
      setTimeout(() => {
        connectionLog('server-stopping', { port: PORT, signal: 'update' })
        server.close(() => process.exit(0))
        setTimeout(() => process.exit(0), 800)
      }, 1500)
      return
    }
    if (pathname === '/api/updates' && req.method === 'GET') {
      send(res, 200, {
        ok: true,
        current: RUNNING_VERSION,
        installed: currentVersion(),
        packs: updatePacks(),
        isRunner: Boolean(hub.runner) && hub.runner === actor.name,
      })
      return
    }

    if (pathname === '/api/updates/file' && req.method === 'GET') {
      const pack = findUpdatePack(url.searchParams.get('name'))
      if (!pack) {
        send(res, 404, { error: 'That pack is not on this computer' })
        return
      }
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': fs.statSync(pack.file).size,
        'Content-Disposition': `attachment; filename="${pack.name}"`,
        'Cache-Control': 'no-store',
      })
      fs.createReadStream(pack.file).pipe(res)
      return
    }

    // What the little watcher helper on each computer polls. Plain text, so a
    // Mac shell and a Windows batch file can both read it without a JSON tool.
    if (pathname === '/api/watch.txt' && req.method === 'GET') {
      const at = new Date().toISOString()
      const since = String(url.searchParams.get('since') || '')
      const found = []
      if (since) {
        for (const room of hub.rooms()) {
          for (const message of hub.store(room.slug).messageLog) {
            if (message.kind !== 'announce' || message.at <= since || !message.text) continue
            found.push({ at: message.at, line: [room.name, message.by, message.text].map(oneLine).join('\t') })
          }
        }
        // A direct message is addressed to one person, and it only ever comes
        // back out for that person's own watcher file.
        const watching = knownName(req, actor).toLowerCase()
        if (watching && watching !== 'someone' && watching !== 'untitled') {
          for (const thread of Object.values(hub.dmLog)) {
            for (const message of thread) {
              if (message.at <= since) continue
              if (String(message.to).toLowerCase() !== watching) continue
              const text = message.text || (message.file ? `Sent a file: ${message.file.name}` : '')
              if (!text) continue
              found.push({ at: message.at, line: ['Direct', message.from, text].map(oneLine).join('\t') })
            }
          }
        }
      }
      found.sort((a, b) => a.at.localeCompare(b.at))
      const rows = found.slice(-20).map((row) => `${row.line}\n`).join('')
      send(res, 200, `since ${at}\n${rows}`, { 'Content-Type': 'text/plain; charset=utf-8' })
      return
    }

    if (pathname === '/api/watch.cmd' && req.method === 'GET') {
      const watching = knownName(req, actor)
      send(res, 200, watcherCmd(clientAddress(req), hub.roomCode, watching, mintSession(watching, actor.pc, 3650)), {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="Watch messages.cmd"',
      })
      return
    }

    if (pathname === '/api/watch.command' && req.method === 'GET') {
      const watching = knownName(req, actor)
      send(res, 200, watcherCommand(clientAddress(req), hub.roomCode, watching, mintSession(watching, actor.pc, 3650)), {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': 'attachment; filename="Watch messages.command"',
      })
      return
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      serveEvents(req, res, hub, knownName(req, actor))
      return
    }

    send(res, 404, { error: 'Not found' })
  } catch (error) {
    if (!res.writableEnded) {
      send(res, error.statusCode || 500, { error: error.message || 'Something went wrong' })
    }
  }
}

// Optional HTTPS on the LAN. Off by default; turn it on with NEXUS_DOMAIN_HTTPS=1,
// a "https = on" line in settings.txt, or the --https flag. A self-signed
// certificate is created on first run and reused after that. Browsers will warn
// once; accept it to encrypt traffic on the network.
const HTTPS_FLAG = process.env.NEXUS_DOMAIN_HTTPS === '1' || String(SETTINGS.https || '').toLowerCase() === 'on' || process.argv.includes('--https')
function ensureCert() {
  if (!HTTPS_FLAG) return null
  const dir = path.join(DATA_ROOT, 'certs')
  const keyFile = path.join(dir, 'server.key')
  const crtFile = path.join(dir, 'server.crt')
  if (fs.existsSync(keyFile) && fs.existsSync(crtFile)) return { keyFile, crtFile }
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  const san = ['DNS:' + os.hostname(), ...lanAddresses().map((ip) => 'IP:' + ip), 'IP:127.0.0.1', 'DNS:localhost'].join(',')
  const result = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', crtFile, '-days', '3650', '-subj', `/CN=${os.hostname()}`, '-addext', `subjectAltName=${san}`], { stdio: 'pipe' })
  if (result.status !== 0 || !fs.existsSync(crtFile)) {
    console.error('Could not create an HTTPS certificate:', String(result.stderr || '').trim())
    return null
  }
  return { keyFile, crtFile }
}
const CERT = ensureCert()
if (CERT) {
  HTTPS_MODE = true
  PROTOCOL = 'https'
}
const server = CERT
  ? https.createServer({ key: fs.readFileSync(CERT.keyFile), cert: fs.readFileSync(CERT.crtFile) }, requestHandler)
  : http.createServer(requestHandler)

server.on('connection', (socket) => {
  const began = performance.now()
  const peer = { ip: socket.remoteAddress, remotePort: socket.remotePort, localIp: socket.localAddress, port: socket.localPort }
  connectionLog('tcp-open', peer)
  socket.once('error', (error) => connectionLog('tcp-error', { ...peer, error: networkErrorCode(error) }))
  socket.once('close', (hadError) => connectionLog('tcp-close', {
    ...peer, hadError, ms: Math.round(performance.now() - began),
  }))
})

server.on('clientError', (error, socket) => {
  if (socket.destroyed) return
  if (invalidSockets.has(socket)) {
    socket.destroy()
    return
  }
  invalidSockets.add(socket)
  const https = error.rawPacket?.[0] === 0x16 && error.rawPacket?.[1] === 0x03
  connectionLog('client-error', {
    ip: socket.remoteAddress, remotePort: socket.remotePort, error: networkErrorCode(error),
    ...(https ? { hint: 'https-on-http-port' } : {}),
  })
  const responseStarted = [...(pendingResponses.get(socket) || [])].some((res) => res.headersSent)
  if (error.code === 'ECONNRESET' || !socket.writable || responseStarted) {
    socket.destroy()
    return
  }
  const status = error.code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large'
    : error.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? '408 Request Timeout'
    : error.code === 'HPE_CHUNK_EXTENSIONS_OVERFLOW' ? '413 Payload Too Large'
    : '400 Bad Request'
  const deadline = setTimeout(() => socket.destroy(), 1000).unref()
  socket.once('close', () => clearTimeout(deadline))
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy())
})

server.on('close', () => connectionLog('server-stop', { port: PORT }))

function roomName(hub, slug) {
  return hub.rooms().find((room) => room.slug === slug)?.name || slug
}

function domainInfo(hub) {
  return { name: hub.name, slug: hub.slug, code: hub.roomCode, runner: hub.runner, rooms: hub.rooms().length }
}

// One person runs one domain, the same way one person runs a room: whoever made
// it. Renaming it, changing its code or closing it needs that person.
function requireRunner(hub, actor) {
  if (!hub.runner) {
    const error = new Error(`Press Domains and take charge of ${hub.name} first`)
    error.statusCode = 409
    throw error
  }
  if (hub.runner !== actor.name) {
    const error = new Error(`${hub.runner} runs ${hub.name}`)
    error.statusCode = 403
    throw error
  }
}

function oneLine(text) {
  return String(text ?? '').replace(/[\t\r\n]+/g, ' ').slice(0, 600)
}

// The Updates folder beside the program holds the packs "Publish update.cmd"
// makes. They are program files, nobody's work, so anyone standing in the domain
// can see and take them - and nothing here touches the internet.
// Packs and the hash list live in the data folder. In the packaged exe the
// program folder is inside the read-only executable, so it cannot hold them.
const UPDATE_DIR = path.join(DATA_ROOT, 'Updates')
const UPDATE_PACK = /^nexus-domain-(update|full)-(\d+(?:\.\d+){0,3})\.zip$/
const UPDATE_LABEL = { update: 'Update pack', full: 'First-time pack' }

function versionParts(text) {
  return String(text).split('.').map((part) => Number(part) || 0)
}

// 1.10 comes after 1.9, which is the whole reason this is not a plain text sort.
function compareVersions(a, b) {
  const left = versionParts(a)
  const right = versionParts(b)
  for (let at = 0; at < Math.max(left.length, right.length); at += 1) {
    const diff = (left[at] || 0) - (right[at] || 0)
    if (diff) return diff
  }
  return 0
}

function currentVersion() {
  try {
    return fs.readFileSync(path.join(ROOT, 'version.txt'), 'utf8').trim() || 'not recorded'
  } catch {
    return 'not recorded'
  }
}

// Optional remote version check. Set update-url in settings.txt or
// NEXUS_UPDATE_URL in the environment to a URL that returns either a plain
// version string or {"version":"..."}. The result is logged on startup.
let LATEST_VERSION = null
async function checkForUpdate() {
  const url = process.env.NEXUS_UPDATE_URL || SETTINGS['update-url']
  if (!url) return
  try {
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) return
    const text = await res.text()
    let latest = text.trim()
    try { const j = JSON.parse(latest); if (j && j.version) latest = String(j.version).trim() } catch {}
    LATEST_VERSION = latest
    if (latest && latest !== currentVersion() && latest !== 'not recorded') {
      console.log(`  A newer version is available: ${latest} (you have ${currentVersion()})`)
    }
  } catch {}
}

function updatePacks() {
  let names
  try {
    names = fs.readdirSync(UPDATE_DIR)
  } catch {
    return []
  }
  const found = []
  for (const name of names) {
    const match = UPDATE_PACK.exec(name)
    if (!match) continue
    let stats
    try {
      stats = fs.statSync(path.join(UPDATE_DIR, name))
    } catch {
      continue
    }
    if (!stats.isFile()) continue
    const kind = match[1]
    found.push({
      file: name,
      kind,
      label: UPDATE_LABEL[kind],
      version: match[2],
      bytes: stats.size,
      when: stats.mtime.toISOString(),
    })
  }
  found.sort((a, b) => compareVersions(b.version, a.version) || a.kind.localeCompare(b.kind))
  return found
}

// Only a pack that is really sitting in that folder, and nothing else: the name
// arrives from a browser address bar, so a path is never joined to it unchecked.
function findUpdatePack(name) {
  const match = UPDATE_PACK.exec(String(name || ''))
  if (!match) return null
  const file = path.join(UPDATE_DIR, match[0])
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null
  return { file, name: match[0] }
}

// The watcher is generated with this computer's address and code already inside
// it, so whoever receives the file only has to double-click it. It polls the
// same /api/watch.txt the host serves and asks Windows or macOS for a real
// notification - which a browser page on an http:// address is not allowed to do.
// The name goes into the watcher file as plainly as the address does, so a
// closed browser still hears its own direct messages. Characters a batch file
// or a shell would take as commands come out.
function watcherName(name) {
  const clean = String(name || '').replace(/[^0-9A-Za-z ._-]+/g, '').slice(0, 32).trim()
  return clean && clean !== 'untitled' ? clean : 'someone'
}

function watcherCmd(address, code, name, session) {
  const day = new Date().toISOString().slice(0, 10)
  const who = watcherName(name)
  const ps = [
    "$ProgressPreference='SilentlyContinue';",
    'Add-Type -AssemblyName System.Windows.Forms;',
    'Add-Type -AssemblyName System.Drawing;',
    "$addr=$env:ADDR.TrimEnd('/');",
    '$code=$env:CODE;',
    '$who=$env:WHO;',
    '$sess=$env:SESSION;',
    "$since='';",
    '$icon=New-Object System.Windows.Forms.NotifyIcon;',
    '$icon.Icon=[System.Drawing.SystemIcons]::Information;',
    "$icon.Text='Nexus Domain message watcher';",
    '$icon.Visible=$true;',
    `$icon.ShowBalloonTip(4000,'Nexus Domain','Watching as ${who} for room messages and direct notes. Close this window to stop.','Info');`,
    'while($true){',
    'try{',
    "$url=$addr+'/api/watch.txt?since='+[uri]::EscapeDataString($since);",
    "$r=(Invoke-WebRequest -Uri $url -Headers @{'x-nexus-code'=$code;'x-nexus-session'=$sess} -TimeoutSec 25 -UseBasicParsing).Content;",
    '$lines=$r -split [char]10;',
    'if($lines.Count -gt 0){',
    "$head=$lines[0] -split ' ';",
    'if($head.Count -gt 1){ $since=$head[1].Trim() }',
    '};',
    'for($i=1;$i -lt $lines.Count;$i++){',
    '$p=$lines[$i] -split [char]9;',
    'if($p.Count -ge 3){',
    "$icon.ShowBalloonTip(9000,($p[0]+' - '+$p[1]),$p[2],'Info');",
    'Start-Sleep -Milliseconds 700',
    '}}',
    '}catch{};',
    'Start-Sleep -Seconds 6 }',
  ].join(' ')

  return [
    '@echo off',
    'rem ----------------------------------------------------------',
    'rem  Nexus Domain message watcher',
    'rem  Shows a Windows notification when someone announces to a',
    'rem  room, or sends you a direct message, even with no browser',
    'rem  open on this computer.',
    `rem  Made for ${address} on ${day}.`,
    'rem  Close this window to stop watching.',
    'rem ----------------------------------------------------------',
    'title Nexus Domain - message watcher',
    `set "ADDR=${address}"`,
    `set "CODE=${code}"`,
    `set "WHO=${who}"`,
    `set "SESSION=${session}"`,
    'echo Watching as %WHO% for messages from %ADDR%',
    'echo Leave this window open. Close it to stop.',
    `powershell -NoProfile -ExecutionPolicy Bypass -Command "${ps}"`,
    'echo The watcher has finished.',
    '',
  ].join('\r\n')
}

function watcherCommand(address, code, name, session) {
  const day = new Date().toISOString().slice(0, 10)
  const who = watcherName(name)
  return [
    '#!/bin/sh',
    '# ----------------------------------------------------------',
    '#  Nexus Domain message watcher (Mac)',
    '#  Shows a macOS notification when someone announces to a room,',
    '#  or sends you a direct message, even with no browser open.',
    `#  Made for ${address} on ${day}.`,
    '#  Press Ctrl+C in this window to stop watching.',
    '#  If Finder refuses to run it the first time: right-click it,',
    '#  choose Open, or run once in Terminal:',
    '#    chmod +x "Watch messages.command"',
    '# ----------------------------------------------------------',
    `ADDR='${address}'`,
    `CODE='${code}'`,
    `WHO='${who}'`,
    `SESSION='${session}'`,
    "SINCE=''",
    "TAB=$(printf '\\t')",
    'echo "Watching as $WHO for messages from $ADDR"',
    'echo "Press Ctrl+C to stop."',
    "osascript -e 'display notification \"Watching for room messages and direct notes.\" with title \"Nexus Domain\"'",
    'while :; do',
    '  RESP=$(curl -s -m 25 -H "x-nexus-code: $CODE" -H "x-nexus-session: $SESSION" "$ADDR"/api/watch.txt?since="$SINCE" 2>/dev/null)',
    '  if [ -n "$RESP" ]; then',
    "    NEW=$(printf '%s\\n' \"$RESP\" | head -n 1 | cut -d' ' -f2)",
    '    [ -n "$NEW" ] && SINCE="$NEW"',
    "    printf '%s\\n' \"$RESP\" | tail -n +2 | while IFS=\"$TAB\" read -r ROOM BY TEXT; do",
    '      [ -n "$ROOM" ] || continue',
    "      osascript -e 'on run argl' -e 'display notification (item 1 of argl) with title (item 2 of argl) subtitle (item 3 of argl)' -e 'end run' -- \"$TEXT\" \"$ROOM\" \"$BY\"",
    '    done',
    '  fi',
    '  sleep 6',
    'done',
    '',
  ].join('\n')
}

function openBrowser(address) {
  if (process.argv.includes('--no-open')) return
  if (!process.argv.includes('--open') && !SEA_MODE) return
  const command =
    process.platform === 'darwin' ? ['open', [address]]
    : process.platform === 'win32' ? ['cmd.exe', ['/c', 'start', '', address]]
    : ['xdg-open', [address]]
  try {
    const child = spawn(command[0], command[1], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  } catch {}
}

// Nightly backup and the two-week trash prune share one daily timer.
// settings.txt can move the hour, change how many zips stay, or switch it off.
function extractZip(zipPath, destDir) {
  for (const py of ['python3', 'python']) {
    const r = spawnSync(py, ['-c', 'import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', zipPath, destDir], { stdio: 'pipe' })
    if (r.status === 0) return true
  }
  if (process.platform === 'win32') {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -Path '${zipPath}' -DestinationPath '${destDir}' -Force`], { stdio: 'pipe' })
    if (r.status === 0) return true
  } else {
    const r = spawnSync('unzip', ['-o', '-q', zipPath, '-d', destDir], { stdio: 'pipe' })
    if (r.status === 0) return true
  }
  return false
}

function backupDirs() {
  const dirs = [{ base: path.join(DATA_ROOT, 'Domains'), prefix: 'Domains' }]
  if (fs.existsSync(path.join(DATA_ROOT, 'Retired domains'))) dirs.push({ base: path.join(DATA_ROOT, 'Retired domains'), prefix: 'Retired domains' })
  return dirs
}

// Where an off-site backup copy goes. Use the configured folder if there is
// one. Otherwise use a common cloud-synced folder. A plain folder on this
// computer is not off-site, so return null when no cloud folder is found.
function offsiteBackupFolder() {
  const configured = String(SETTINGS['backup-folder'] || process.env.NEXUS_BACKUP_FOLDER || '').trim()
  if (configured) return { folder: configured, kind: 'configured' }
  const home = os.homedir()
  const candidates = []
  if (process.env.OneDrive) candidates.push({ base: process.env.OneDrive, service: 'OneDrive' })
  for (const name of ['OneDrive', 'Dropbox', 'Google Drive', 'iCloudDrive']) candidates.push({ base: path.join(home, name), service: name })
  for (const c of candidates) {
    try {
      if (fs.statSync(c.base).isDirectory()) return { folder: path.join(c.base, 'Nexus Domain Backups'), kind: 'cloud', service: c.service }
    } catch {}
  }
  return null
}

function nextDailyRun(daily, now = new Date()) {
  const found = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(daily || '').trim())
  if (!found) return null
  const next = new Date(now)
  next.setHours(Number(found[1]), Number(found[2]), 0, 0)
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
  return next
}

function backupSettings() {
  const daily = SETTINGS['backup-daily'] === undefined ? '03:00' : SETTINGS['backup-daily']
  const keep = Math.max(1, Math.min(60, Number(SETTINGS['backup-keep']) || 7))
  return { daily: String(daily).trim(), keep }
}

async function runNightlyBackup() {
  const { keep } = backupSettings()
  const dir = path.join(DATA_ROOT, 'Backups')
  fs.mkdirSync(dir, { recursive: true })
  const now = new Date()
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`
  const dest = path.join(dir, `nexus-domain-backup-${stamp}.zip`)
  try {
    const stream = fs.createWriteStream(dest)
    await writeBackupZip(stream, backupDirs())
    try { fs.writeFileSync(path.join(DATA_ROOT, 'last-backup.txt'), new Date().toISOString()) } catch {}
    try {
      const zips = fs.readdirSync(dir)
        .filter((name) => name.endsWith('.zip'))
        .map((name) => ({ name, t: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.t - a.t)
      for (const old of zips.slice(keep)) {
        try { fs.rmSync(path.join(dir, old.name)) } catch {}
      }
    } catch {}
    console.log(`  Nightly backup written: Backups\\${path.basename(dest)}`)
  } catch (error) {
    try { fs.rmSync(dest, { force: true }) } catch {}
    console.log(`  Nightly backup could not be written: ${error.message}`)
  }
}

function scheduleDailyWork() {
  const { daily } = backupSettings()
  const when = nextDailyRun(daily)
  const delay = when ? Math.max(5000, when - Date.now()) : 6 * 3600000
  const timer = setTimeout(async () => {
    try {
      for (const hub of domains.hubs.values()) {
        for (const room of hub.rooms()) {
          try { hub.store(room).pruneDeleted(14) } catch {}
        }
      }
    } catch {}
    if (when) await runNightlyBackup()
    scheduleDailyWork()
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()
}

function started(address) {
  const all = domains.list()
  const roomLine = (entry) => {
    const hub = domains.byCode(entry.code)
    const names = hub.rooms().map((room) => (room.permanent ? room.name : `${room.name} (clears on close)`))
    const shown = names.slice(0, 4).join(', ')
    return names.length > 4 ? `${shown} +${names.length - 4} more` : shown || 'none'
  }
  const also = lanAddresses().slice(1).map((ip) => `${PROTOCOL}://${ip}:${PORT}`)
  const shown = also.slice(0, 2)
  const rest = also.length - shown.length
  const lines = [
    '',
    '  Nexus Domain - shared files over your own network',
    '  ------------------------------------------------------------',
    `  This computer (the host)  :  ${address}`,
    `  Or by its name            :  ${nameAddress()}`,
    '                             (the name does not change when the number does;',
    '                              use it if your Wi-Fi can find computer names)',
    '  Other computers           :  type either address in their browser',
    ...(shown.length
      ? [
        `  If that address refuses   :  try ${shown.join('  or  ')}${rest ? '  ...' : ''}`,
        ...(rest ? [`                             (${rest} more on the Help page inside the app)`] : []),
        '                             (one machine can answer on several numbers;',
        '                              the right one depends on how it is connected)',
      ]
      : []),
    '',
    `  Domains on this address   :  ${all.length}  (the code decides which one you enter)`,
    ...all.map((entry) => `      ${entry.name.padEnd(16, ' ')}  code ${entry.code}   rooms: ${roomLine(entry)}`),
    '',
    '  Files live in             :  ' + path.join(DATA_ROOT, 'Domains'),
    '  Connection log            :  ' + LOG_FILE,
  ]
  if (isTransferCopy(ROOT)) {
    const leftovers = transferLeftovers(ROOT)
    if (leftovers.length) {
      lines.push(
        '',
        '  WARNING: this folder is a transfer copy, but it also holds private files:',
        `  ${leftovers.join(', ')}`,
        '  Move those out before handing this folder to someone else.',
      )
    }
  }
  if (PREFERRED_PORT !== 0 && PORT !== PREFERRED_PORT) {
    lines.push(
      '',
      `  NOTE: port ${PREFERRED_PORT} was already busy on this computer, so this`,
      `  it is using ${PORT} instead. Everyone must type the address above.`,
      `  Next start-up it will try ${PREFERRED_PORT} again, so always read the number here.`,
    )
  }
  lines.push(
    '  ------------------------------------------------------------',
    '  Windows may ask once whether to allow this: press Allow. On shared',
    '  school Wi-Fi keep the network Public - other computers only need a',
    '  browser. Nothing leaves your local network and this needs no',
    '  internet. Keep this window open while you share.',
    '  Close this window (or press Ctrl+C) to stop sharing.',
    '',
  )
  console.log(lines.join('\n'))
  openBrowser(address)
}

function startFrom(portIndex) {
  PORT = PREFERRED_PORT + portIndex
  server.removeAllListeners('error')
  server.removeAllListeners('listening')
  server.once('error', (error) => {
    connectionLog('server-error', { port: PORT, error: networkErrorCode(error) })
    if (error.code === 'EADDRINUSE') {
      if (portIndex < PORT_SPARE_TRIES) {
        console.log(`  Port ${PORT} is in use on this computer - trying ${PORT + 1}...`)
        startFrom(portIndex + 1)
        return
      }
      console.error(`\n  Nexus Domain could not start: ports ${PREFERRED_PORT}-${PREFERRED_PORT + PORT_SPARE_TRIES} are all busy.`)
      console.error('  Close whatever is using them, or set a different port in the launcher.\n')
      process.exit(1)
    }
    if (error.code === 'EACCES') {
      console.error(`\n  Nexus Domain was not allowed to use port ${PORT}. Try a number above 1024,`)
      console.error('  for example set NEXUS_DOMAIN_PORT=8642 in the launcher.\n')
      process.exit(1)
    }
    console.error('\n  Nexus Domain could not start: ' + (error.message || error.code || 'unknown problem'))
    process.exit(1)
  })
  server.once('listening', () => {
    PORT = server.address().port
    connectionLog('server-start', { port: PORT, addresses: lanAddresses() })
    started(`${PROTOCOL}://${lanAddress()}:${PORT}`)
    checkForUpdate().catch(() => {})
  })
  server.listen(PORT, '0.0.0.0')
  scheduleDailyWork()
}

startFrom(0)

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    connectionLog('server-stopping', { port: PORT, signal })
    console.log('\nNexus Domain stopped. Everything stays in the Domains folder.')
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 800)
  })
}

export { server, domains, lanAddress }
