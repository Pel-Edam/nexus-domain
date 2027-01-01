import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Store, categoryFor, normalizeKey, sanitizeName } from './store.mjs'

const cleanup = []

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-domain-test-'))
  cleanup.push(dir)
  return { dir, store: new Store(dir) }
}

function tmpFile(dir, name, contents) {
  const file = path.join(dir, name)
  fs.writeFileSync(file, contents)
  return file
}

after(() => {
  for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true })
})

test('files are filed by type', () => {
  assert.equal(categoryFor('Deck.pptx'), 'Presentations')
  assert.equal(categoryFor('Budget.xlsx'), 'Spreadsheets')
  assert.equal(categoryFor('Brief.docx'), 'Documents')
  assert.equal(categoryFor('lore.md'), 'Notes')
  assert.equal(categoryFor('scene.PNG'), 'Other')
})

test('names cannot escape the room folder', () => {
  assert.equal(normalizeKey('Documents/../../Windows/system32/sam'), 'Documents/sam')
  assert.equal(normalizeKey('../evil.txt'), 'Documents/evil.txt')
  assert.equal(sanitizeName('bad?name<>.docx').includes('?'), false)
  const { store } = fresh()
  const resolved = store.resolve('../../../Windows/win.ini')
  assert.ok(path.resolve(resolved.file).startsWith(path.resolve(store.libraryDir)))
  assert.equal(resolved.category, 'Other', 'unknown types go to the Other shelf')
  assert.equal(resolved.name, 'win.ini')
})

test('a very long name is shortened but keeps its type', () => {
  const key = normalizeKey(`Documents/${'x'.repeat(200)}.docx`)
  assert.ok(key.length < 140)
  assert.ok(key.endsWith('.docx'))
})

test('the person and computer behind a change are recorded', async () => {
  const { dir, store } = fresh()
  await store.saveUpload({ key: 'Documents/brief.docx', tmpPath: tmpFile(dir, 'u1', 'one'), by: 'Pel', pc: 'Studio tower' })
  const [file] = store.entries()
  assert.equal(file.updatedBy, 'Pel')
  assert.equal(file.updatedPc, 'Studio tower')

  const history = await store.versionList('Documents/brief.docx')
  assert.equal(history.current.by, 'Pel')
})

test('sending a newer copy keeps the older one and restore brings it back', async () => {
  const { dir, store } = fresh()
  const key = 'Documents/brief.docx'

  const first = await store.saveUpload({ key, tmpPath: tmpFile(dir, 'u1', 'version one'), by: 'Pel', pc: 'Studio tower' })
  assert.equal(first.rev, 1)
  assert.equal(first.conflict, null)

  const second = await store.saveUpload({ key, tmpPath: tmpFile(dir, 'u2', 'version two'), by: 'Ana', pc: 'Laptop', baseRev: 1 })
  assert.equal(second.rev, 2)

  const libraryFile = path.join(dir, 'Library', 'Documents', 'brief.docx')
  assert.equal(fs.readFileSync(libraryFile, 'utf8'), 'version two')

  const history = store.versionList(key)
  assert.equal(history.versions.length, 1)
  assert.equal(history.versions[0].by, 'Pel')

  const sameAgain = await store.saveUpload({ key, tmpPath: tmpFile(dir, 'u3', 'version two'), by: 'Ana', pc: 'Laptop' })
  assert.equal(sameAgain.unchanged, true)
  assert.equal(store.versionList(key).versions.length, 1, 'identical resends must not pile up copies')

  await store.restore({ key, versionId: history.versions[0].id, by: 'Pel', pc: 'Studio tower' })
  assert.equal(fs.readFileSync(libraryFile, 'utf8'), 'version one')
  assert.equal(store.versionList(key).versions.length, 2, 'the copy that was replaced is itself archived')
  assert.equal(store.entries()[0].updatedBy, 'Pel')
})

