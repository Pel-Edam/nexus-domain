import fs from 'node:fs'
import os from 'node:os'

const VIEWS = new Set(['all', 'others', 'problems'])
const MAX_ROWS = 400

export function plainIp(ip) {
  return String(ip || '').replace(/^::ffff:/, '')
}

export function ownAddresses() {
  const found = new Set(['127.0.0.1', '::1'])
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list || []) found.add(plainIp(entry.address))
  }
  return found
}

// Loopback and every address this machine answers on count as "here"; a request
// from another device never has one of them as its real source address.
export function isHostAddress(ip, own = ownAddresses()) {
  const clean = plainIp(ip)
  return clean.startsWith('127.') || clean === '::1' || own.has(clean)
}

export function isProblem(entry) {
  return ['tcp-error', 'client-error', 'request-aborted', 'server-error'].includes(entry.event)
    || (entry.event === 'tcp-close' && entry.hadError)
    || (entry.event === 'response' && entry.status >= 400)
}

export function readConnectionLogs(files, view = 'all') {
  const own = ownAddresses()
  const rows = []
  for (const file of files) {
    let text = ''
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (!line) continue
      try {
        rows.push(JSON.parse(line))
      } catch {}
    }
  }
  const peers = new Map()
  for (const entry of rows) {
    const ip = plainIp(entry.ip)
    if (!ip || isHostAddress(ip, own)) continue
    const peer = peers.get(ip) || { ip, first: entry.at, last: entry.at, requests: 0, problems: 0 }
    peer.last = entry.at
    if (entry.event === 'request') peer.requests += 1
    if (isProblem(entry)) peer.problems += 1
    peers.set(ip, peer)
  }
  const chosen = VIEWS.has(view) ? view : 'all'
  const wanted = chosen === 'others' ? (entry) => entry.ip && !isHostAddress(entry.ip, own)
    : chosen === 'problems' ? isProblem
    : () => true
  const picked = rows.filter(wanted)
  return {
    view: chosen,
    total: rows.length,
    matching: picked.length,
    entries: picked.slice(-MAX_ROWS).reverse(),
    peers: [...peers.values()].sort((a, b) => b.last.localeCompare(a.last)),
    self: [...own],
  }
}