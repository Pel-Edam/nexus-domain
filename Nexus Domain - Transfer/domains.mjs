import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Hub } from './hub.mjs'
import { sanitizeName } from './store.mjs'

// Everything that was loose at the top of the program folder belongs to one
// domain now. On the first start with domains they move, together, into
// Domains/Main - renamed rather than copied, so a studio with a full Rooms
// folder does not wait on the disk.
const LEGACY_DIRS = ['Rooms', 'Hub', 'Retired rooms']
const FIRST_DOMAIN = 'Main'
export const MAX_DOMAINS = 8

// Four digits at home; online mode can ask for six (settings or --code-digits).
// The environment is set by server.mjs before any domain is made.
function newCode() {
  const digits = Math.min(10, Math.max(4, Number(process.env.NEXUS_DOMAIN_CODE_DIGITS) || 4))
  return String(crypto.randomInt(10 ** (digits - 1), 10 ** digits))
}

export class Domains {
  constructor(root) {
    this.root = root
    this.domainsDir = path.join(root, 'Domains')
    this.retiredDir = path.join(root, 'Retired domains')
    this.hubs = new Map()

    this.#migrateLegacy()
    fs.mkdirSync(this.domainsDir, { recursive: true })
    for (const slug of this.slugs()) this.#load(slug)
    if (!this.hubs.size) {
      const slug = this.#uniqueSlug(FIRST_DOMAIN)
      this.hubs.set(slug, this.#makeHub(slug))
    }
    this.#makeCodesDistinct()
  }

  slugs() {
    try {
      return fs.readdirSync(this.domainsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b))
    } catch {
      return []
    }
  }

  #load(slug) {
    if (!this.hubs.has(slug)) this.hubs.set(slug, this.#makeHub(slug))
    return this.hubs.get(slug)
  }

  #makeHub(slug) {
    return new Hub(path.join(this.domainsDir, slug), { codeProvider: () => this.#freeCode() })
  }

  // The code is the only thing that chooses a domain, so no two
  // domains may hold the same one.
  #freeCode() {
    const used = new Set([...this.hubs.values()].map((hub) => String(hub.roomCode)))
    for (let tryCount = 0; tryCount < 400; tryCount += 1) {
      const code = newCode()
      if (!used.has(code)) return code
    }
    return newCode()
  }

  #makeCodesDistinct() {
    const seen = new Set()
    for (const hub of this.hubs.values()) {
      if (!seen.has(String(hub.roomCode))) {
        seen.add(String(hub.roomCode))
        continue
      }
      hub.setCode(this.#freeCode())
      seen.add(String(hub.roomCode))
    }
  }

  #migrateLegacy() {
    const present = LEGACY_DIRS.filter((dir) => fs.existsSync(path.join(this.root, dir)))
    if (!present.length) return
    const slug = this.#uniqueSlug(FIRST_DOMAIN)
    const target = path.join(this.domainsDir, slug)
    fs.mkdirSync(target, { recursive: true })
    for (const dir of present) {
      const from = path.join(this.root, dir)
      const to = path.join(target, dir)
      if (fs.existsSync(to)) continue
      fs.renameSync(from, to)
    }
    // Whatever is left behind is an empty folder nobody asked for; anything
    // still holding files stays exactly where it is for the person to see.
    for (const dir of present) {
      const left = path.join(this.root, dir)
      try {
        if (fs.existsSync(left) && !fs.readdirSync(left).length) fs.rmdirSync(left)
      } catch {}
    }
    return slug
  }

  #uniqueSlug(wanted) {
    const clean = sanitizeName(wanted || 'Domain').slice(0, 40) || 'Domain'
    const taken = (candidate) => fs.existsSync(path.join(this.domainsDir, candidate))
    let slug = clean
    let suffix = 2
    while (taken(slug)) {
      slug = `${clean} ${suffix}`
      suffix += 1
    }
    return slug
  }

  list() {
    return [...this.hubs.entries()]
      .map(([slug, hub]) => ({
        slug,
        name: hub.name,
        code: hub.roomCode,
        runner: hub.runner,
        rooms: hub.rooms().length,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  get(slug) {
    const clean = String(slug ?? '')
    if (!this.hubs.has(clean)) {
      const error = new Error('That domain is not here')
      error.statusCode = 404
      throw error
    }
    return this.#load(clean)
  }

  byCode(code) {
    const wanted = String(code ?? '')
    if (!wanted) return null
    for (const hub of this.hubs.values()) {
      if (String(hub.roomCode) === wanted) return hub
    }
    return null
  }

  byName(name) {
    const wanted = String(name ?? '').trim().toLowerCase()
    if (!wanted) return null
    for (const [slug, hub] of this.hubs) {
      if (hub.name.toLowerCase() === wanted || slug.toLowerCase() === wanted) return hub
    }
    return null
  }

  create({ name, by = '' }) {
    if (this.hubs.size >= MAX_DOMAINS) {
      const error = new Error(`This computer holds ${MAX_DOMAINS} domains, which is the most it will make`)
      error.statusCode = 409
      throw error
    }
    const clean = sanitizeName(name || '').slice(0, 40)
    if (!clean || clean.toLowerCase() === 'untitled') throw new Error('Give the domain a name')
    if (this.byName(clean)) {
      const error = new Error(`${clean} is already one of your domains`)
      error.statusCode = 409
      throw error
    }
    const slug = this.#uniqueSlug(clean)
    const hub = this.#makeHub(slug)
    hub.setName(clean)
    this.hubs.set(slug, hub)
    if (by) hub.setRunner(by)
    return hub
  }

  rename({ slug, name }) {
    return this.get(slug).setName(name)
  }

  setCode({ slug, code }) {
    const hub = this.get(slug)
    const clean = String(code ?? '').trim()
    const clash = this.byCode(clean)
    if (clash && clash !== hub) {
      const error = new Error(`${clash.name} already uses ${clean}`)
      error.statusCode = 409
      throw error
    }
    return hub.setCode(clean)
  }

  // Closing a domain is the same deal as closing a room: the whole folder, with
  // every file and every history inside it, moves aside. Nothing is deleted.
  retire({ slug }) {
    const hub = this.get(slug)
    if (this.hubs.size <= 1) {
      const error = new Error('Keep at least one domain - this computer has to answer somebody')
      throw error
    }
    fs.mkdirSync(this.retiredDir, { recursive: true })
    const base = `${slug}-${new Date().toISOString().slice(0, 10)}`
    let target = path.join(this.retiredDir, base)
    let suffix = 2
    while (fs.existsSync(target)) {
      target = path.join(this.retiredDir, `${base} ${suffix}`)
      suffix += 1
    }
    fs.renameSync(path.join(this.domainsDir, slug), target)
    this.hubs.delete(slug)
    return { retiredTo: target }
  }
}
