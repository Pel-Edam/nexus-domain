import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Writable } from 'node:stream'
import zlib from 'node:zlib'
import { writeBackupZip } from './backup.mjs'

// Collect a stream into one buffer.
function collect() {
  const chunks = []
  const stream = new Writable({
    write(chunk, enc, cb) { chunks.push(Buffer.from(chunk)); cb() },
  })
  stream.result = () => Buffer.concat(chunks)
  return stream
}

function tempTree(build) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nd-backup-'))
  build(dir)
  return dir
}

// Read a zip back through its central directory, inflate each entry, verify CRC.
function readZip(zip) {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  assert.ok(eocd >= 0, 'end-of-central-directory found')
  let count = zip.readUInt16LE(eocd + 10)
  let centralSize = zip.readUInt32LE(eocd + 12)
  let centralStart = zip.readUInt32LE(eocd + 16)
  if (count === 0xffff || centralStart === 0xffffffff || centralSize === 0xffffffff) {
    const locator = eocd - 20
    assert.equal(zip.readUInt32LE(locator), 0x07064b50, 'ZIP64 locator sits before the end record')
    const record = Number(zip.readBigUInt64LE(locator + 8))
    assert.equal(zip.readUInt32LE(record), 0x06064b50, 'ZIP64 end record found')
    assert.equal(Number(zip.readBigUInt64LE(record + 4)), 44)
    count = Number(zip.readBigUInt64LE(record + 32))
    centralSize = Number(zip.readBigUInt64LE(record + 40))
    centralStart = Number(zip.readBigUInt64LE(record + 48))
  }
  let p = centralStart
  const entries = []
  for (let i = 0; i < count; i += 1) {
    assert.equal(zip.readUInt32LE(p), 0x02014b50, 'central header signature')
    const method = zip.readUInt16LE(p + 10)
    const crc = zip.readUInt32LE(p + 16)
    let comp = zip.readUInt32LE(p + 20)
    let uncomp = zip.readUInt32LE(p + 24)
    const nameLen = zip.readUInt16LE(p + 28)
    const extraLen = zip.readUInt16LE(p + 30)
    const commentLen = zip.readUInt16LE(p + 32)
    let localStart = zip.readUInt32LE(p + 42)
    const name = zip.slice(p + 46, p + 46 + nameLen).toString('utf8')
    let extra = p + 46 + nameLen
    const extraEnd = extra + extraLen
    while (extra + 4 <= extraEnd) {
      const id = zip.readUInt16LE(extra)
      const size = zip.readUInt16LE(extra + 2)
      if (id === 0x0001) {
        let at = extra + 4
        if (uncomp === 0xffffffff) { uncomp = Number(zip.readBigUInt64LE(at)); at += 8 }
        if (comp === 0xffffffff) { comp = Number(zip.readBigUInt64LE(at)); at += 8 }
        if (localStart === 0xffffffff) { localStart = Number(zip.readBigUInt64LE(at)); at += 8 }
      }
      extra += 4 + size
    }
    const localNameLen = zip.readUInt16LE(localStart + 26)
    const localExtraLen = zip.readUInt16LE(localStart + 28)
    const dataStart = localStart + 30 + localNameLen + localExtraLen
    const raw = zip.slice(dataStart, dataStart + comp)
    const bytes = method === 0 ? raw : zlib.inflateRawSync(raw)
    assert.equal(bytes.length, uncomp, `uncompressed size matches for ${name}`)
    assert.equal(zlib.crc32(bytes) >>> 0, crc, `crc matches for ${name}`)
    entries.push({ name, bytes: bytes.toString('utf8') })
    p += 46 + nameLen + extraLen + commentLen
  }
  assert.equal(p, centralStart + centralSize, 'central directory size matches its entries')
  return Object.fromEntries(entries.map((e) => [e.name, e.bytes]))
}

