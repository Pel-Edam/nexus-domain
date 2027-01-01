import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isHostAddress, plainIp, readConnectionLogs } from './connection-info.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-domain-conn-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

const OWN = new Set(['127.0.0.1', '::1', '192.168.6.51', 'fe80::1'])

test('only this computer counts as the host, however the address is written', () => {
  for (const ip of ['127.0.0.1', '127.5.5.5', '::1', '::ffff:127.0.0.1', '192.168.6.51', '::ffff:192.168.6.51', 'fe80::1']) {
    assert.equal(isHostAddress(ip, OWN), true, ip)
  }
  for (const ip of ['192.168.6.52', '10.0.0.3', '::ffff:192.168.6.52', '203.0.113.7', '', null, undefined]) {
    assert.equal(isHostAddress(ip, OWN), false, String(ip))
  }
  assert.equal(plainIp('::ffff:10.0.0.3'), '10.0.0.3')
})

function line(event, extra = {}) {
  return JSON.stringify({ at: '2026-11-07T10:00:00.000Z', pid: 1, event, ...extra })
}

test('the log reader counts other computers, hides this one and picks the newest rows', () => {
  const older = path.join(dir, 'previous.txt')
  const current = path.join(dir, 'current.txt')
  fs.writeFileSync(older, [
    line('request', { ip: '192.168.6.52', route: '/', method: 'GET', request: 1 }),
    line('response', { ip: '192.168.6.52', route: '/', method: 'GET', request: 1, status: 200, ms: 3 }),
    'not json',
  ].join('\n') + '\n')
  fs.writeFileSync(current, [
    line('response', { ip: '::ffff:192.168.6.52', route: '/api/join', method: 'POST', request: 2, status: 401, ms: 1 }),
    line('tcp-open', { ip: '127.0.0.1' }),
    line('request-aborted', { ip: '127.0.0.1', route: '/api/events', method: 'GET', request: 3, status: null, ms: 9 }),
    ...Array.from({ length: 450 }, (_, index) => line('tcp-open', { ip: '127.0.0.1', remotePort: index + 1 })),
  ].join('\n') + '\n')

  const all = readConnectionLogs([older, current, path.join(dir, 'missing.txt')], 'all')
  assert.equal(all.total, 455)
  assert.equal(all.matching, 455)
  assert.equal(all.entries.length, 400)
  assert.equal(all.entries[0].remotePort, 450)
  assert.deepEqual(all.peers.map((peer) => peer.ip), ['192.168.6.52'])
  assert.deepEqual(all.peers[0], { ip: '192.168.6.52', first: '2026-11-07T10:00:00.000Z', last: '2026-11-07T10:00:00.000Z', requests: 1, problems: 1 })

  const others = readConnectionLogs([older, current], 'others')
  assert.equal(others.matching, 3)
  assert.ok(others.entries.every((entry) => plainIp(entry.ip) === '192.168.6.52'))

  const problems = readConnectionLogs([older, current], 'problems')
  assert.equal(problems.matching, 2)
  assert.deepEqual(problems.entries.map((entry) => entry.event), ['request-aborted', 'response'])

  assert.equal(readConnectionLogs([older, current], 'nonsense').view, 'all')
  assert.equal(readConnectionLogs([path.join(dir, 'missing.txt')]).total, 0)
})