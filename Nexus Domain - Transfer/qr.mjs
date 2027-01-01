// A small, self-contained QR Code generator. No dependencies, no network.
// It covers byte mode, versions 1-6 at error-correction level M, which holds up
// to 106 characters - far more than any address this app ever shows. Longer text
// is refused with a clear message rather than producing a broken symbol.
// Implements the public ISO/IEC 18004 algorithm.

// version -> [total codewords, data codewords, ecc per block, number of blocks]
const TABLE = {
  1: [26, 16, 10, 1],
  2: [44, 28, 16, 1],
  3: [70, 44, 26, 1],
  4: [100, 64, 18, 2],
  5: [134, 86, 24, 2],
  6: [172, 108, 16, 4],
}
const ALIGN_CENTERS = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34] }
const MAX_BYTES = 106

// GF(256) log/antilog tables for the QR field polynomial 0x11D.
const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
for (let i = 0, x = 1; i < 255; i += 1) {
  EXP[i] = x
  LOG[x] = i
  x <<= 1
  if (x & 0x100) x ^= 0x11d
}
for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255]

function mul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]
}

// Generator polynomial of the given degree, highest power first, leading 1.
function rsGenerator(degree) {
  let g = [1]
  for (let i = 0; i < degree; i += 1) {
    const a = EXP[i]
    const next = new Array(g.length + 1).fill(0)
    for (let j = 0; j < g.length; j += 1) {
      next[j] ^= g[j]
      next[j + 1] ^= mul(g[j], a)
    }
    g = next
  }
  return g
}

// Systematic Reed-Solomon remainder: the ecc codewords for one block.
function rsRemainder(data, degree) {
  const g = rsGenerator(degree)
  const rem = new Array(degree).fill(0)
  for (const b of data) {
    const factor = b ^ rem[0]
    rem.shift()
    rem.push(0)
    for (let j = 0; j < degree; j += 1) rem[j] ^= mul(g[j + 1], factor)
  }
  return rem
}

function byteCapacity(version) {
  return TABLE[version][1] - 2
}

function pickVersion(length) {
  for (let v = 1; v <= 6; v += 1) {
    if (length <= byteCapacity(v)) return v
  }
  const error = new Error(`That text is too long for a QR code here (${length} characters; the most is ${MAX_BYTES}).`)
  error.statusCode = 400
  throw error
}

// Turn the text into the full interleaved codeword sequence (data + ecc).
function makeCodewords(text, version) {
  const [, dataCount, eccPerBlock, blocks] = TABLE[version]
  const bytes = Array.from(Buffer.from(text, 'utf8'))
  const bits = []
  const push = (value, count) => {
    for (let i = count - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1)
  }
  push(0b0100, 4) // byte mode
  push(bytes.length, 8) // character count (8 bits for versions 1-9)
  for (const b of bytes) push(b, 8)
  const capacityBits = dataCount * 8
  push(0, Math.min(4, capacityBits - bits.length)) // terminator
  while (bits.length % 8 !== 0) bits.push(0)
  const data = []
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0
    for (let j = 0; j < 8; j += 1) b = (b << 1) | bits[i + j]
    data.push(b)
  }
  for (let pad = 0xec; data.length < dataCount; pad ^= 0xec ^ 0x11) data.push(pad)

  const perBlock = dataCount / blocks
  const dataBlocks = []
  const eccBlocks = []
  for (let b = 0; b < blocks; b += 1) {
    const slice = data.slice(b * perBlock, (b + 1) * perBlock)
    dataBlocks.push(slice)
    eccBlocks.push(rsRemainder(slice, eccPerBlock))
  }
  const out = []
  for (let i = 0; i < perBlock; i += 1) {
    for (let b = 0; b < blocks; b += 1) out.push(dataBlocks[b][i])
  }
  for (let i = 0; i < eccPerBlock; i += 1) {
    for (let b = 0; b < blocks; b += 1) out.push(eccBlocks[b][i])
  }
  return out
}

class Grid {
  constructor(version) {
    this.version = version
    this.size = 17 + version * 4
    this.modules = Array.from({ length: this.size }, () => new Array(this.size).fill(false))
    this.isFunction = Array.from({ length: this.size }, () => new Array(this.size).fill(false))
    this.drawFunctionPatterns()
  }

  set(row, col, dark) {
    this.modules[row][col] = dark
    this.isFunction[row][col] = true
  }

