import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Hub } from './hub.mjs'

const cleanup = []

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-domain-hub-'))
  cleanup.push(dir)
  return { dir, hub: new Hub(dir) }
}

function tmpFile(dir, name, contents) {
  const file = path.join(dir, name)
  fs.writeFileSync(file, contents)
  return file
}

after(() => {
  for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true })
})

test('the domain opens with one permanent room', () => {
  const { dir, hub } = fresh()
  const rooms = hub.rooms()
  assert.equal(rooms.length, 1)
  assert.equal(rooms[0].name, 'Shared')
  assert.equal(rooms[0].permanent, true)
  assert.ok(fs.existsSync(path.join(dir, 'Rooms', 'Shared', 'Library', 'Documents')))
})

test('rooms keep their files apart', async () => {
  const { dir, hub } = fresh()
  const project = hub.createRoom({ name: 'Album Launch', permanent: true })
  const scratch = hub.createRoom({ name: 'Quick handoff', permanent: false })

  await hub.store(project.slug).saveUpload({ key: 'Documents/plan.docx', tmpPath: tmpFile(dir, 'p1', 'project file'), by: 'Pel' })
  await hub.store(scratch.slug).saveUpload({ key: 'Documents/plan.docx', tmpPath: tmpFile(dir, 'p2', 'scratch file'), by: 'Ana' })

  assert.equal(fs.readFileSync(path.join(dir, 'Rooms', 'Album Launch', 'Library', 'Documents', 'plan.docx'), 'utf8'), 'project file')
  assert.equal(hub.store(project.slug).entries()[0].updatedBy, 'Pel')
  assert.equal(hub.store(scratch.slug).entries()[0].updatedBy, 'Ana')
  assert.deepEqual(hub.rooms().map((room) => room.name).sort(), ['Album Launch', 'Quick handoff', 'Shared'])
})

test('permanent and scratch rooms are told apart, permanent first', () => {
  const { hub } = fresh()
  hub.createRoom({ name: 'Zebra project', permanent: true })
  hub.createRoom({ name: 'Auction scratch', permanent: false })
  const list = hub.rooms()
  assert.ok(list.findIndex((room) => room.permanent) < list.findIndex((room) => !room.permanent), 'permanent rooms sort ahead of scratch rooms')
})

test('a same-named room gets a number instead of overwriting', () => {
  const { hub } = fresh()
  const one = hub.createRoom({ name: 'Client work' })
  const two = hub.createRoom({ name: 'client work' })
  assert.notEqual(one.slug, two.slug)
  assert.equal(two.slug, 'client work 2')
})

test('scratch rooms are emptied when the domain starts again', async () => {
  const { dir, hub } = fresh()
  const scratch = hub.createRoom({ name: 'Scratch', permanent: false })
  await hub.store(scratch.slug).saveUpload({ key: 'Other/drop.txt', tmpPath: tmpFile(dir, 'x', 'data'), by: 'Pel' })
  assert.equal(hub.store(scratch.slug).entries().length, 1)

  const reopened = new Hub(dir)
  assert.equal(reopened.store('Scratch').entries().length, 0)
  assert.ok(fs.existsSync(path.join(dir, 'Rooms', 'Scratch', 'Library', 'Other')), 'the shelf is recreated empty')
})

