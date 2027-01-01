import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTransfer, transferLeftovers, isTransferCopy, PROGRAM_FILES, MARKER } from './transfer.mjs'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nd-transfer-'))
}

test('a transfer copy carries program files only, never domains, logs, sessions or settings', () => {
  const root = tempDir()
  const source = path.join(root, 'Program')
  const target = path.join(root, 'Transfer')
  try {
    fs.mkdirSync(source, { recursive: true })
    for (const name of ['server.mjs', 'app.js', 'index.html', 'README.txt', 'store.test.mjs']) {
      fs.writeFileSync(path.join(source, name), `content of ${name}`)
    }
    // Private things sitting in the source folder must never be copied.
    fs.mkdirSync(path.join(source, 'Domains', 'Main'), { recursive: true })
    fs.writeFileSync(path.join(source, 'Domains', 'Main', 'secret.docx'), 'private work')
    fs.mkdirSync(path.join(source, 'Logs'), { recursive: true })
    fs.writeFileSync(path.join(source, 'Logs', 'connections.txt'), 'log line')
    fs.mkdirSync(path.join(source, 'Backups'), { recursive: true })
    fs.writeFileSync(path.join(source, 'session.key'), 'a'.repeat(64))
    fs.writeFileSync(path.join(source, 'session-registry.json'), '[]')
    fs.writeFileSync(path.join(source, 'settings.txt'), 'port = 8642')
    fs.writeFileSync(path.join(source, 'last-backup.txt'), '2026-12-19T00:00:00.000Z')

    const result = makeTransfer(source, target)
    assert.equal(result.target, target)
    assert.deepEqual(result.copied.sort(), ['README.txt', 'app.js', 'index.html', 'server.mjs', 'store.test.mjs'])
    for (const name of ['README.txt', 'app.js', 'index.html', 'server.mjs', 'store.test.mjs', MARKER]) {
      assert.ok(fs.existsSync(path.join(target, name)), `${name} is in the transfer folder`)
    }
    for (const name of ['Domains', 'Logs', 'Backups', 'session.key', 'session-registry.json', 'settings.txt', 'last-backup.txt']) {
      assert.equal(fs.existsSync(path.join(target, name)), false, `${name} must never travel`)
    }
    assert.deepEqual(transferLeftovers(target), [])
    assert.equal(isTransferCopy(target), true)
    assert.equal(isTransferCopy(source), false)
    assert.ok(fs.existsSync(path.join(source, 'Domains', 'Main', 'secret.docx')), 'the source folder is untouched')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a transfer folder that already holds private data is refused before copying', () => {
  const root = tempDir()
  const source = path.join(root, 'Program')
  const target = path.join(root, 'Transfer')
  try {
    fs.mkdirSync(source, { recursive: true })
    fs.writeFileSync(path.join(source, 'server.mjs'), 'program')
    fs.mkdirSync(target, { recursive: true })
    fs.writeFileSync(path.join(target, 'session.key'), 'b'.repeat(64))
    assert.throws(() => makeTransfer(source, target), /already holds private data: session\.key/)
    assert.equal(fs.existsSync(path.join(target, 'server.mjs')), false, 'nothing was copied over the private files')
    assert.equal(fs.existsSync(path.join(target, 'session.key')), true, 'the private file is still there')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('the real program folder has every file a transfer copy promises', () => {
  const source = path.dirname(fileURLToPath(import.meta.url))
  for (const name of ['Run on Mac.txt', 'Open Nexus Domain.command', 'range.mjs']) {
    assert.ok(PROGRAM_FILES.includes(name), `${name} is on the transfer list`)
    assert.ok(fs.existsSync(path.join(source, name)), `${name} exists in the program folder`)
  }
})

test('a program folder cannot be its own transfer target', () => {
  const root = tempDir()
  try {
    fs.writeFileSync(path.join(root, 'server.mjs'), 'program')
    assert.throws(() => makeTransfer(root, root), /different folder/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