test('an outdated base copy is flagged but nothing is destroyed', async () => {
  const { dir, store } = fresh()
  const key = 'Spreadsheets/quotes.xlsx'
  await store.saveUpload({ key, tmpPath: tmpFile(dir, 'a', 'one'), by: 'Pel', pc: 'Studio tower' })
  await store.saveUpload({ key, tmpPath: tmpFile(dir, 'b', 'two'), by: 'Pel', pc: 'Studio tower' })

  const clash = await store.saveUpload({ key, tmpPath: tmpFile(dir, 'c', 'three'), by: 'Ana', pc: 'Laptop', baseRev: 1 })
  assert.ok(clash.conflict, 'an outdated sender must be told')
  assert.equal(clash.conflict.by, 'Ana')
  assert.equal(clash.conflict.serverRev, 2)
  assert.equal(fs.readFileSync(path.join(dir, 'Library', 'Spreadsheets', 'quotes.xlsx'), 'utf8'), 'three')
  assert.equal(store.versionList(key).versions.length, 2, 'both earlier copies survive')
})

test('deleting a file leaves a recoverable copy', async () => {
  const { dir, store } = fresh()
  const key = 'Presentations/show.pptx'
  await store.saveUpload({ key, tmpPath: tmpFile(dir, 'p', 'deck'), by: 'Pel' })
  await store.remove({ key, by: 'Pel' })

  assert.equal(fs.existsSync(path.join(dir, 'Library', 'Presentations', 'show.pptx')), false)
  const history = store.versionList(key)
  assert.equal(history.deleted, true)
  await store.restore({ key, versionId: history.versions[0].id, by: 'Pel' })
  assert.equal(fs.readFileSync(path.join(dir, 'Library', 'Presentations', 'show.pptx'), 'utf8'), 'deck')
})

test('moving between shelves keeps history and the new owner', async () => {
  const { dir, store } = fresh()
  await store.saveUpload({ key: 'Documents/notes.docx', tmpPath: tmpFile(dir, 'n', 'body'), by: 'Pel' })
  const moved = await store.move({ key: 'Documents/notes.docx', category: 'Other', name: 'notes.docx', by: 'Ana' })
  assert.equal(moved.key, 'Other/notes.docx')
  assert.equal(fs.readFileSync(path.join(dir, 'Library', 'Other', 'notes.docx'), 'utf8'), 'body')
  assert.equal(fs.existsSync(path.join(dir, 'Library', 'Documents', 'notes.docx')), false)
  assert.equal(store.entries()[0].updatedBy, 'Ana')
})

test('notes refuse to silently overwrite someone else work', async () => {
  const { dir, store } = fresh()
  await store.createNote({ name: 'Ideas', by: 'Pel' })
  const key = 'Notes/Ideas.md'
  const loaded = store.readNote(key)

  const saved = await store.writeNote({ key, text: 'my edit', baseRev: loaded.rev, by: 'Pel' })
  assert.equal(saved.rev, 2)

  const stale = await store.writeNote({ key, text: 'my older edit', baseRev: loaded.rev, by: 'Ana' })
  assert.equal(stale.conflict, true)
  assert.equal(stale.serverText, 'my edit')
  assert.equal(stale.serverBy, 'Pel', 'the conflict names who already saved')
  assert.equal(fs.readFileSync(path.join(dir, 'Library', 'Notes', 'Ideas.md'), 'utf8'), 'my edit')

  const resolved = await store.writeNote({ key, text: 'mine plus theirs', baseRev: stale.serverRev, by: 'Ana' })
  assert.equal(resolved.rev, 3)
})

test('a plain name without an ending becomes a note file', async () => {
  const { store } = fresh()
  const created = await store.createNote({ name: 'Cover letter', by: 'Pel' })
  assert.equal(created.key, 'Notes/Cover letter.md')
})

