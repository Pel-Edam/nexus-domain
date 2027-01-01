import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { CATEGORIES, Store, sanitizeName } from './store.mjs'

const COLORS = ['#5ee0b8', '#4aa8ff', '#ffb454', '#f472b6', '#a78bfa', '#34d399', '#f87171', '#facc15', '#38bdf8', '#c084fc']
const DEFAULT_ROOM = 'Shared'
const MAX_DM_TEXT = 600
const MAX_DMS = 300
const KEEP_CLEARED = 3
const CLEARED_STAMP = /^\d{4}-\d{2}-\d{2} \d{2}-\d{2}(?: \d+)?$/

function localStamp(date = new Date()) {
  const two = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}-${two(date.getMinutes())}`
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

function colorFor(name) {
  let sum = 0
  for (const ch of String(name)) sum = (sum * 31 + ch.codePointAt(0)) >>> 0
  return COLORS[sum % COLORS.length]
}

function initialsFor(name) {
  const parts = String(name).trim().split(/[\s._-]+/).filter(Boolean)
  if (!parts.length) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[1][0]).toUpperCase()
}

// Four digits at home; online mode can ask for six (settings or --code-digits).
function newCode() {
  const digits = Math.min(10, Math.max(4, Number(process.env.NEXUS_DOMAIN_CODE_DIGITS) || 4))
  return String(crypto.randomInt(10 ** (digits - 1), 10 ** digits))
}

function pickCode(codeProvider) {
  if (codeProvider) return String(codeProvider())
  return newCode()
}

export class Hub {
  // root is ONE domain's folder: Rooms, Hub and Retired rooms live inside it.
  // codeProvider lets the domain registry hand out a code that no other domain
  // already uses, because the code is the only thing that picks a domain.
  constructor(root, { codeProvider = null } = {}) {
    this.root = root
    this.roomsDir = path.join(root, 'Rooms')
    this.retiredDir = path.join(root, 'Retired rooms')
    this.clearedDir = path.join(root, 'Cleared scratch')
    this.hubDir = path.join(root, 'Hub')
    this.configFile = path.join(this.hubDir, 'config.json')
    this.usersFile = path.join(this.hubDir, 'users.json')
    this.peersFile = path.join(this.hubDir, 'peers.json')
    this.dmsFile = path.join(this.hubDir, 'dms.json')
    this.dmFilesDir = path.join(this.hubDir, 'dm-files')

    for (const dir of [this.roomsDir, this.hubDir]) fs.mkdirSync(dir, { recursive: true })

    this.config = readJson(this.configFile, null) || {}
    if (!this.config.hubCode) {
      this.config.hubCode = pickCode(codeProvider)
      writeJsonAtomic(this.configFile, this.config)
    }
    this.userList = readJson(this.usersFile, {})
    this.peerList = readJson(this.peersFile, {})
    this.dmLog = readJson(this.dmsFile, {})
    this.stores = new Map()
    this.dmStores = new Map()

    this.#ensureDefaultRoom()
    this.#clearTemporaryRooms()
  }

  get roomCode() {
    return this.config.hubCode
  }

  get slug() {
    return path.basename(this.root)
  }

  get name() {
    return this.config.name || path.basename(this.root)
  }

  // Whoever made the domain runs it, the same way the maker of a room runs it.
  get runner() {
    return this.config.runner || ''
  }

  #saveConfig(patch) {
    this.config = { ...this.config, ...patch }
    writeJsonAtomic(this.configFile, this.config)
    return this.config
  }

  setName(name) {
    const clean = sanitizeName(name || '').slice(0, 40)
    if (!clean || clean.toLowerCase() === 'untitled') throw new Error('Give the domain a name')
    this.#saveConfig({ name: clean })
    return clean
  }

  setRunner(name) {
    const clean = sanitizeName(name || '').slice(0, 32)
    if (!clean) throw new Error('Say who you are first')
    this.#saveConfig({ runner: clean })
    return clean
  }

  setCode(code) {
    const clean = String(code ?? '').trim()
    if (!/^\d{4}$/.test(clean)) {
      const error = new Error('An access code is four digits')
      error.statusCode = 400
      throw error
    }
    this.#saveConfig({ hubCode: clean })
    return clean
  }

  // Direct messages live in the domain, not in a room - two people talking is
  // not a room event and never joins the room's message list or activity list.
  static threadKey(a, b) {
    return [String(a || '').toLowerCase(), String(b || '').toLowerCase()].sort().join('||')
  }

  postDm({ from, to, pc = '', text }) {
    const sender = sanitizeName(from || '').slice(0, 32)
    const other = sanitizeName(to || '').slice(0, 32)
    const clean = String(text || '').replace(/\s+$/, '').slice(0, MAX_DM_TEXT)
    if (!sender || !other) throw new Error('Say who you are and who you mean')
    if (sender.toLowerCase() === other.toLowerCase()) throw new Error('That is yourself')
    if (!clean.trim()) {
      const error = new Error('There is nothing to send')
      error.statusCode = 400
      throw error
    }
    return this.#appendDm(sender, other, pc, { text: clean })
  }

  postDmFile({ from, to, pc = '', file }) {
    const sender = sanitizeName(from || '').slice(0, 32)
    const other = sanitizeName(to || '').slice(0, 32)
    if (!sender || !other) throw new Error('Say who you are and who you mean')
    if (sender.toLowerCase() === other.toLowerCase()) throw new Error('That is yourself')
    const id = String(file?.id || '')
    const name = sanitizeName(file?.name || '').slice(0, 200)
    const size = Number(file?.size)
    if (!/^[a-f0-9]{32}$/.test(id) || !name || !Number.isFinite(size) || size <= 0) {
      const error = new Error('That file did not arrive properly')
      error.statusCode = 400
      throw error
    }
    const store = this.dmStore(sender, other)
    if (!fs.existsSync(store.blobFile(id))) {
      const error = new Error('That file did not arrive properly')
      error.statusCode = 400
      throw error
    }
    return this.#appendDm(sender, other, pc, { text: '', file: { id, name, size } })
  }

  // Both people share one thread. When the cap drops the oldest message, any
  // file it carried goes with it, so nothing lingers on disk without a message.
  #appendDm(sender, other, pc, fields) {
    const key = Hub.threadKey(sender, other)
    const thread = this.dmLog[key] || []
    const message = {
      id: (thread[thread.length - 1]?.id || 0) + 1,
      at: new Date().toISOString(),
      from: sender,
      to: other,
      pc,
      ...fields,
    }
    thread.push(message)
    if (thread.length > MAX_DMS) {
      const dropped = thread.splice(0, thread.length - MAX_DMS)
      const store = this.dmStore(sender, other)
      for (const gone of dropped) if (gone.file) store.removeBlob(gone.file.id)
    }
    this.dmLog[key] = thread
    writeJsonAtomic(this.dmsFile, this.dmLog)
    return message
  }

  dmThread(a, b) {
    return [...(this.dmLog[Hub.threadKey(a, b)] || [])]
  }

  // Only the two names in a thread ever reach this; the caller is checked first.
  dmThreadsFor(name) {
    const mine = String(name || '').toLowerCase()
    return Object.entries(this.dmLog)
      .map(([key, thread]) => {
        const [first, second] = key.split('||')
        if (first !== mine && second !== mine) return null
        const other = first === mine ? second : first
        const last = thread[thread.length - 1]
        if (!last) return null
        return {
          with: other,
          total: thread.length,
          lastId: last.id,
          lastAt: last.at,
          lastText: last.text || (last.file ? `File: ${last.file.name}` : ''),
          lastFrom: last.from,
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  }

  // A deleted direct message leaves no text behind anywhere. That is the point
  // of a private note: it is gone for both people, not filed where others read.
  removeDm({ name, with: other, id }) {
    const me = String(name || '').toLowerCase()
    const them = String(other || '').toLowerCase()
    if (!me || !them) throw new Error('Say whose message it is')
    const key = Hub.threadKey(name, other)
    const thread = this.dmLog[key]
    const index = (thread || []).findIndex((message) => message.id === Number(id))
    if (index === -1) {
      const error = new Error('That message is not here any more')
      error.statusCode = 404
      throw error
    }
    if (thread[index].from.toLowerCase() !== me) {
      const error = new Error('Only the person who sent it can delete it')
      error.statusCode = 403
      throw error
    }
    const [gone] = thread.splice(index, 1)
    writeJsonAtomic(this.dmsFile, this.dmLog)
    if (gone.file) this.dmStore(name, other).removeBlob(gone.file.id)
    return { gone, key }
  }

  #roomFile(slug) {
    return path.join(this.roomsDir, slug, 'room.json')
  }

  #ensureDefaultRoom() {
    if (this.slugs().length) return
    this.#writeRoom(DEFAULT_ROOM, { name: DEFAULT_ROOM, permanent: true })
  }

  #writeRoom(slug, info) {
    const dir = path.join(this.roomsDir, slug)
    fs.mkdirSync(dir, { recursive: true })
    writeJsonAtomic(path.join(dir, 'room.json'), {
      name: info.name,
      permanent: info.permanent !== false,
      createdAt: info.createdAt || new Date().toISOString(),
      note: info.note || '',
      owner: info.owner || '',
      lastCleared: info.lastCleared || null,
    })
    return dir
  }

  slugs() {
    try {
      return fs.readdirSync(this.roomsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch {
      return []
    }
  }

  #assertSlug(slug) {
    const clean = String(slug ?? '')
    if (!this.slugs().includes(clean)) {
      const error = new Error('That room is not here')
      error.statusCode = 404
      throw error
    }
    return clean
  }

  resolveSlug(slug) {
    const clean = String(slug ?? '').trim()
    if (clean && this.slugs().includes(clean)) return clean
    const slugs = this.slugs()
    if (!slugs.length) {
      this.#ensureDefaultRoom()
      return DEFAULT_ROOM
    }
    return slugs.includes(DEFAULT_ROOM) ? DEFAULT_ROOM : slugs.sort()[0]
  }

  store(slug) {
    const clean = this.resolveSlug(slug)
    if (!this.stores.has(clean)) this.stores.set(clean, new Store(path.join(this.roomsDir, clean)))
    return this.stores.get(clean)
  }

  // A private file shelf for one direct-message pair. It lives under Hub, never
  // in a room, so no room list, activity feed or runner can reach it. The folder
  // name is built from the two names so that two different pairs can never land
  // in the same folder: each name is percent-encoded (which cannot contain '&')
  // and joined with '&', a character valid in a folder name.
  dmDir(a, b) {
    const key = Hub.threadKey(a, b)
    const folder = key.split('||').map((part) => encodeURIComponent(part)).join('&')
    return path.join(this.dmFilesDir, folder)
  }

  dmStore(a, b) {
    const key = Hub.threadKey(a, b)
    if (!this.dmStores.has(key)) this.dmStores.set(key, new Store(this.dmDir(a, b)))
    return this.dmStores.get(key)
  }

  rooms() {
    return this.slugs()
      .map((slug) => {
        const info = readJson(this.#roomFile(slug), {})
        const stats = this.store(slug).stats()
        return {
          slug,
          name: info.name || slug,
          permanent: info.permanent !== false,
          createdAt: info.createdAt || null,
          note: info.note || '',
          owner: info.owner || '',
          lastCleared: info.lastCleared || null,
          ...stats,
        }
      })
      .sort((a, b) => Number(b.permanent) - Number(a.permanent) || a.name.localeCompare(b.name))
  }

  createRoom({ name, permanent = true, note = '', by = '' }) {
    const clean = sanitizeName(name || '').slice(0, 40)
    if (!clean || clean.toLowerCase() === 'untitled') throw new Error('Give the room a name')
    const taken = (candidate) => this.slugs().some((slug) => slug.toLowerCase() === candidate.toLowerCase())
    let slug = clean
    let suffix = 2
    while (taken(slug)) {
      slug = `${clean} ${suffix}`
      suffix += 1
    }
    this.#writeRoom(slug, { name: clean, permanent: permanent !== false, note, owner: by })
    this.stores.delete(slug)
    this.store(slug)
    this.appendActivitySystem(slug, `${clean} opened`)
    return this.rooms().find((room) => room.slug === slug)
  }

  owner(slug) {
    return readJson(this.#roomFile(this.#assertSlug(slug)), {}).owner || ''
  }

  // The person who made a room announces to it. Rooms that existed before
  // announcements were possible have no owner, so the first person to say so
  // takes it - and after that only a hand-over can move it on.
  claimRoom({ slug, by }) {
    const clean = this.#assertSlug(slug)
    if (!by) throw new Error('Say who you are first')
    const info = readJson(this.#roomFile(clean), {})
    const current = info.owner || ''
    if (current && current !== by) {
      const error = new Error(`${current} runs this room`)
      error.statusCode = 409
      error.owner = current
      throw error
    }
    this.#writeRoom(clean, { ...info, owner: by })
    this.appendActivitySystem(clean, `${by} is now in charge of the room`)
    return { slug: clean, owner: by }
  }

  handoverRoom({ slug, by, to }) {
    const clean = this.#assertSlug(slug)
    const info = readJson(this.#roomFile(clean), {})
    if ((info.owner || '') !== by) {
      const error = new Error('Only the person who runs a room can hand it over')
      error.statusCode = 403
      throw error
    }
    const wanted = String(to ?? '').trim()
    if (!wanted) throw new Error('Who should run it instead?')
    const next = sanitizeName(wanted).slice(0, 32)
    this.#writeRoom(clean, { ...info, owner: next })
    this.appendActivitySystem(clean, `${by} handed the room to ${next}`)
    return { slug: clean, owner: next }
  }

  removeRoom(slug) {
    const clean = this.#assertSlug(slug)
    if (this.slugs().length <= 1) throw new Error('Keep at least one room')
    fs.mkdirSync(this.retiredDir, { recursive: true })
    const base = `${clean}-${new Date().toISOString().slice(0, 10)}`
    let target = path.join(this.retiredDir, base)
    let suffix = 2
    while (fs.existsSync(target)) {
      target = path.join(this.retiredDir, `${base} ${suffix}`)
      suffix += 1
    }
    fs.renameSync(path.join(this.roomsDir, clean), target)
    this.stores.delete(clean)
    return { retiredTo: target }
  }

  // A scratch room still starts empty, but what was in it moves to Cleared
  // scratch instead of being erased, so closing the window by mistake loses nothing.
  #clearTemporaryRooms() {
    for (const room of this.rooms()) {
      if (room.permanent) continue
      const dir = path.join(this.roomsDir, room.slug)
      const held = this.store(room.slug)
      const files = held.entries().length
      const messages = held.messageLog.filter((message) => message.text).length
      this.stores.delete(room.slug)
      if (files || messages) {
        const folder = this.#setAside(room.slug, dir)
        if (folder) {
          const info = readJson(this.#roomFile(room.slug), {})
          this.#writeRoom(room.slug, { ...info, lastCleared: { at: new Date().toISOString(), folder, files, messages } })
        }
      } else {
        fs.rmSync(path.join(dir, 'Library'), { recursive: true, force: true })
        fs.rmSync(path.join(dir, 'state'), { recursive: true, force: true })
      }
      this.store(room.slug)
    }
  }

  #setAside(slug, dir) {
    const base = `${slug} ${localStamp()}`
    let target = path.join(this.clearedDir, base)
    let suffix = 2
    while (fs.existsSync(target)) {
      target = path.join(this.clearedDir, `${base} ${suffix}`)
      suffix += 1
    }
    try {
      fs.mkdirSync(target, { recursive: true })
      for (const part of ['Library', 'state']) {
        const from = path.join(dir, part)
        if (fs.existsSync(from)) fs.renameSync(from, path.join(target, part))
      }
    } catch {
      // A locked file keeps the room as it was this time rather than half-erasing it.
      return null
    }
    this.#pruneCleared(slug, path.basename(target))
    return path.basename(target)
  }

  #pruneCleared(slug, newest) {
    let found = []
    try {
      found = fs.readdirSync(this.clearedDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${slug} `) && CLEARED_STAMP.test(entry.name.slice(slug.length + 1)))
        .map((entry) => ({ name: entry.name, at: fs.statSync(path.join(this.clearedDir, entry.name)).mtimeMs }))
    } catch {
      return
    }
    found.sort((a, b) => Number(b.name === newest) - Number(a.name === newest) || b.at - a.at)
    for (const { name } of found.slice(KEEP_CLEARED)) {
      fs.rmSync(path.join(this.clearedDir, name), { recursive: true, force: true })
    }
  }

  // Copies the files from before the last restart back in as ordinary saves, so
  // anything changed since keeps its own History instead of being overwritten.
  async bringBack({ slug, by = 'unknown', pc = '' }) {
    const clean = this.#assertSlug(slug)
    const info = readJson(this.#roomFile(clean), {})
    const folder = info.lastCleared?.folder || ''
    const source = path.join(this.clearedDir, folder)
    if (!folder || path.dirname(source) !== this.clearedDir || !fs.existsSync(source)) {
      const error = new Error('Nothing was saved from this room at the last restart')
      error.statusCode = 404
      throw error
    }
    const store = this.store(clean)
    let files = 0
    for (const category of CATEGORIES) {
      const shelf = path.join(source, 'Library', category)
      let names = []
      try {
        names = fs.readdirSync(shelf, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name)
      } catch {
        continue
      }
      for (const name of names) {
        const tmp = path.join(store.tmpDir, `back-${Date.now()}-${files}`)
        fs.copyFileSync(path.join(shelf, name), tmp)
        await store.saveUpload({ key: `${category}/${name}`, tmpPath: tmp, by, pc, note: 'Brought back after a restart' })
        files += 1
      }
    }
    this.#writeRoom(clean, { ...info, lastCleared: { ...info.lastCleared, broughtBackAt: new Date().toISOString(), broughtBackBy: by } })
    this.appendActivitySystem(clean, `${by} brought back ${files} file${files === 1 ? '' : 's'} from before the restart`)
    return { slug: clean, files }
  }

  touchUser(name, pc) {
    const clean = sanitizeName(name || 'someone').slice(0, 32)
    const existing = this.userList[clean] || { name: clean, createdAt: new Date().toISOString(), computers: [] }
    const user = {
      ...existing,
      name: clean,
      color: existing.color || colorFor(clean),
      initials: existing.initials || initialsFor(clean),
      lastSeen: new Date().toISOString(),
      computers: [...new Set([...(existing.computers || []), pc].filter(Boolean))].slice(-4),
    }
    this.userList[clean] = user
    writeJsonAtomic(this.usersFile, this.userList)
    return user
  }

  users() {
    const now = Date.now()
    return Object.values(this.userList)
      .map((user) => ({ ...user, here: now - new Date(user.lastSeen).getTime() < 10 * 60_000 }))
      .sort((a, b) => Number(b.here) - Number(a.here) || a.name.localeCompare(b.name))
  }

  touchPeer(name, ip) {
    const pc = sanitizeName(name || 'computer').slice(0, 40)
    this.peerList[pc] = { name: pc, lastSeen: new Date().toISOString(), ip }
    writeJsonAtomic(this.peersFile, this.peerList)
    return pc
  }

  peers() {
    const now = Date.now()
    return Object.values(this.peerList)
      .map((peer) => ({ ...peer, online: now - new Date(peer.lastSeen).getTime() < 75_000 }))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name))
  }

  appendActivitySystem(slug, detail) {
    try {
      this.store(slug).appendActivity({ by: 'the domain', action: 'room', key: '', detail })
    } catch {}
  }
}