test('a restart keeps what a scratch room held and can bring it back', async () => {
  const { dir, hub } = fresh()
  const scratch = hub.createRoom({ name: 'Scratch', permanent: false })
  await hub.store(scratch.slug).saveUpload({ key: 'Documents/draft.docx', tmpPath: tmpFile(dir, 'd', 'first draft'), by: 'Ana' })
  hub.store(scratch.slug).postMessage({ by: 'Ana', text: 'here it is' })

  const reopened = new Hub(dir)
  const room = reopened.rooms().find((entry) => entry.slug === 'Scratch')
  assert.equal(room.files, 0)
  assert.equal(room.lastCleared.files, 1)
  assert.equal(room.lastCleared.messages, 1)
  const saved = path.join(dir, 'Cleared scratch', room.lastCleared.folder)
  assert.equal(fs.readFileSync(path.join(saved, 'Library', 'Documents', 'draft.docx'), 'utf8'), 'first draft')
  assert.ok(fs.existsSync(path.join(saved, 'state', 'messages.json')), 'the conversation is kept with the files')

  await reopened.store('Scratch').saveUpload({ key: 'Documents/draft.docx', tmpPath: tmpFile(dir, 'd2', 'newer draft'), by: 'Pel' })
  const back = await reopened.bringBack({ slug: 'Scratch', by: 'Pel' })
  assert.equal(back.files, 1)
  const store = reopened.store('Scratch')
  assert.equal(fs.readFileSync(store.resolve('Documents/draft.docx').file, 'utf8'), 'first draft')
  assert.equal(store.versionList('Documents/draft.docx').versions.length, 1, 'the newer copy stays in History')
  assert.ok(reopened.rooms().find((entry) => entry.slug === 'Scratch').lastCleared.broughtBackAt)
})

test('an empty scratch room leaves nothing behind, and only three saved copies are kept', async () => {
  const { dir, hub } = fresh()
  hub.createRoom({ name: 'Scratch', permanent: false })
  hub.createRoom({ name: 'Scratch 2', permanent: false })
  new Hub(dir)
  assert.equal(fs.existsSync(path.join(dir, 'Cleared scratch')), false)

  for (let round = 0; round < 5; round += 1) {
    const opened = new Hub(dir)
    await opened.store('Scratch').saveUpload({ key: 'Other/n.txt', tmpPath: tmpFile(dir, `r${round}`, `round ${round}`), by: 'Pel' })
    await opened.store('Scratch 2').saveUpload({ key: 'Other/n.txt', tmpPath: tmpFile(dir, `s${round}`, `other ${round}`), by: 'Pel' })
  }
  const last = new Hub(dir)
  const kept = fs.readdirSync(path.join(dir, 'Cleared scratch'))
  assert.equal(kept.filter((name) => /^Scratch \d{4}/.test(name)).length, 3)
  assert.equal(kept.filter((name) => name.startsWith('Scratch 2 ')).length, 3, 'a similarly named room keeps its own copies')
  const newest = last.rooms().find((entry) => entry.slug === 'Scratch').lastCleared.folder
  assert.equal(fs.readFileSync(path.join(dir, 'Cleared scratch', newest, 'Library', 'Other', 'n.txt'), 'utf8'), 'round 4')
})

test('bringing back with nothing saved says so', async () => {
  const { hub } = fresh()
  hub.createRoom({ name: 'Scratch', permanent: false })
  await assert.rejects(hub.bringBack({ slug: 'Scratch', by: 'Pel' }), /Nothing was saved/)
})

test('permanent rooms survive restarts with their history', async () => {
  const { dir, hub } = fresh()
  const room = hub.createRoom({ name: 'Long project', permanent: true })
  await hub.store(room.slug).saveUpload({ key: 'Documents/spec.docx', tmpPath: tmpFile(dir, 'a', 'one'), by: 'Pel' })
  await hub.store(room.slug).saveUpload({ key: 'Documents/spec.docx', tmpPath: tmpFile(dir, 'b', 'two'), by: 'Ana' })

  const reopened = new Hub(dir)
  const stored = reopened.store('Long project')
  assert.equal(stored.entries()[0].updatedBy, 'Ana')
  assert.equal(stored.versionList('Documents/spec.docx').versions.length, 1)
})

test('retiring a room moves it aside, never deletes it', async () => {
  const { dir, hub } = fresh()
  const room = hub.createRoom({ name: 'Finished job' })
  await hub.store(room.slug).saveUpload({ key: 'Documents/final.docx', tmpPath: tmpFile(dir, 'f', 'deliverable'), by: 'Pel' })

  const result = hub.removeRoom('Finished job')
  assert.equal(fs.existsSync(path.join(dir, 'Rooms', 'Finished job')), false)
  assert.ok(result.retiredTo.includes('Retired rooms'))
  assert.equal(fs.readFileSync(path.join(result.retiredTo, 'Library', 'Documents', 'final.docx'), 'utf8'), 'deliverable')
  assert.deepEqual(hub.rooms().map((r) => r.name), ['Shared'])
})