test('version storage is capped so the folder cannot grow forever', async () => {
  const { dir, store } = fresh()
  const key = 'Documents/loop.txt'
  for (let i = 0; i < 46; i += 1) {
    await store.saveUpload({ key, tmpPath: tmpFile(dir, `l${i}`, `pass ${i}`), by: 'Pel' })
  }
  const history = store.versionList(key)
  assert.ok(history.versions.length <= 40, `got ${history.versions.length}`)
  const blobs = fs.readdirSync(path.join(dir, 'state', 'versions', 'Documents_loop.txt'))
  assert.ok(blobs.length <= 40)
})

test('activity names who did it, and stays short', () => {
  const { store } = fresh()
  for (let i = 0; i < 250; i += 1) store.appendActivity({ by: 'Ana', pc: 'Laptop', action: 'same', key: 'Documents/a.txt' })
  assert.equal(store.activityLog.length, 200)
  assert.equal(store.activityLog[0].by, 'Ana')
  assert.equal(store.activityLog[0].pc, 'Laptop')
})

test('stats count files, bytes and the people involved', async () => {
  const { dir, store } = fresh()
  await store.saveUpload({ key: 'Documents/a.docx', tmpPath: tmpFile(dir, 'a', 'one'), by: 'Pel' })
  await store.saveUpload({ key: 'Spreadsheets/b.xlsx', tmpPath: tmpFile(dir, 'b', 'two'), by: 'Ana' })
  const stats = store.stats()
  assert.equal(stats.files, 2)
  assert.equal(stats.bytes, 6)
  assert.deepEqual(stats.people.sort(), ['Ana', 'Pel'])
})

test('a room reloads its own history from disk', async () => {
  const { dir, store } = fresh()
  await store.saveUpload({ key: 'Documents/keep.docx', tmpPath: tmpFile(dir, 'k', 'one'), by: 'Pel' })
  await store.saveUpload({ key: 'Documents/keep.docx', tmpPath: tmpFile(dir, 'k2', 'two'), by: 'Ana' })
  const reopened = new Store(dir)
  const [file] = reopened.entries()
  assert.equal(file.rev, 2)
  assert.equal(file.updatedBy, 'Ana')
  assert.equal(file.versionCount, 1)
})

test('a copy handed out for editing is shown and then cleared when it comes back', async () => {
  const { dir, store } = fresh()
  const key = 'Documents/brief.docx'
  await store.saveUpload({ key, tmpPath: tmpFile(dir, 'a', 'one'), by: 'Pel', pc: 'Studio tower' })

  const out = store.markOutForEdit({ key, by: 'Ana', pc: 'Laptop', app: 'Word' })
  assert.equal(out.outForEdit.by, 'Ana')
  assert.equal(out.outForEdit.app, 'Word')
  assert.equal(store.entries()[0].outForEdit.by, 'Ana', 'everyone must see it is out')

  await store.saveUpload({ key, tmpPath: tmpFile(dir, 'b', 'changed'), by: 'Ana', pc: 'Laptop' })
  assert.equal(store.entries()[0].rev, 2)
  assert.equal(store.entries()[0].outForEdit, null, 'a changed copy ends the edit')

  store.markOutForEdit({ key, by: 'Ana', pc: 'Laptop', app: 'Word' })
  await store.saveUpload({ key, tmpPath: tmpFile(dir, 'c', 'changed'), by: 'Ana', pc: 'Laptop' })
  assert.equal(store.entries()[0].outForEdit, null, 'even an identical resend ends the edit')
})

test('only the person holding a copy can hand it back', async () => {
  const { dir, store } = fresh()
  const key = 'Spreadsheets/quotes.xlsx'
  await store.saveUpload({ key, tmpPath: tmpFile(dir, 'q', 'one'), by: 'Pel' })
  store.markOutForEdit({ key, by: 'Ana', pc: 'Laptop', app: 'Excel' })

  const wrong = store.endOutForEdit({ key, by: 'Pel' })
  assert.equal(wrong.cleared, false)
  assert.equal(wrong.heldBy, 'Ana')
  assert.equal(store.entries()[0].outForEdit.by, 'Ana')

  const right = store.endOutForEdit({ key, by: 'Ana' })
  assert.equal(right.cleared, true)
  assert.equal(store.entries()[0].outForEdit, null)
})

