// A small, self-contained ZIP writer for one-click backups. No dependencies and
// nothing installed - it uses only Node's built-in zlib. Files are streamed
// straight into the response with deflate compression and a trailing data
// descriptor, so a backup can hold a file far bigger than memory and still work
// the same on Windows and on a Mac. Archives that pass the classic limits
// (4 GB per entry or offset, or 65,535 entries) switch to ZIP64 by themselves.

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const U32_MAX = 0xffffffff
const U16_MAX = 0xffff

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crcUpdate(crc, buf) {
  let c = crc
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return c
}

function dosStamp(date) {
  const d = date instanceof Date ? date : new Date(date)
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | (Math.floor(d.getSeconds() / 2) & 31)
  const day = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31)
  return { time, day }
}

// Depth-first list of every file under base, as { abs, rel } with rel forward-slashed.
function walk(base) {
  const out = []
  const stack = [[base, '']]
  while (stack.length) {
    const [dir, rel] = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) stack.push([abs, childRel])
      else if (entry.isFile()) out.push({ abs, rel: childRel })
    }
  }
  return out
}

function writeChunk(res, buf) {
  return new Promise((resolve, reject) => {
    res.write(buf, (error) => (error ? reject(error) : resolve()))
  })
}

function endStream(res, buf) {
  return new Promise((resolve, reject) => {
    res.end(buf, (error) => (error ? reject(error) : resolve()))
  })
}

// Pipe one file's compressed bytes into res, returning its crc and sizes.
function streamFile(res, abs) {
  return new Promise((resolve, reject) => {
    const read = fs.createReadStream(abs)
    const defl = zlib.createDeflateRaw({ level: 6 })
    let crc = 0xffffffff
    let uncomp = 0
    let comp = 0
    read.on('data', (chunk) => { uncomp += chunk.length; crc = crcUpdate(crc, chunk) })
    defl.on('data', (chunk) => { comp += chunk.length })
    read.on('error', reject)
    defl.on('error', reject)
    defl.on('end', () => resolve({ crc: (crc ^ 0xffffffff) >>> 0, comp, uncomp }))
    read.pipe(defl)
    defl.pipe(res, { end: false })
  })
}