test('backup zip round-trips nested files, large content, and unicode names', async () => {
  const large = 'A'.repeat(2_000_000) // bigger than the 64KB read chunk to exercise streaming
  const tree = tempTree((dir) => {
    fs.mkdirSync(path.join(dir, 'Domains', 'Main', 'Rooms', 'Shared', 'Library'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'Domains', 'Studio', 'Rooms', 'Notes'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'Retired domains', 'Old', 'Rooms', 'X'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'Domains', 'Main', 'Rooms', 'Shared', 'Library', 'report.txt'), 'hello world')
    fs.writeFileSync(path.join(dir, 'Domains', 'Main', 'Rooms', 'Shared', 'Library', 'big.bin'), large)
    fs.writeFileSync(path.join(dir, 'Domains', 'Main', 'room.json'), '{"name":"Shared"}')
    fs.writeFileSync(path.join(dir, 'Domains', 'Studio', 'Rooms', 'Notes', 'café-日本語.txt'), 'multi-byte content ✓')
    fs.writeFileSync(path.join(dir, 'Domains', 'Studio', 'empty.txt'), '')
    fs.writeFileSync(path.join(dir, 'Retired domains', 'Old', 'Rooms', 'X', 'gone.txt'), 'retired')
  })
  try {
    const roots = [
      { base: path.join(tree, 'Domains'), prefix: 'Domains' },
      { base: path.join(tree, 'Retired domains'), prefix: 'Retired domains' },
    ]
    const stream = collect()
    const finished = new Promise((resolve) => stream.on('finish', resolve))
    const wrote = writeBackupZip(stream, roots)
    await wrote
    await finished
    const zip = stream.result()
    const files = readZip(zip)
    assert.equal(files['Domains/Main/Rooms/Shared/Library/report.txt'], 'hello world')
    assert.equal(files['Domains/Main/Rooms/Shared/Library/big.bin'], large)
    assert.equal(files['Domains/Main/room.json'], '{"name":"Shared"}')
    assert.equal(files['Domains/Studio/Rooms/Notes/café-日本語.txt'], 'multi-byte content ✓')
    assert.equal(files['Domains/Studio/empty.txt'], '')
    assert.equal(files['Retired domains/Old/Rooms/X/gone.txt'], 'retired')
    assert.equal(Object.keys(files).length, 6, 'exactly the six files and nothing else')
    for (const name of Object.keys(files)) {
      assert.ok(name.startsWith('Domains/') || name.startsWith('Retired domains/'), `path scoped: ${name}`)
    }
  } finally {
    fs.rmSync(tree, { recursive: true, force: true })
  }
})

test('ZIP64 records are written when entry, offset or count limits are tight', async () => {
  const tree = tempTree((dir) => {
    fs.mkdirSync(path.join(dir, 'Domains'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'Domains', 'one.txt'), 'one-one-one-one')
    fs.writeFileSync(path.join(dir, 'Domains', 'two.txt'), 'two-two-two-two')
    fs.writeFileSync(path.join(dir, 'Domains', 'three.txt'), 'three-three')
  })
  try {
    const stream = collect()
    const finished = new Promise((resolve) => stream.on('finish', resolve))
    // Tiny limits force every entry and the end record onto the ZIP64 path.
    const count = await writeBackupZip(stream, [{ base: path.join(tree, 'Domains'), prefix: 'Domains' }], { zip64Threshold: 8, zip64Entries: 2 })
    await finished
    const zip = stream.result()
    assert.equal(count, 3)
    assert.ok(zip.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06])), 'ZIP64 end of central directory present')
    assert.ok(zip.includes(Buffer.from([0x50, 0x4b, 0x06, 0x07])), 'ZIP64 locator present')
    const files = readZip(zip)
    assert.equal(files['Domains/one.txt'], 'one-one-one-one')
    assert.equal(files['Domains/two.txt'], 'two-two-two-two')
    assert.equal(files['Domains/three.txt'], 'three-three')
  } finally {
    fs.rmSync(tree, { recursive: true, force: true })
  }
})

test('backup of an empty tree is a valid empty zip', async () => {
  const tree = tempTree((dir) => fs.mkdirSync(path.join(dir, 'Domains'), { recursive: true }))
  try {
    const stream = collect()
    const finished = new Promise((resolve) => stream.on('finish', resolve))
    const count = await writeBackupZip(stream, [{ base: path.join(tree, 'Domains'), prefix: 'Domains' }])
    await finished
    assert.equal(count, 0)
    assert.deepEqual(readZip(stream.result()), {})
  } finally {
    fs.rmSync(tree, { recursive: true, force: true })
  }
})

test('a root that does not exist is skipped, not fatal', async () => {
  const tree = tempTree((dir) => {
    fs.mkdirSync(path.join(dir, 'Domains'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'Domains', 'one.txt'), 'one')
  })
  try {
    const stream = collect()
    const finished = new Promise((resolve) => stream.on('finish', resolve))
    const count = await writeBackupZip(stream, [
      { base: path.join(tree, 'Domains'), prefix: 'Domains' },
      { base: path.join(tree, 'Retired domains'), prefix: 'Retired domains' },
    ])
    await finished
    assert.equal(count, 1)
    assert.deepEqual(readZip(stream.result()), { 'Domains/one.txt': 'one' })
  } finally {
    fs.rmSync(tree, { recursive: true, force: true })
  }
})