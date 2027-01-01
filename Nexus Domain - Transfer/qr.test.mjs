import test from 'node:test'
import assert from 'node:assert/strict'
import { qrMatrix, qrSvg } from './qr.mjs'

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
for (let i = 0, x = 1; i < 255; i += 1) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d }
for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255]
const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]])

const TABLE = { 1: [26, 16, 10, 1], 2: [44, 28, 16, 1], 3: [70, 44, 26, 1], 4: [100, 64, 18, 2], 5: [134, 86, 24, 2], 6: [172, 108, 16, 4] }
const ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34] }

// Independently mark every function module so the decoder knows what is data.
function functionMask(version) {
  const size = 17 + version * 4
  const f = Array.from({ length: size }, () => new Array(size).fill(false))
  for (let i = 0; i < size; i += 1) { f[6][i] = true; f[i][6] = true }
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if ((r < 9 && c < 9) || (r < 9 && c >= size - 8) || (r >= size - 8 && c < 9)) f[r][c] = true
      if (r === 8 && (c < 9 || c >= size - 8)) f[r][c] = true
      if (c === 8 && (r < 9 || r >= size - 8)) f[r][c] = true
    }
  }
  const centers = ALIGN[version]
  const last = centers.length - 1
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue
      for (let dr = -2; dr <= 2; dr += 1) for (let dc = -2; dc <= 2; dc += 1) f[centers[i] + dr][centers[j] + dc] = true
    }
  }
  return f
}

function readFormat(m) {
  const size = m.length
  const bit = (r, c) => (m[r][c] ? 1 : 0)
  let value = 0
  for (let i = 0; i <= 5; i += 1) value |= bit(i, 8) << i
  value |= bit(7, 8) << 6
  value |= bit(8, 8) << 7
  value |= bit(8, 7) << 8
  for (let i = 9; i < 15; i += 1) value |= bit(8, 14 - i) << i
  const unmasked = value ^ 0x5412
  const data = unmasked >>> 10
  let rem = data
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  assert.equal(unmasked & 0x3ff, rem, 'format BCH must check out')
  return { mask: data & 7, ec: data >>> 3 }
}

function unmask(m, f, mask) {
  const size = m.length
  const out = m.map((row) => row.slice())
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (f[r][c]) continue
      let invert = false
      switch (mask) {
        case 0: invert = (r + c) % 2 === 0; break
        case 1: invert = r % 2 === 0; break
        case 2: invert = c % 3 === 0; break
        case 3: invert = (r + c) % 3 === 0; break
        case 4: invert = (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0; break
        case 5: invert = ((r * c) % 2) + ((r * c) % 3) === 0; break
        case 6: invert = (((r * c) % 2) + ((r * c) % 3)) % 2 === 0; break
        case 7: invert = (((r + c) % 2) + ((r * c) % 3)) % 2 === 0; break
      }
      if (invert) out[r][c] = !out[r][c]
    }
  }
  return out
}

function readCodewords(m, f) {
  const size = m.length
  const bits = []
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const c = right - j
        const upward = ((right + 1) & 2) === 0
        const r = upward ? size - 1 - vert : vert
        if (!f[r][c]) bits.push(m[r][c] ? 1 : 0)
      }
    }
  }
  const bytes = []
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let b = 0
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i + j]
    bytes.push(b)
  }
  return bytes
}

function syndromes(block, ecc) {
  const syn = []
  for (let j = 0; j < ecc; j += 1) {
    let val = 0
    const x = EXP[j]
    for (const c of block) val = mul(val, x) ^ c
    syn.push(val)
  }
  return syn
}

