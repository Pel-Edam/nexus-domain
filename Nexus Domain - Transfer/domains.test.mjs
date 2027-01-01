import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Domains, MAX_DOMAINS } from './domains.mjs'

const cleanup = []

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-domain-domains-'))
  cleanup.push(dir)
  return { dir, domains: new Domains(dir) }
}

// A folder as it was before domains existed: three loose directories beside the
// program, one domain's worth of everything.
function legacy(dir) {
  fs.mkdirSync(path.join(dir, 'Rooms', 'Shared', 'Library', 'Documents'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'Rooms', 'Shared', 'Library', 'Documents', 'brief.docx'), 'the old brief')
  fs.mkdirSync(path.join(dir, 'Hub'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'Hub', 'config.json'), JSON.stringify({ hubCode: '4321' }))
  fs.mkdirSync(path.join(dir, 'Retired rooms'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'Retired rooms', 'old job.txt'), 'kept')
  return dir
}

after(() => {
  for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true })
})

test('the folders that were loose become the first domain', () => {
  const dir = legacy(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-domain-domains-')))
  cleanup.push(dir)
  const domains = new Domains(dir)

  assert.deepEqual(domains.list().map((entry) => entry.name), ['Main'])
  assert.equal(domains.list()[0].code, '4321', 'the code people already know keeps working')
  assert.equal(fs.existsSync(path.join(dir, 'Rooms')), false, 'nothing loose is left behind')
  assert.equal(fs.existsSync(path.join(dir, 'Hub')), false)
  assert.equal(fs.readFileSync(path.join(dir, 'Domains', 'Main', 'Rooms', 'Shared', 'Library', 'Documents', 'brief.docx'), 'utf8'), 'the old brief')
  assert.equal(fs.readFileSync(path.join(dir, 'Domains', 'Main', 'Retired rooms', 'old job.txt'), 'utf8'), 'kept')
  assert.equal(domains.get('Main').rooms().length, 1)
})

test('a second start moves nothing and changes no code', () => {
  const dir = legacy(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-domain-domains-')))
  cleanup.push(dir)
  const first = new Domains(dir).list()
  const again = new Domains(dir).list()
  assert.deepEqual(again, first)
  assert.equal(fs.existsSync(path.join(dir, 'Domains', 'Main', 'Domains')), false, 'it does not fold into itself')
})

test('no two domains on one computer answer to the same code', () => {
  const { domains } = fresh()
  const made = [domains.get('Main')]
  for (const name of ['Studio', 'Family', 'Client work', 'Shop']) made.push(domains.create({ name, by: 'Pel' }))
  const codes = made.map((hub) => hub.roomCode)
  assert.equal(new Set(codes).size, codes.length, 'the code is the only thing that picks a domain')
  for (const hub of made) {
    assert.equal(domains.byCode(hub.roomCode).slug, hub.slug)
    assert.equal(domains.byName(hub.name).slug, hub.slug)
  }
})

test('whoever made a domain runs it, and a name already taken is refused', () => {
  const { domains } = fresh()
  const made = domains.create({ name: 'Client work', by: 'Ana' })
  assert.equal(made.runner, 'Ana')
  assert.equal(domains.list().find((entry) => entry.name === 'Client work').runner, 'Ana')
  assert.throws(() => domains.create({ name: 'client work', by: 'Pel' }), /already one of your domains/)
  assert.throws(() => domains.create({ name: '   ', by: 'Pel' }), /Give the domain a name/)
})

test('renaming a domain leaves its folder where it is', () => {
  const { dir, domains } = fresh()
  const made = domains.create({ name: 'Client work', by: 'Pel' })
  domains.rename({ slug: made.slug, name: 'Studio family' })
  assert.equal(domains.get(made.slug).name, 'Studio family')
  assert.ok(fs.existsSync(path.join(dir, 'Domains', 'Client work')), 'the files never moved')
})

test('closing a domain files the whole thing away, nothing is deleted', async () => {
  const { dir, domains } = fresh()
  const made = domains.create({ name: 'Finished job', by: 'Pel' })
  const store = made.store('Shared')
  const tmp = path.join(dir, 'deliver.txt')
  fs.writeFileSync(tmp, 'the deliverable')
  await store.saveUpload({ key: 'Documents/deliver.txt', tmpPath: tmp, by: 'Pel' })

  const result = domains.retire({ slug: 'Finished job' })
  assert.equal(domains.list().map((entry) => entry.name).includes('Finished job'), false)
  assert.equal(fs.existsSync(path.join(dir, 'Domains', 'Finished job')), false)
  assert.equal(fs.readFileSync(path.join(result.retiredTo, 'Rooms', 'Shared', 'Library', 'Documents', 'deliver.txt'), 'utf8'), 'the deliverable')
  assert.ok(result.retiredTo.includes('Retired domains'))
})

test('the last domain standing cannot be closed', () => {
  const { domains } = fresh()
  assert.throws(() => domains.retire({ slug: 'Main' }), /at least one domain/)
  domains.create({ name: 'Spare', by: 'Pel' })
  assert.doesNotThrow(() => domains.retire({ slug: 'Spare' }))
})

test('this computer stops making domains at the limit', () => {
  const { domains } = fresh()
  for (let index = 0; index < MAX_DOMAINS - 1; index += 1) domains.create({ name: `Room ${index}`, by: 'Pel' })
  assert.equal(domains.list().length, MAX_DOMAINS)
  assert.throws(() => domains.create({ name: 'One too many', by: 'Pel' }), /most it will make/)
})

test('an unknown domain is refused instead of making a path', () => {
  const { dir, domains } = fresh()
  assert.throws(() => domains.get('../../Windows'), /not here|not made/)
  assert.equal(fs.existsSync(path.join(dir, 'Domains', 'Windows')), false)
  assert.equal(domains.byCode(''), null, 'no code lands you nowhere, rather than in somebody else\'s domain')
})