// Write a complete ZIP archive to the writable stream from a list of roots.
// Each root is { base, prefix }; prefix is the folder the files appear under.
// options exist so tests can force the ZIP64 path with tiny archives; normal
// callers never pass them and get the smallest valid archive.
export async function writeBackupZip(res, roots, options = {}) {
  const limit = Number.isFinite(options.zip64Threshold) && options.zip64Threshold > 0
    ? Math.min(U32_MAX, Math.floor(options.zip64Threshold))
    : U32_MAX
  const entryLimit = Number.isFinite(options.zip64Entries) && options.zip64Entries > 0
    ? Math.min(U16_MAX, Math.floor(options.zip64Entries))
    : U16_MAX
  const ctx = { offset: 0, entries: [] }

  for (const { base, prefix } of roots) {
    if (!fs.existsSync(base)) continue
    for (const file of walk(base)) {
      const arcName = `${prefix}/${file.rel}`
      const nameBytes = Buffer.from(arcName, 'utf8')
      let stat
      try {
        stat = fs.statSync(file.abs)
      } catch {
        continue // vanished while walking
      }
      const { time, day } = dosStamp(stat.mtime)
      const headerStart = ctx.offset
      const wide = stat.size >= limit || headerStart >= limit
      const localExtra = wide ? Buffer.alloc(20) : Buffer.alloc(0)
      if (wide) {
        localExtra.writeUInt16LE(0x0001, 0) // ZIP64 extended information
        localExtra.writeUInt16LE(16, 2)
        localExtra.writeBigUInt64LE(0n, 4) // uncompressed size follows in descriptor
        localExtra.writeBigUInt64LE(0n, 12) // compressed size follows in descriptor
      }
      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(wide ? 45 : 20, 4) // version needed
      local.writeUInt16LE(0x0808, 6) // UTF-8 names + data descriptor follows
      local.writeUInt16LE(8, 8) // deflate
      local.writeUInt16LE(time, 10)
      local.writeUInt16LE(day, 12)
      local.writeUInt32LE(0, 14) // crc in the descriptor
      local.writeUInt32LE(wide ? U32_MAX : 0, 18) // compressed size in descriptor
      local.writeUInt32LE(wide ? U32_MAX : 0, 22) // uncompressed size in descriptor
      local.writeUInt16LE(nameBytes.length, 26)
      local.writeUInt16LE(localExtra.length, 28)
      await writeChunk(res, local)
      await writeChunk(res, nameBytes)
      if (wide) await writeChunk(res, localExtra)
      ctx.offset += 30 + nameBytes.length + localExtra.length
      const { crc, comp, uncomp } = await streamFile(res, file.abs)
      ctx.offset += comp
      let descriptor
      if (wide) {
        descriptor = Buffer.alloc(24)
        descriptor.writeUInt32LE(0x08074b50, 0)
        descriptor.writeUInt32LE(crc, 4)
        descriptor.writeBigUInt64LE(BigInt(comp), 8)
        descriptor.writeBigUInt64LE(BigInt(uncomp), 16)
      } else {
        descriptor = Buffer.alloc(16)
        descriptor.writeUInt32LE(0x08074b50, 0)
        descriptor.writeUInt32LE(crc, 4)
        descriptor.writeUInt32LE(comp, 8)
        descriptor.writeUInt32LE(uncomp, 12)
      }
      await writeChunk(res, descriptor)
      ctx.offset += descriptor.length
      ctx.entries.push({ nameBytes, crc, comp, uncomp, time, day, headerStart, wide })
    }
  }

  const centralStart = ctx.offset
  for (const e of ctx.entries) {
    const wide = e.wide || e.headerStart >= limit || e.comp >= limit || e.uncomp >= limit
    const extra = Buffer.alloc(wide ? 28 : 0)
    if (wide) {
      extra.writeUInt16LE(0x0001, 0)
      extra.writeUInt16LE(24, 2)
      extra.writeBigUInt64LE(BigInt(e.uncomp), 4)
      extra.writeBigUInt64LE(BigInt(e.comp), 12)
      extra.writeBigUInt64LE(BigInt(e.headerStart), 20)
    }
    const head = Buffer.alloc(46)
    head.writeUInt32LE(0x02014b50, 0)
    head.writeUInt16LE(wide ? 45 : 20, 4)
    head.writeUInt16LE(wide ? 45 : 20, 6)
    head.writeUInt16LE(0x0808, 8)
    head.writeUInt16LE(8, 10)
    head.writeUInt16LE(e.time, 12)
    head.writeUInt16LE(e.day, 14)
    head.writeUInt32LE(e.crc, 16)
    head.writeUInt32LE(wide ? U32_MAX : e.comp, 20)
    head.writeUInt32LE(wide ? U32_MAX : e.uncomp, 24)
    head.writeUInt16LE(e.nameBytes.length, 28)
    head.writeUInt16LE(extra.length, 30)
    head.writeUInt16LE(0, 32)
    head.writeUInt16LE(0, 34)
    head.writeUInt16LE(0, 36)
    head.writeUInt32LE(0, 38)
    head.writeUInt32LE(wide ? U32_MAX : e.headerStart, 42)
    await writeChunk(res, head)
    await writeChunk(res, e.nameBytes)
    if (extra.length) await writeChunk(res, extra)
    ctx.offset += 46 + e.nameBytes.length + extra.length
  }
  const centralSize = ctx.offset - centralStart

  const wideEnd = ctx.entries.length >= entryLimit || centralStart >= limit || centralSize >= limit
  if (wideEnd) {
    const record = Buffer.alloc(56)
    record.writeUInt32LE(0x06064b50, 0)
    record.writeBigUInt64LE(44n, 4) // size of the rest of this record
    record.writeUInt16LE(45, 12)
    record.writeUInt16LE(45, 14)
    record.writeUInt32LE(0, 16) // this disk
    record.writeUInt32LE(0, 20) // disk where the central directory starts
    record.writeBigUInt64LE(BigInt(ctx.entries.length), 24)
    record.writeBigUInt64LE(BigInt(ctx.entries.length), 32)
    record.writeBigUInt64LE(BigInt(centralSize), 40)
    record.writeBigUInt64LE(BigInt(centralStart), 48)
    await writeChunk(res, record)
    const locator = Buffer.alloc(20)
    locator.writeUInt32LE(0x07064b50, 0)
    locator.writeUInt32LE(0, 4) // disk holding the ZIP64 end record
    locator.writeBigUInt64LE(BigInt(ctx.offset), 8)
    locator.writeUInt32LE(1, 16) // total disks
    await writeChunk(res, locator)
    ctx.offset += 56 + 20
  }

  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(wideEnd ? U16_MAX : ctx.entries.length, 8)
  end.writeUInt16LE(wideEnd ? U16_MAX : ctx.entries.length, 10)
  end.writeUInt32LE(wideEnd ? U32_MAX : centralSize, 12)
  end.writeUInt32LE(wideEnd ? U32_MAX : centralStart, 16)
  end.writeUInt16LE(0, 20)
  await endStream(res, end)
  return ctx.entries.length
}