  drawFinder(row, col) {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = row + dr
        const c = col + dc
        if (r < 0 || r >= this.size || c < 0 || c >= this.size) continue
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3))
        this.set(r, c, dist !== 2 && dist !== 4)
      }
    }
  }

  drawAlignment(row, col) {
    for (let dr = -2; dr <= 2; dr += 1) {
      for (let dc = -2; dc <= 2; dc += 1) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc))
        this.set(row + dr, col + dc, dist !== 1)
      }
    }
  }

  drawFunctionPatterns() {
    const size = this.size
    for (let i = 0; i < size; i += 1) {
      this.set(6, i, i % 2 === 0) // horizontal timing
      this.set(i, 6, i % 2 === 0) // vertical timing
    }
    this.drawFinder(0, 0)
    this.drawFinder(size - 7, 0)
    this.drawFinder(0, size - 7)
    const centers = ALIGN_CENTERS[this.version]
    const last = centers.length - 1
    for (let i = 0; i < centers.length; i += 1) {
      for (let j = 0; j < centers.length; j += 1) {
        // Skip the three that would land on a finder pattern.
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue
        this.drawAlignment(centers[i], centers[j])
      }
    }
    this.drawFormat(0) // reserve the format area; redrawn once the mask is chosen
    this.set(size - 8, 8, true) // the always-dark module
  }

  drawFormat(mask) {
    const data = (0b00 << 3) | mask // error-correction level M is 00
    let rem = data
    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412
    const bit = (i) => ((bits >>> i) & 1) !== 0
    const size = this.size
    for (let i = 0; i <= 5; i += 1) this.set(i, 8, bit(i))
    this.set(7, 8, bit(6))
    this.set(8, 8, bit(7))
    this.set(8, 7, bit(8))
    for (let i = 9; i < 15; i += 1) this.set(8, 14 - i, bit(i))
    for (let i = 0; i < 8; i += 1) this.set(8, size - 1 - i, bit(i))
    for (let i = 8; i < 15; i += 1) this.set(size - 15 + i, 8, bit(i))
    this.set(size - 8, 8, true)
  }

  placeData(codewords) {
    let i = 0
    const total = codewords.length * 8
    for (let right = this.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5
      for (let vert = 0; vert < this.size; vert += 1) {
        for (let j = 0; j < 2; j += 1) {
          const col = right - j
          const upward = ((right + 1) & 2) === 0
          const row = upward ? this.size - 1 - vert : vert
          if (!this.isFunction[row][col] && i < total) {
            this.modules[row][col] = ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0
            i += 1
          }
        }
      }
    }
  }

  applyMask(mask) {
    for (let row = 0; row < this.size; row += 1) {
      for (let col = 0; col < this.size; col += 1) {
        if (this.isFunction[row][col]) continue
        let invert = false
        switch (mask) {
          case 0: invert = (row + col) % 2 === 0; break
          case 1: invert = row % 2 === 0; break
          case 2: invert = col % 3 === 0; break
          case 3: invert = (row + col) % 3 === 0; break
          case 4: invert = (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0; break
          case 5: invert = ((row * col) % 2) + ((row * col) % 3) === 0; break
          case 6: invert = (((row * col) % 2) + ((row * col) % 3)) % 2 === 0; break
          case 7: invert = (((row + col) % 2) + ((row * col) % 3)) % 2 === 0; break
        }
        if (invert) this.modules[row][col] = !this.modules[row][col]
      }
    }
  }

  penalty() {
    const size = this.size
    const m = this.modules
    let score = 0
    // Rule 1: runs of five or more same-coloured modules in a row or column.
    for (let i = 0; i < size; i += 1) {
      for (const horizontal of [true, false]) {
        let run = 1
        for (let j = 1; j < size; j += 1) {
          const a = horizontal ? m[i][j] : m[j][i]
          const b = horizontal ? m[i][j - 1] : m[j - 1][i]
          if (a === b) {
            run += 1
            if (run === 5) score += 3
            else if (run > 5) score += 1
          } else run = 1
        }
      }
    }
    // Rule 2: 2x2 blocks of one colour.
    for (let r = 0; r < size - 1; r += 1) {
      for (let c = 0; c < size - 1; c += 1) {
        const v = m[r][c]
        if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3
      }
    }
    // Rule 3: finder-like 1:1:3:1:1 patterns with four light modules on a side.
    const patternA = [true, false, true, true, true, false, true, false, false, false, false]
    const patternB = [false, false, false, false, true, false, true, true, true, false, true]
    const matches = (get, start, pat) => {
      for (let k = 0; k < 11; k += 1) if (get(start + k) !== pat[k]) return false
      return true
    }
    for (let i = 0; i < size; i += 1) {
      for (let j = 0; j <= size - 11; j += 1) {
        if (matches((k) => m[i][k], j, patternA) || matches((k) => m[i][k], j, patternB)) score += 40
        if (matches((k) => m[k][i], j, patternA) || matches((k) => m[k][i], j, patternB)) score += 40
      }
    }
    // Rule 4: proportion of dark modules.
    let dark = 0
    for (let r = 0; r < size; r += 1) for (let c = 0; c < size; c += 1) if (m[r][c]) dark += 1
    const total = size * size
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1
    score += Math.max(0, k) * 10
    return score
  }
}

// Build the finished module matrix for a piece of text.
export function qrMatrix(text) {
  const str = String(text ?? '')
  if (!str) throw Object.assign(new Error('Nothing to turn into a QR code'), { statusCode: 400 })
  const version = pickVersion(Buffer.byteLength(str, 'utf8'))
  const codewords = makeCodewords(str, version)
  let best = null
  let bestScore = Infinity
  let bestMask = 0
  for (let mask = 0; mask < 8; mask += 1) {
    const grid = new Grid(version)
    grid.placeData(codewords)
    grid.applyMask(mask)
    grid.drawFormat(mask)
    const score = grid.penalty()
    if (score < bestScore) {
      bestScore = score
      best = grid
      bestMask = mask
    }
  }
  return { size: best.size, version, mask: bestMask, modules: best.modules }
}

// Render the matrix as a standalone SVG string. Only modules are drawn; the
// input text is never echoed into the markup, so it cannot inject anything.
export function qrSvg(text, { scale = 6, margin = 4, dark = '#101418', light = '#ffffff' } = {}) {
  const { size, modules } = qrMatrix(text)
  const dim = (size + margin * 2) * scale
  const rects = []
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) rects.push(`<rect x="${(c + margin) * scale}" y="${(r + margin) * scale}" width="${scale}" height="${scale}"/>`)
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges" role="img" aria-label="QR code">`
    + `<rect width="${dim}" height="${dim}" fill="${light}"/>`
    + `<g fill="${dark}">${rects.join('')}</g></svg>`
}