test('the last room cannot be retired', () => {
  const { hub } = fresh()
  assert.throws(() => hub.removeRoom('Shared'), /at least one room/)
})

test('an unknown room falls back to a real one instead of making paths', () => {
  const { dir, hub } = fresh()
  assert.equal(hub.resolveSlug('../../Windows'), 'Shared')
  assert.equal(hub.resolveSlug('Never created'), 'Shared')
  assert.equal(hub.resolveSlug('Shared'), 'Shared')
  assert.throws(() => hub.removeRoom('../../etc'), /not here|not here/i)
  assert.equal(fs.existsSync(path.join(dir, 'Rooms', 'Windows')), false)
})

test('people get stable initials, colours and remembered computers', () => {
  const { dir, hub } = fresh()
  const pel = hub.touchUser('Pel', 'Studio tower')
  assert.equal(pel.initials, 'PE')
  assert.match(pel.color, /^#[0-9a-f]{6}$/)

  const again = hub.touchUser('Pel', 'Travel laptop')
  assert.equal(again.color, pel.color, 'the same person keeps the same colour')
  assert.deepEqual(again.computers.sort(), ['Studio tower', 'Travel laptop'])

  hub.touchUser('Ana', 'Sketch PC')
  assert.equal(hub.users().length, 2)
  assert.equal(hub.users()[0].here, true)
  assert.deepEqual(hub.users().map((user) => user.name).sort(), ['Ana', 'Pel'])

  const reopened = new Hub(dir)
  assert.equal(reopened.users().length, 2)
  assert.equal(reopened.users().find((user) => user.name === 'Pel').color, pel.color)
})

test('computers are tracked separately from people', () => {
  const { hub } = fresh()
  hub.touchPeer('Studio tower', '192.168.1.20')
  hub.touchPeer('Travel laptop', '192.168.1.31')
  const peers = hub.peers()
  assert.equal(peers.length, 2)
  assert.ok(peers.every((peer) => peer.online))
})

test('the access code is four digits and does not change on restart', () => {
  const { dir, hub } = fresh()
  assert.match(hub.roomCode, /^\d{4}$/)
  assert.equal(new Hub(dir).roomCode, hub.roomCode)
})

test('the person who makes a room runs it, and only they can announce', () => {
  const { hub } = fresh()
  const room = hub.createRoom({ name: 'Album Launch', by: 'Pel' })
  assert.equal(room.owner, 'Pel')
  assert.equal(hub.owner('Album Launch'), 'Pel')

  const attempt = (() => { try { hub.claimRoom({ slug: 'Album Launch', by: 'Ana' }) } catch (error) { return error } })()
  assert.equal(attempt.statusCode, 409)
  assert.equal(attempt.owner, 'Pel', 'Ana is told who actually runs it')
  assert.equal(hub.owner('Album Launch'), 'Pel')
})

test('an old room with nobody in charge can be claimed once', () => {
  const { hub } = fresh()
  assert.equal(hub.owner('Shared'), '', 'Shared was made before rooms had anyone in charge')
  assert.equal(hub.claimRoom({ slug: 'Shared', by: 'Pel' }).owner, 'Pel')
  assert.throws(() => hub.claimRoom({ slug: 'Shared', by: 'Ana' }), /Pel runs this room/)
})

test('a room can be handed to somebody else, but only by the person in charge', () => {
  const { hub } = fresh()
  hub.createRoom({ name: 'Album Launch', by: 'Pel' })
  assert.throws(() => hub.handoverRoom({ slug: 'Album Launch', by: 'Ana', to: 'Zed' }), /Only the person who runs/)
  assert.throws(() => hub.handoverRoom({ slug: 'Album Launch', by: 'Pel', to: '   ' }), /Who should run it/)

  assert.equal(hub.handoverRoom({ slug: 'Album Launch', by: 'Pel', to: 'Ana' }).owner, 'Ana')
  assert.equal(new Hub(hub.root).owner('Album Launch'), 'Ana', 'the change is on disk, not just in memory')
})

test('a direct message is only ever between the two of them', () => {
  const { dir, hub } = fresh()
  const note = hub.postDm({ from: 'Pel', to: 'Ana', pc: 'Studio tower', text: 'is the cover ready?' })
  assert.equal(note.id, 1)
  assert.equal(note.to, 'Ana')
  hub.postDm({ from: 'Ana', to: 'Pel', text: 'almost' })

  assert.deepEqual(hub.dmThread('Pel', 'Ana').map((message) => message.text), ['is the cover ready?', 'almost'])
  assert.deepEqual(hub.dmThread('ana', 'PEL').map((message) => message.id), [1, 2], 'names are not case sensitive')
  assert.equal(hub.dmThreadsFor('Zed').length, 0, 'a third person sees none of it')

  const forAna = hub.dmThreadsFor('Ana')
  assert.equal(forAna.length, 1)
  assert.equal(forAna[0].with, 'pel')
  assert.equal(forAna[0].lastFrom, 'Ana')
  assert.equal(forAna[0].total, 2)

  const reopened = new Hub(dir)
  assert.equal(reopened.dmThread('Ana', 'Pel').length, 2, 'private notes are on disk, not in memory')
  assert.throws(() => hub.postDm({ from: 'Pel', to: 'pel', text: 'to myself' }), /yourself/)
})

test('a deleted direct message leaves no words for anybody', () => {
  const { dir, hub } = fresh()
  hub.postDm({ from: 'Ana', to: 'Pel', text: 'hers stays' })
  const second = hub.postDm({ from: 'Pel', to: 'Ana', text: 'the numbers' })

  assert.throws(() => hub.removeDm({ name: 'Pel', with: 'Ana', id: 1 }), /Only the person who sent it/)
  const { gone } = hub.removeDm({ name: 'Pel', with: 'Ana', id: second.id })
  assert.equal(gone.text, 'the numbers')
  assert.deepEqual(hub.dmThread('Pel', 'Ana').map((message) => message.id), [1], 'yours goes, hers stays')
  assert.throws(() => hub.removeDm({ name: 'Pel', with: 'Ana', id: 99 }), /not here/)
  assert.ok(!JSON.stringify(new Hub(dir).dmLog).includes('the numbers'), 'not even a trace left in the file')
})

test('a domain keeps a name, a runner and a code that can be changed', () => {
  const { dir, hub } = fresh()
  assert.equal(hub.name, path.basename(dir))
  assert.equal(hub.runner, '')

  hub.setRunner('Pel')
  hub.setName('Studio')
  hub.setCode('4021')

  const reopened = new Hub(dir)
  assert.equal(reopened.slug, path.basename(dir))
  assert.equal(reopened.name, 'Studio')
  assert.equal(reopened.runner, 'Pel')
  assert.equal(reopened.roomCode, '4021')
  assert.throws(() => reopened.setCode('12'), /four digits/)
  assert.throws(() => reopened.setName('   '), /name/)
})

test('direct message threads are capped like everything else', () => {
  const { hub } = fresh()
  for (let index = 0; index < 305; index += 1) hub.postDm({ from: 'Pel', to: 'Ana', text: `line ${index}` })
  const thread = hub.dmThread('Ana', 'Pel')
  assert.equal(thread.length, 300, 'the file cannot grow forever')
  assert.equal(thread[0].text, 'line 5')
  assert.equal(thread[299].id, 305, 'numbers never start again')
})

async function sendPrivateFile(hub, from, to, name, contents) {
  const bytes = Buffer.from(contents)
  const store = hub.dmStore(from, to)
  const started = store.startPart({ key: `Other/${name}`, size: bytes.length })
  store.appendPart(started.id, 0, bytes)
  const file = await store.finishPartBlob(started.id)
  return hub.postDmFile({ from, to, file })
}

test('a private file is its own attachment, only between the two of them', async () => {
  const { hub } = fresh()
  const message = await sendPrivateFile(hub, 'Pel', 'Ana', 'cover.png', 'fake-image-bytes')
  assert.equal(message.file.name, 'cover.png')
  assert.equal(message.text, '')
  assert.match(message.file.id, /^[a-f0-9]{32}$/)
  const store = hub.dmStore('Pel', 'Ana')
  assert.ok(fs.existsSync(store.blobFile(message.file.id)), 'the blob is on disk')
  assert.deepEqual(hub.dmThread('ana', 'PEL').map((entry) => entry.id), [message.id])
  assert.equal(hub.dmThreadsFor('Zed').length, 0, 'a third person sees none of it')
  assert.equal(hub.dmThreadsFor('Ana')[0].lastText, 'File: cover.png')

  const second = await sendPrivateFile(hub, 'Pel', 'Ana', 'cover.png', 'a different copy')
  assert.notEqual(second.file.id, message.file.id, 'the same name sent again is a separate attachment')
  hub.removeDm({ name: 'Pel', with: 'Ana', id: message.id })
  assert.ok(!fs.existsSync(store.blobFile(message.file.id)), 'taking one back never touches the other')
  assert.ok(fs.existsSync(store.blobFile(second.file.id)))
})

test('taking a private file back removes it completely from disk', async () => {
  const { hub } = fresh()
  const message = await sendPrivateFile(hub, 'Pel', 'Ana', 'secret.pdf', 'top secret')
  const store = hub.dmStore('Pel', 'Ana')
  const blob = store.blobFile(message.file.id)
  assert.ok(fs.existsSync(blob))
  assert.throws(() => hub.removeDm({ name: 'Ana', with: 'Pel', id: message.id }), /Only the person who sent it/)
  assert.ok(fs.existsSync(blob), 'a refused delete leaves the file alone')
  hub.removeDm({ name: 'Pel', with: 'Ana', id: message.id })
  assert.ok(!fs.existsSync(blob), 'nothing is left behind')
  assert.deepEqual(hub.dmThread('Pel', 'Ana'), [])
})

test('a file dropped by the thread cap is purged too', async () => {
  const { hub } = fresh()
  const first = await sendPrivateFile(hub, 'Pel', 'Ana', 'old.png', 'old bytes')
  const store = hub.dmStore('Pel', 'Ana')
  const blob = store.blobFile(first.file.id)
  assert.ok(fs.existsSync(blob))
  for (let index = 0; index < 300; index += 1) hub.postDm({ from: 'Pel', to: 'Ana', text: `line ${index}` })
  assert.ok(!fs.existsSync(blob), 'the capped-off file does not linger on disk')
  assert.equal(hub.dmThread('Pel', 'Ana').length, 300)
})

test('a private file message refuses a blob that never arrived', () => {
  const { hub } = fresh()
  const fake = { id: 'a'.repeat(32), name: 'x.png', size: 5 }
  assert.throws(() => hub.postDmFile({ from: 'Pel', to: 'Ana', file: fake }), /did not arrive/)
  assert.throws(() => hub.postDmFile({ from: 'Pel', to: 'Ana', file: { ...fake, id: 'nope' } }), /did not arrive/)
  assert.throws(() => hub.postDmFile({ from: 'Pel', to: 'pel', file: fake }), /yourself/)
})

test('private file shelves never collide between pairs', () => {
  const { hub } = fresh()
  assert.equal(hub.dmDir('Ana', 'Pel'), hub.dmDir('Pel', 'Ana'), 'a pair is a pair whichever order')
  assert.notEqual(hub.dmDir('Ana', 'Pel'), hub.dmDir('Ana', 'Zed'))
  assert.notEqual(hub.dmDir('a&b', 'c'), hub.dmDir('a', 'b&c'), 'names that would fold together stay apart')
})