test('an abandoned edit stops nagging after half a day', async () => {
  const { dir, store } = fresh()
  const key = 'Presentations/show.pptx'
  await store.saveUpload({ key, tmpPath: tmpFile(dir, 's', 'deck'), by: 'Pel' })
  store.markOutForEdit({ key, by: 'Ana', pc: 'Laptop', app: 'PowerPoint' })
  store.meta[key].outForEdit.at = new Date(Date.now() - 13 * 3600_000).toISOString()
  assert.equal(store.entries()[0].outForEdit, null)
})

test('messages are numbered so a computer can catch up from the last one it saw', () => {
  const { store } = fresh()
  const first = store.postMessage({ by: 'Pel', pc: 'Studio tower', kind: 'chat', text: 'Is the deck ready?' })
  const second = store.postMessage({ by: 'Ana', pc: 'Sketch PC', kind: 'announce', text: 'Send it by Friday' })

  assert.equal(first.id, 1)
  assert.equal(second.id, 2)
  assert.equal(second.kind, 'announce')
  assert.deepEqual(store.messagesSince(0).map((message) => message.id), [1, 2])
  assert.deepEqual(store.messagesSince(first.id).map((message) => message.text), ['Send it by Friday'])
  assert.deepEqual(store.messagesSince(99), [], 'nothing new is nothing')
  assert.equal(store.state().messages.length, 2, 'the page gets the recent ones with everything else')
})

test('an empty message is refused and a runaway one is trimmed', () => {
  const { store } = fresh()
  assert.throws(() => store.postMessage({ by: 'Pel', text: '   \n ' }), /nothing to send/)
  const long = store.postMessage({ by: 'Pel', text: 'a'.repeat(900) + '\n\n' })
  assert.equal(long.text.length, 600)
  assert.ok(!/\n/.test(long.text.replace(/\s+$/, '')), 'trailing blank lines go away')
})

test('the message log is capped and comes back after a restart', () => {
  const { dir, store } = fresh()
  for (let index = 0; index < 305; index += 1) {
    store.postMessage({ by: 'Pel', text: `line ${index}` })
  }
  const kept = store.messageLog
  assert.equal(kept.length, 300, 'the folder cannot grow forever')
  assert.equal(kept[0].text, 'line 5', 'the oldest lines are the ones dropped')
  assert.equal(kept[299].id, 305, 'numbers never start again')

  const reopened = new Store(dir)
  assert.equal(reopened.messageLog.length, 300)
  assert.equal(reopened.postMessage({ by: 'Ana', text: 'still going' }).id, 306)
})

test('taking a message back keeps the line but clears the words', () => {
  const { dir, store } = fresh()
  const first = store.postMessage({ by: 'Pel', kind: 'announce', text: 'the client is late' })
  store.postMessage({ by: 'Ana', text: 'noted' })

  const { message, taken } = store.removeMessage({ id: first.id, by: 'Pel' })
  assert.equal(message.text, '')
  assert.equal(message.deleted.by, 'Pel')
  assert.equal(message.kind, 'announce', 'it is still the same kind of line')
  assert.equal(taken.text, 'the client is late', 'the caller gets the words for the log')
  assert.equal(store.messagesSince(0).find((entry) => entry.id === first.id).text, '', 'everybody reads the same gap')

  const reopened = new Store(dir)
  assert.equal(reopened.deletedMessages().length, 1)
  assert.equal(reopened.deletedMessages()[0].text, 'the client is late')
  assert.equal(reopened.deletedMessages()[0].deletedBy, 'Pel')
})

test('only the person who said it can take it back', () => {
  const { store } = fresh()
  const mine = store.postMessage({ by: 'Pel', text: 'mine' })
  assert.throws(() => store.removeMessage({ id: mine.id, by: 'Ana' }), /Only the person who said it/)
  assert.throws(() => store.removeMessage({ id: 999, by: 'Pel' }), /not here/)
  assert.equal(store.deletedMessages().length, 0, 'a refused delete files nothing')
  assert.equal(store.messagesSince(0)[0].text, 'mine', 'and the message is untouched')
})