// Full independent decode: matrix -> original text, asserting ECC validity.
function decode(matrix) {
  const size = matrix.length
  const version = (size - 17) / 4
  const [, dataCount, eccPerBlock, blocks] = TABLE[version]
  const f = functionMask(version)
  const { mask, ec } = readFormat(matrix)
  assert.equal(ec, 0b00, 'error-correction level must be M')
  const data = unmask(matrix, f, mask)
  const codewords = readCodewords(data, f)
  const perBlock = dataCount / blocks
  const dataBlocks = Array.from({ length: blocks }, () => [])
  const eccBlocks = Array.from({ length: blocks }, () => [])
  for (let i = 0; i < perBlock; i += 1) for (let b = 0; b < blocks; b += 1) dataBlocks[b].push(codewords[i * blocks + b])
  for (let i = 0; i < eccPerBlock; i += 1) for (let b = 0; b < blocks; b += 1) eccBlocks[b].push(codewords[perBlock * blocks + i * blocks + b])
  for (let b = 0; b < blocks; b += 1) {
    const syn = syndromes([...dataBlocks[b], ...eccBlocks[b]], eccPerBlock)
    assert.deepEqual(syn, new Array(eccPerBlock).fill(0), `block ${b} Reed-Solomon syndromes must be zero`)
  }
  const all = dataBlocks.flat()
  const bits = []
  for (const b of all) for (let i = 7; i >= 0; i -= 1) bits.push((b >>> i) & 1)
  const mode = bits.slice(0, 4).reduce((a, b) => (a << 1) | b, 0)
  assert.equal(mode, 0b0100, 'must be byte mode')
  const count = bits.slice(4, 12).reduce((a, b) => (a << 1) | b, 0)
  const bytes = []
  for (let i = 0; i < count; i += 1) {
    let b = 0
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[12 + i * 8 + j]
    bytes.push(b)
  }
  return Buffer.from(bytes).toString('utf8')
}

const SAMPLES = [
  'http://192.168.6.51:8642',
  'http://127.0.0.1:8642',
  'http://Pel_3dam:8642',
  'A',
  'HELLO WORLD',
  'https://example.com/some/longer/path?with=query&more=1234567890',
  'x'.repeat(14), // exactly version 1 capacity
  'y'.repeat(15), // pushes to version 2
  'z'.repeat(26),
  'z'.repeat(27),
  'z'.repeat(42),
  'z'.repeat(43),
  'z'.repeat(62),
  'z'.repeat(63),
  'z'.repeat(84),
  'z'.repeat(85),
  'z'.repeat(106), // version 6 capacity
  'café ☕ naïve 日本語', // multi-byte utf8
]

test('QR round-trips through an independent decoder across versions 1-6', () => {
  const seenVersions = new Set()
  for (const text of SAMPLES) {
    const { modules, version } = qrMatrix(text)
    seenVersions.add(version)
    assert.equal(decode(modules), text, `round-trip failed for: ${text.slice(0, 30)}`)
  }
  assert.deepEqual([...seenVersions].sort(), [1, 2, 3, 4, 5, 6], 'should exercise every version 1-6')
})

test('QR matrix has correct finder, timing and dark modules', () => {
  const { modules, size } = qrMatrix('http://192.168.6.51:8642')
  // Finder centres are dark, surrounded by the expected rings.
  for (const [r0, c0] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    assert.equal(modules[r0 + 3][c0 + 3], true, 'finder centre dark')
    assert.equal(modules[r0 + 1][c0 + 1], false, 'finder inner ring light')
  }
  for (let i = 8; i < size - 8; i += 1) {
    assert.equal(modules[6][i], i % 2 === 0, 'horizontal timing')
    assert.equal(modules[i][6], i % 2 === 0, 'vertical timing')
  }
  assert.equal(modules[size - 8][8], true, 'always-dark module')
})

test('QR refuses empty and over-long text', () => {
  assert.throws(() => qrMatrix(''), /Nothing to turn/)
  assert.throws(() => qrMatrix('q'.repeat(107)), /too long/)
})

test('QR SVG is well-formed, sized right, and never echoes the input text', () => {
  const text = 'http://192.168.6.51:8642'
  const { size } = qrMatrix(text)
  const svg = qrSvg(text, { scale: 6, margin: 4 })
  const dim = (size + 8) * 6
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.ok(svg.includes(`width="${dim}"`))
  assert.ok(svg.includes('</svg>'))
  assert.ok(!svg.includes(text), 'the raw address must not appear in the markup')
  assert.ok((svg.match(/<rect /g) || []).length > 50, 'should draw many modules')
})

test('QR is deterministic for the same input', () => {
  const a = qrMatrix('http://192.168.6.51:8642')
  const b = qrMatrix('http://192.168.6.51:8642')
  assert.deepEqual(a.modules, b.modules)
  assert.equal(a.mask, b.mask)
})