test('a partial upload survives a restart, refuses a wrong piece and expires after a day', async () => {
  const { dir, store } = fresh()
  const begun = store.startPart({ key: 'Other/big.bin', size: 6, note: 'test' })
  assert.equal(store.appendPart(begun.id, 0, Buffer.from('abc')).received, 3)
  assert.throws(() => store.appendPart(begun.id, 0, Buffer.from('abc')), (error) => error.statusCode === 409 && error.received === 3)
  assert.throws(() => store.appendPart(begun.id, 3, Buffer.from('abcdef')), (error) => error.statusCode === 400)
  assert.throws(() => store.partReceived('../escape'), (error) => error.statusCode === 404)
  await assert.rejects(store.finishPart(begun.id), (error) => error.statusCode === 409 && error.received === 3)

  const reopened = new Store(dir)
  const resumed = reopened.startPart({ key: 'Other/big.bin', size: 6, resume: begun.id })
  assert.equal(resumed.id, begun.id)
  assert.equal(resumed.received, 3)
  const other = reopened.startPart({ key: 'Other/big.bin', size: 7, resume: begun.id })
  assert.equal(other.received, 0, 'a different size is a different file')
  assert.notEqual(other.id, begun.id)
  reopened.appendPart(begun.id, 3, Buffer.from('def'))
  const result = await reopened.finishPart(begun.id, { by: 'Pel' })
  assert.equal(result.rev, 1)
  assert.equal(fs.readFileSync(reopened.resolve('Other/big.bin').file, 'utf8'), 'abcdef')
  assert.equal((await reopened.finishPart(begun.id, { by: 'Pel' })).repeated, true)
  assert.equal(reopened.entries().length, 1)

  const stale = reopened.startPart({ key: 'Other/old.bin', size: 1 })
  const old = new Date(Date.now() - 25 * 3600_000)
  fs.utimesSync(path.join(reopened.partsDir, `${stale.id}.json`), old, old)
  new Store(dir)
  assert.deepEqual(fs.readdirSync(reopened.partsDir).sort(), [`${other.id}.json`, `${other.id}.part`].sort(), 'only the fresh partial stays')
})

test('a deleted file waits in the recently removed list and comes back', async () => {
  const { dir, store } = fresh()
  const key = 'Documents/report.docx'
  await store.saveUpload({ key, tmpPath: tmpFile(dir, 'r', 'quarterly figures'), by: 'Ana' })
  await store.remove({ key, by: 'Ana' })

  const waiting = store.listDeleted()
  assert.equal(waiting.length, 1)
  assert.equal(waiting[0].key, key)
  assert.equal(waiting[0].removedBy, 'Ana')
  assert.ok(waiting[0].latest, 'the kept copy is named')

  await store.restoreDeleted({ key, by: 'Ana' })
  assert.equal(store.listDeleted().length, 0)
  assert.equal(fs.readFileSync(path.join(dir, 'Library', 'Documents', 'report.docx'), 'utf8'), 'quarterly figures')
  assert.ok(!store.versionList(key).deleted, 'no longer marked deleted')
})

test('pruneDeleted takes only files whose two weeks are up', async () => {
  const { dir, store } = fresh()
  const key = 'Other/old.txt'
  await store.saveUpload({ key, tmpPath: tmpFile(dir, 'o', 'stale'), by: 'Pel' })
  await store.remove({ key, by: 'Pel' })

  // Freshly deleted: still waiting.
  assert.equal(store.pruneDeleted(14), 0)
  assert.equal(store.listDeleted().length, 1)

  // Pretend the delete happened fifteen days ago.
  store.meta[store.resolve(key).key].removedAt = new Date(Date.now() - 15 * 86400000).toISOString()
  assert.equal(store.pruneDeleted(14), 1)
  assert.equal(store.listDeleted().length, 0)
  assert.equal(store.meta[store.resolve(key).key], undefined)
})
