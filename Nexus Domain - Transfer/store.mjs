import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const CATEGORIES = ['Documents', 'Spreadsheets', 'Presentations', 'Notes', 'Other']

const EXT_BY_CATEGORY = {
  Documents: ['doc', 'docx', 'odt', 'rtf', 'txt', 'pages', 'wpd'],
  Spreadsheets: ['xls', 'xlsx', 'ods', 'csv', 'numbers', 'tsv'],
  Presentations: ['ppt', 'pptx', 'odp', 'key'],
  Notes: ['md', 'markdown'],
}

const NOTE_SUFFIXES = new Set(['md', 'markdown', 'txt'])
const MAX_VERSIONS = 40
const MAX_ACTIVITY = 200
const MAX_MESSAGES = 300
const MAX_MESSAGE_TEXT = 600
const MAX_DELETED = 200
const PART_ID = /^[a-f0-9]{32}$/
const PART_HOURS = 24
const FINISHED_KEEP_MS = 10 * 60_000

export function extensionOf(name) {
  const ext = path.extname(String(name)).toLowerCase().replace(/^\./, '')
  return ext
}

export function categoryFor(name) {
  const ext = extensionOf(name)
  if (ext === 'md' || ext === 'markdown') return 'Notes'
  for (const category of CATEGORIES) {
    if (EXT_BY_CATEGORY[category]?.includes(ext)) return category
  }
  return 'Other'
}

export function isPlainTextName(name) {
  return NOTE_SUFFIXES.has(extensionOf(name)) || extensionOf(name) === ''
}

export function sanitizeName(name) {
  let clean = String(name ?? '')
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f<>:"|?*]/g, ' ')
    .replace(/^\.+/, '')
    .trim()
  if (!clean) clean = 'untitled'
  if (clean.length > 120) {
    const ext = extensionOf(clean)
    const stem = clean.slice(0, ext ? 120 - ext.length - 1 : 120)
    clean = ext ? `${stem}.${ext}` : stem
  }
  return clean
}

export function normalizeKey(key, fallbackName) {
  const raw = String(key ?? '').replace(/\\/g, '/')
  let category = null
  let name = raw
  const parts = raw.split('/').filter(Boolean)
  if (parts.length >= 2) {
    const head = parts[0]
    if (CATEGORIES.includes(head)) {
      category = head
      name = parts[parts.length - 1]
    }
  }
  if (!category) category = categoryFor(name || fallbackName || '')
  const safe = sanitizeName(name || fallbackName || '')
  const finalName = category === 'Notes' && !extensionOf(safe) ? `${safe}.md` : safe
  return `${category}/${finalName}`
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(file)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex').slice(0, 20)))
  })
}

function stamp() {
  return new Date().toISOString()
}

function slugKey(key) {
  return key.replace(/[^a-zA-Z0-9._-]+/g, '_')
}

const OUT_FOR_EDIT_HOURS = 12

// A copy handed to someone to change in Word or Excel. It clears the moment a
// new copy comes back, and stops showing after half a day so an abandoned
// edit cannot nag the room forever.
function editOut(record) {
  const out = record.outForEdit
  if (!out || !out.at) return null
  if (Date.now() - new Date(out.at).getTime() > OUT_FOR_EDIT_HOURS * 3600_000) return null
  return out
}

export class Store {
  constructor(root) {
    this.root = root
    this.libraryDir = path.join(root, 'Library')
    this.stateDir = path.join(root, 'state')
    this.versionsDir = path.join(this.stateDir, 'versions')
    this.tmpDir = path.join(this.stateDir, 'tmp')
    this.partsDir = path.join(this.stateDir, 'uploads')
    this.metaFile = path.join(this.stateDir, 'meta.json')
    this.activityFile = path.join(this.stateDir, 'activity.json')
    this.messagesFile = path.join(this.stateDir, 'messages.json')
    this.deletedFile = path.join(this.stateDir, 'deleted.json')
    this.finishedParts = new Map()
    this.finishingParts = new Map()

    for (const dir of [this.libraryDir, this.stateDir, this.versionsDir, this.tmpDir, this.partsDir]) {
      fs.mkdirSync(dir, { recursive: true })
    }
    for (const category of CATEGORIES) {
      fs.mkdirSync(path.join(this.libraryDir, category), { recursive: true })
    }

    this.meta = this.#readJson(this.metaFile, {})
    this.activityLog = this.#readJson(this.activityFile, [])
    this.messageLog = this.#readJson(this.messagesFile, [])
    this.deletedLog = this.#readJson(this.deletedFile, [])
    this.#pruneTmp()
    this.#pruneParts()
  }

  #readJson(file, fallback) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      return parsed ?? fallback
    } catch {
      return fallback
    }
  }

  #saveMeta() {
    writeJsonAtomic(this.metaFile, this.meta)
  }

  #pruneTmp() {
    try {
      for (const entry of fs.readdirSync(this.tmpDir)) {
        fs.rmSync(path.join(this.tmpDir, entry), { force: true })
      }
    } catch {}
  }

  resolve(key) {
    const normalized = normalizeKey(key)
    const [category, name] = normalized.split('/')
    const dir = path.resolve(this.libraryDir, category)
    const target = path.resolve(dir, name)
    if (path.dirname(target) !== dir) {
      const error = new Error('Unacceptable file location')
      error.statusCode = 400
      throw error
    }
    return { key: normalized, category, name, file: target }
  }

  createUploadStream(hint) {
    const safe = String(hint || 'upload').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40)
    const tmp = path.join(this.tmpDir, `${Date.now()}-${process.pid}-${safe}`)
    const stream = fs.createWriteStream(tmp)
    stream.tmpPath = tmp
    return stream
  }

  // A file sent in pieces. The partial copy survives a dropped connection and a
  // restart of the program, and is thrown away a day after its last piece.
  #partPaths(id) {
    if (!PART_ID.test(String(id || ''))) {
      const error = new Error('That upload is not here any more')
      error.statusCode = 404
      throw error
    }
    return { data: path.join(this.partsDir, `${id}.part`), info: path.join(this.partsDir, `${id}.json`) }
  }

  #pruneParts() {
    const cutoff = Date.now() - PART_HOURS * 3600_000
    let names = []
    try {
      names = fs.readdirSync(this.partsDir)
    } catch {
      return
    }
    for (const name of names) {
      const id = name.replace(/\.(part|json)$/, '')
      const info = path.join(this.partsDir, `${id}.json`)
      try {
        if (!fs.existsSync(info) || fs.statSync(info).mtimeMs < cutoff) fs.rmSync(path.join(this.partsDir, name), { force: true })
      } catch {}
    }
  }

  startPart({ key, size, baseRev = null, note = '', resume = '' }) {
    const resolved = this.resolve(key)
    this.#pruneParts()
    if (PART_ID.test(String(resume || ''))) {
      const paths = this.#partPaths(resume)
      const info = this.#readJson(paths.info, null)
      if (info && info.key === resolved.key && info.size === size && fs.existsSync(paths.data)) {
        return { id: resume, key: resolved.key, received: fs.statSync(paths.data).size }
      }
    }
    const id = crypto.randomBytes(16).toString('hex')
    const paths = this.#partPaths(id)
    fs.writeFileSync(paths.data, '')
    writeJsonAtomic(paths.info, { key: resolved.key, size, baseRev, note: String(note || '').slice(0, 200), startedAt: stamp() })
    return { id, key: resolved.key, received: 0 }
  }

  partReceived(id) {
    const paths = this.#partPaths(id)
    if (!fs.existsSync(paths.info) || !fs.existsSync(paths.data)) {
      const error = new Error('That upload is not here any more')
      error.statusCode = 404
      throw error
    }
    return { info: this.#readJson(paths.info, {}), received: fs.statSync(paths.data).size, paths }
  }

  // Reading the whole piece before writing keeps this synchronous, so a late
  // copy of a piece that was already resent can never land in the middle.
  appendPart(id, offset, bytes) {
    const { info, received, paths } = this.partReceived(id)
    if (offset !== received) {
      const error = new Error('That piece does not follow on')
      error.statusCode = 409
      error.received = received
      throw error
    }
    if (received + bytes.length > info.size) {
      const error = new Error('That is more than the file said it was')
      error.statusCode = 400
      throw error
    }
    fs.appendFileSync(paths.data, bytes)
    const now = new Date()
    fs.utimesSync(paths.info, now, now)
    return { received: received + bytes.length }
  }

  async finishPart(id, { by = 'unknown', pc = '' } = {}) {
    const done = this.finishedParts.get(id)
    if (done && Date.now() - done.at < FINISHED_KEEP_MS) return { ...done.result, repeated: true }
    if (this.finishingParts.has(id)) return this.finishingParts.get(id)
    const work = this.#finishPart(id, { by, pc })
    this.finishingParts.set(id, work)
    try {
      return await work
    } finally {
      this.finishingParts.delete(id)
    }
  }

  async #finishPart(id, { by, pc }) {
    const { info, received, paths } = this.partReceived(id)
    if (received !== info.size) {
      const error = new Error('Some of the file has not arrived yet')
      error.statusCode = 409
      error.received = received
      throw error
    }
    const tmp = path.join(this.tmpDir, `part-${id}`)
    fs.renameSync(paths.data, tmp)
    let result
    try {
      result = await this.saveUpload({ key: info.key, tmpPath: tmp, by, pc, baseRev: info.baseRev, note: info.note })
    } catch (error) {
      if (fs.existsSync(tmp)) fs.renameSync(tmp, paths.data)
      throw error
    }
    fs.rmSync(paths.info, { force: true })
    for (const [old, entry] of this.finishedParts) {
      if (Date.now() - entry.at >= FINISHED_KEEP_MS) this.finishedParts.delete(old)
    }
    this.finishedParts.set(id, { at: Date.now(), result })
    return result
  }

  // Half-sent files still waiting for the rest of their pieces. The host can
  // list them and cancel one that nobody is going to finish.
  listParts() {
    this.#pruneParts()
    let names = []
    try {
      names = fs.readdirSync(this.partsDir)
    } catch {
      return []
    }
    const out = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -5)
      if (!PART_ID.test(id)) continue
      const info = this.#readJson(path.join(this.partsDir, name), null)
      const data = path.join(this.partsDir, `${id}.part`)
      if (!info || !fs.existsSync(data)) continue
      out.push({
        id,
        key: info.key || '',
        size: Number(info.size) || 0,
        received: fs.statSync(data).size,
        startedAt: info.startedAt || '',
      })
    }
    return out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
  }

  cancelPart(id) {
    if (!PART_ID.test(String(id || ''))) return false
    const paths = this.#partPaths(id)
    const existed = fs.existsSync(paths.info) || fs.existsSync(paths.data)
    fs.rmSync(paths.data, { force: true })
    fs.rmSync(paths.info, { force: true })
    return existed
  }

  // A private direct-message file finishes as a plain blob named after its
  // upload id, not as a room file: each send is its own attachment, so taking
  // one back never touches another, and a message always downloads exactly the
  // copy that was sent. No versions, no activity, no room shelf.
  #blobPath(id) {
    if (!PART_ID.test(String(id || ''))) {
      const error = new Error('That file is not here any more')
      error.statusCode = 404
      throw error
    }
    return path.join(this.root, 'Files', id)
  }

  blobFile(id) {
    return this.#blobPath(id)
  }

  removeBlob(id) {
    fs.rmSync(this.#blobPath(id), { force: true })
  }

  async finishPartBlob(id) {
    const done = this.finishedParts.get(id)
    if (done && Date.now() - done.at < FINISHED_KEEP_MS) return { ...done.result, repeated: true }
    if (this.finishingParts.has(id)) return this.finishingParts.get(id)
    const work = this.#finishPartBlob(id)
    this.finishingParts.set(id, work)
    try {
      return await work
    } finally {
      this.finishingParts.delete(id)
    }
  }

  async #finishPartBlob(id) {
    const { info, received, paths } = this.partReceived(id)
    if (received !== info.size) {
      const error = new Error('Some of the file has not arrived yet')
      error.statusCode = 409
      error.received = received
      throw error
    }
    const target = this.#blobPath(id)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.renameSync(paths.data, target)
    fs.rmSync(paths.info, { force: true })
    const name = info.key.split('/').pop()
    const result = { id, name, size: info.size }
    for (const [old, entry] of this.finishedParts) {
      if (Date.now() - entry.at >= FINISHED_KEEP_MS) this.finishedParts.delete(old)
    }
    this.finishedParts.set(id, { at: Date.now(), result })
    return result
  }

  entries() {
    const files = []
    for (const category of CATEGORIES) {
      const dir = path.join(this.libraryDir, category)
      let names = []
      try {
        names = fs.readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name)
      } catch {
        continue
      }
      for (const name of names) {
        const key = `${category}/${name}`
        const record = this.meta[key] || {}
        const stat = fs.statSync(path.join(dir, name))
        files.push({
          key,
          name,
          category,
          size: record.size ?? stat.size,
          hash: record.hash ?? null,
          rev: record.rev ?? 1,
          updatedAt: record.updatedAt ?? stat.mtime.toISOString(),
          updatedBy: record.updatedBy ?? 'unknown',
          updatedPc: record.updatedPc ?? '',
          text: category === 'Notes' || isPlainTextName(name),
          versionCount: (record.versions || []).length,
          lastConflict: record.lastConflict ?? null,
          outForEdit: editOut(record),
        })
      }
    }
    files.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.key.localeCompare(b.key)))
    return files
  }

  state() {
    const files = this.entries()
    return {
      files,
      activity: this.activityLog,
      messages: this.recentMessages(),
      editing: this.editingBadges(),
      counts: CATEGORIES.map((category) => ({
        category,
        total: files.filter((file) => file.category === category).length,
      })),
    }
  }

  stats() {
    const files = this.entries()
    return {
      files: files.length,
      bytes: files.reduce((total, file) => total + (file.size || 0), 0),
      people: [...new Set(files.map((file) => file.updatedBy).filter((name) => name && name !== 'unknown'))],
    }
  }

  #versionDir(key) {
    return path.join(this.versionsDir, slugKey(key))
  }

  #archiveCurrent(resolved, entry) {
    if (!entry?.hash) return null
    const dir = this.#versionDir(resolved.key)
    fs.mkdirSync(dir, { recursive: true })
    const ext = extensionOf(resolved.name)
    const file = `${String(entry.rev).padStart(5, '0')}-${entry.updatedAt.replace(/[:.]/g, '-')}${ext ? `.${ext}` : ''}`
    const target = path.join(dir, file)
    fs.copyFileSync(resolved.file, target)
    return {
      id: `${entry.rev}-${entry.hash}`,
      rev: entry.rev,
      at: entry.updatedAt,
      by: entry.updatedBy,
      size: entry.size,
      hash: entry.hash,
      file,
    }
  }

  #record(resolved, versions, { by, pc, hash, size }, conflictNote) {
    const previousRev = this.meta[resolved.key]?.rev ?? 0
    const highestArchived = versions.reduce((highest, version) => Math.max(highest, version.rev ?? 0), 0)
    const nextRev = Math.max(previousRev, highestArchived) + 1
    const entry = {
      rev: nextRev,
      hash,
      size,
      updatedAt: stamp(),
      updatedBy: by || 'unknown',
      updatedPc: pc || '',
      versions,
      lastConflict: conflictNote || null,
    }
    this.meta[resolved.key] = entry
    return entry
  }

  async saveUpload({ key, tmpPath, by = 'unknown', pc = '', baseRev = null, note = '' }) {
    const resolved = this.resolve(key)
    if (!fs.existsSync(tmpPath)) {
      const error = new Error('Upload is missing')
      error.statusCode = 400
      throw error
    }
    const hash = await hashFile(tmpPath)
    const size = fs.statSync(tmpPath).size
    const previous = this.meta[resolved.key]
    const versions = [...(previous?.versions || [])]

    if (previous && previous.hash === hash) {
      fs.rmSync(tmpPath, { force: true })
      previous.outForEdit = null
      this.#saveMeta()
      this.appendActivity({ by, pc, action: 'same', key: resolved.key, detail: 'Already up to date' })
      return { key: resolved.key, unchanged: true, rev: previous.rev }
    }

    let conflictNote = null
    if (previous && baseRev !== null && baseRev !== undefined && previous.rev !== baseRev) {
      conflictNote = { at: stamp(), by, baseRev, serverRev: previous.rev, note }
    }

    const existed = fs.existsSync(resolved.file)
    if (existed) {
      const archived = this.#archiveCurrent(resolved, previous || {
        rev: 0,
        hash: `disk-${hashFileSync(resolved.file)}`,
        updatedAt: fs.statSync(resolved.file).mtime.toISOString(),
        updatedBy: 'previous owner',
        size: fs.statSync(resolved.file).size,
      })
      if (archived) versions.push(archived)
    }

    if (versions.length > MAX_VERSIONS) {
      const dropped = versions.splice(0, versions.length - MAX_VERSIONS)
      for (const droppedVersion of dropped) {
        fs.rmSync(path.join(this.#versionDir(resolved.key), droppedVersion.file), { force: true })
      }
    }

    const dir = path.dirname(resolved.file)
    fs.mkdirSync(dir, { recursive: true })
    fs.renameSync(tmpPath, resolved.file)
    const entry = this.#record(resolved, versions, { by, pc, hash, size }, conflictNote)
    this.#saveMeta()

    this.appendActivity({
      by,
      pc,
      action: existed ? (conflictNote ? 'conflict' : 'update') : 'add',
      key: resolved.key,
      detail: conflictNote ? `Overlapped a copy from ${previous.updatedBy}` : note,
    })

    return { key: resolved.key, rev: entry.rev, conflict: conflictNote, size, hash }
  }

  versionList(key) {
    const resolved = this.resolve(key)
    const entry = this.meta[resolved.key]
    const versions = [...(entry?.versions || [])].reverse()
    return {
      key: resolved.key,
      current: entry ? { rev: entry.rev, at: entry.updatedAt, by: entry.updatedBy, size: entry.size, hash: entry.hash } : null,
      versions,
      deleted: Boolean(entry?.deleted),
    }
  }

  versionBlob(key, versionId) {
    const resolved = this.resolve(key)
    const entry = this.meta[resolved.key]
    const chosen = (entry?.versions || []).find((version) => version.id === versionId)
    if (!chosen) return null
    const dir = this.#versionDir(resolved.key)
    const file = path.join(dir, sanitizeName(chosen.file))
    if (path.dirname(file) !== dir || !fs.existsSync(file)) return null
    return { file, version: chosen, name: resolved.name }
  }

  async restore({ key, versionId, by = 'unknown', pc = '' }) {
    const resolved = this.resolve(key)
    const entry = this.meta[resolved.key]
    if (!entry) throw new Error('No history for this file')
    const chosen = (entry.versions || []).find((version) => version.id === versionId)
    if (!chosen) throw new Error('That version is no longer stored')
    const blob = path.join(this.#versionDir(resolved.key), sanitizeName(chosen.file))
    if (path.dirname(blob) !== this.#versionDir(resolved.key)) throw new Error('Bad version location')
    if (!fs.existsSync(blob)) throw new Error('The stored copy is missing')

    const versions = [...(entry.versions || [])]
    if (fs.existsSync(resolved.file)) {
      const archived = this.#archiveCurrent(resolved, entry)
      if (archived) versions.push(archived)
    }
    const tmp = path.join(this.tmpDir, `restore-${Date.now()}`)
    fs.copyFileSync(blob, tmp)
    fs.renameSync(tmp, resolved.file)
    const hash = await hashFile(resolved.file)
    const size = fs.statSync(resolved.file).size
    const record = this.#record(resolved, versions, { by, pc, hash, size }, null)
    delete entry.deleted
    this.#saveMeta()
    this.appendActivity({ by, pc, action: 'restore', key: resolved.key, detail: `Back to rev ${chosen.rev}` })
    return { key: resolved.key, rev: record.rev }
  }

  async remove({ key, by = 'unknown', pc = '' }) {
    const resolved = this.resolve(key)
    const entry = this.meta[resolved.key]
    if (fs.existsSync(resolved.file)) {
      const versions = [...(entry?.versions || [])]
      const archived = this.#archiveCurrent(resolved, entry || {
        rev: 0,
        hash: `disk-${hashFileSync(resolved.file)}`,
        updatedAt: fs.statSync(resolved.file).mtime.toISOString(),
        updatedBy: 'previous owner',
        size: fs.statSync(resolved.file).size,
      })
      if (archived) versions.push(archived)
      this.meta[resolved.key] = { ...(entry || { versions: [] }), versions, deleted: true, removedAt: stamp(), removedBy: by }
      fs.rmSync(resolved.file)
      this.#saveMeta()
      this.appendActivity({ by, pc, action: 'delete', key: resolved.key, detail: 'Kept a copy in history' })
    }
    return { key: resolved.key }
  }

  // The recycle bin: every deleted file, newest first, with the copy that
  // remove() kept in history ready to come back.
  listDeleted() {
    const out = []
    for (const [key, entry] of Object.entries(this.meta)) {
      if (!entry || !entry.deleted || !entry.removedAt) continue
      out.push({
        key,
        removedAt: entry.removedAt,
        removedBy: entry.removedBy || '',
        latest: entry.versions && entry.versions.length ? entry.versions[entry.versions.length - 1].id : null,
      })
    }
    return out
  }

  async restoreDeleted({ key, by = 'unknown', pc = '' }) {
    const resolved = this.resolve(key)
    const entry = this.meta[resolved.key]
    if (!entry || !entry.deleted) throw new Error('That file is not waiting to come back')
    const latest = entry.versions && entry.versions[entry.versions.length - 1]
    if (!latest) throw new Error('That file has no stored copy to bring back')
    return this.restore({ key, versionId: latest.id, by, pc })
  }

  // Two weeks after the delete, the waiting copy and its history go for good.
  pruneDeleted(days = 14) {
    const cutoff = Date.now() - days * 86400000
    let pruned = 0
    for (const [key, entry] of Object.entries(this.meta)) {
      if (!entry || !entry.deleted || !entry.removedAt) continue
      if (Date.parse(entry.removedAt) > cutoff) continue
      try { fs.rmSync(this.#versionDir(key), { recursive: true, force: true }) } catch {}
      delete this.meta[key]
      pruned += 1
    }
    if (pruned) this.#saveMeta()
    return pruned
  }

  async move({ key, category, name, by = 'unknown', pc = '' }) {
    const from = this.resolve(key)
    const targetKey = normalizeKey(`${category}/${sanitizeName(name || from.name)}`)
    const to = this.resolve(targetKey)
    if (!fs.existsSync(from.file)) throw new Error('That file is not here any more')
    if (from.key !== to.key) {
      const versions = [...(this.meta[from.key]?.versions || [])]
      const archived = this.#archiveCurrent(from, this.meta[from.key])
      if (archived) versions.push(archived)
      if (fs.existsSync(to.file)) {
        const targetArchive = this.#archiveCurrent(to, this.meta[to.key])
        if (targetArchive) versions.push(targetArchive)
      }
      fs.mkdirSync(path.dirname(to.file), { recursive: true })
      fs.copyFileSync(from.file, to.file)
      fs.rmSync(from.file)
      const hash = await hashFile(to.file)
      const size = fs.statSync(to.file).size
      this.#record(to, versions, { by, pc, hash, size }, null)
      delete this.meta[from.key]
      this.#saveMeta()
      this.appendActivity({ by, pc, action: 'move', key: to.key, detail: `Was ${from.key}` })
    }
    return { key: to.key }
  }

  readNote(key) {
    const resolved = this.resolve(key)
    const entry = this.meta[resolved.key]
    if (!fs.existsSync(resolved.file)) throw new Error('That note is not here')
    return {
      key: resolved.key,
      text: fs.readFileSync(resolved.file, 'utf8'),
      rev: entry?.rev ?? 1,
      updatedAt: entry?.updatedAt ?? fs.statSync(resolved.file).mtime.toISOString(),
      updatedBy: entry?.updatedBy ?? 'unknown',
      updatedPc: entry?.updatedPc ?? '',
    }
  }

  async createNote({ name, by = 'unknown', pc = '' }) {
    const safe = sanitizeName(name || 'New note')
    const key = normalizeKey(`Notes/${extensionOf(safe) ? safe : `${safe}.md`}`)
    const resolved = this.resolve(key)
    if (fs.existsSync(resolved.file)) return { key: resolved.key, exists: true }
    const tmp = path.join(this.tmpDir, `note-${Date.now()}`)
    fs.writeFileSync(tmp, `# ${safe.replace(/\.[^.]+$/, '')}\n\n`)
    return this.saveUpload({ key, tmpPath: tmp, by, pc })
  }

  async writeNote({ key, text, baseRev, by = 'unknown', pc = '' }) {
    const resolved = this.resolve(key)
    const entry = this.meta[resolved.key]
    if (entry && baseRev !== null && baseRev !== undefined && entry.rev !== baseRev) {
      return {
        conflict: true,
        key: resolved.key,
        serverRev: entry.rev,
        serverText: fs.existsSync(resolved.file) ? fs.readFileSync(resolved.file, 'utf8') : '',
        serverBy: entry.updatedBy,
        serverAt: entry.updatedAt,
      }
    }
    const tmp = path.join(this.tmpDir, `note-save-${Date.now()}`)
    fs.writeFileSync(tmp, String(text ?? ''), 'utf8')
    return this.saveUpload({ key: resolved.key, tmpPath: tmp, by, pc, baseRev })
  }

  markEditing(key, pc) {
    this.editingMap = this.editingMap || {}
    this.editingMap[key] = { pc, at: Date.now() }
  }

  editingBadges() {
    this.editingMap = this.editingMap || {}
    const now = Date.now()
    return Object.entries(this.editingMap)
      .filter(([, info]) => now - info.at < 90_000)
      .map(([key, info]) => ({ key, pc: info.pc }))
  }

  markOutForEdit({ key, by, pc, app = '' }) {
    const resolved = this.resolve(key)
    const record = this.meta[resolved.key]
    if (!record) {
      const error = new Error('That file is not here')
      error.statusCode = 404
      throw error
    }
    record.outForEdit = { by: by || 'unknown', pc: pc || '', app: String(app || '').slice(0, 24), at: stamp() }
    this.#saveMeta()
    this.appendActivity({ by, pc, action: 'open', key: resolved.key, detail: record.outForEdit.app ? `in ${record.outForEdit.app}` : '' })
    return { key: resolved.key, outForEdit: record.outForEdit }
  }

  endOutForEdit({ key, by }) {
    const resolved = this.resolve(key)
    const record = this.meta[resolved.key]
    if (!record?.outForEdit) return { key: resolved.key, cleared: false }
    if (by && record.outForEdit.by !== by) return { key: resolved.key, cleared: false, heldBy: record.outForEdit.by }
    record.outForEdit = null
    this.#saveMeta()
    return { key: resolved.key, cleared: true }
  }

  appendActivity({ by, pc, action, key, detail }) {
    this.activityLog.unshift({ at: stamp(), by: by || 'unknown', pc: pc || '', action, key, detail: detail || '' })
    if (this.activityLog.length > MAX_ACTIVITY) this.activityLog.length = MAX_ACTIVITY
    writeJsonAtomic(this.activityFile, this.activityLog)
  }

  // Chat lines and room-wide announcements, oldest first. Every one carries a
  // number, so a computer that was switched off can ask for everything after
  // the last number it saw instead of needing anyone to be logged in.
  postMessage({ by, pc, kind = 'chat', text }) {
    const clean = String(text || '').replace(/\s+$/, '').slice(0, MAX_MESSAGE_TEXT)
    if (!clean.trim()) {
      const error = new Error('There is nothing to send')
      error.statusCode = 400
      throw error
    }
    const last = this.messageLog[this.messageLog.length - 1]
    const message = {
      id: (last?.id || 0) + 1,
      at: stamp(),
      by: by || 'unknown',
      pc: pc || '',
      kind: kind === 'announce' ? 'announce' : 'chat',
      text: clean,
    }
    this.messageLog.push(message)
    if (this.messageLog.length > MAX_MESSAGES) this.messageLog.splice(0, this.messageLog.length - MAX_MESSAGES)
    writeJsonAtomic(this.messagesFile, this.messageLog)
    return message
  }

  messagesSince(since = 0) {
    const after = Number(since) || 0
    return this.messageLog.filter((message) => message.id > after)
  }

  recentMessages({ limit = 60 } = {}) {
    return this.messageLog.slice(-limit)
  }

  // Taking your own words back out of the room. Everyone still sees that a
  // line stood there, because a message vanishing without a trace would move
  // the conversation under people's feet - but the words themselves leave the
  // list. The room's own copy goes to deleted.json, which only the person
  // running that room can open.
  removeMessage({ id, by = 'unknown' }) {
    const wanted = Number(id)
    const message = this.messageLog.find((entry) => entry.id === wanted)
    if (!message) {
      const error = new Error('That message is not here any more')
      error.statusCode = 404
      throw error
    }
    if (message.by !== by) {
      const error = new Error('Only the person who said it can take it away')
      error.statusCode = 403
      throw error
    }
    const original = { ...message }
    message.text = ''
    message.deleted = { at: stamp(), by }
    this.deletedLog.unshift({
      id: original.id,
      at: original.at,
      by: original.by,
      pc: original.pc || '',
      kind: original.kind || 'chat',
      text: original.text,
      deletedAt: message.deleted.at,
      deletedBy: message.deleted.by,
    })
    if (this.deletedLog.length > MAX_DELETED) this.deletedLog.length = MAX_DELETED
    writeJsonAtomic(this.messagesFile, this.messageLog)
    writeJsonAtomic(this.deletedFile, this.deletedLog)
    return { message, taken: original }
  }

  deletedMessages() {
    return [...this.deletedLog]
  }
}

function hashFileSync(file) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  const buffer = Buffer.alloc(1024 * 1024)
  try {
    let read = fs.readSync(fd, buffer, 0, buffer.length, null)
    while (read > 0) {
      hash.update(buffer.subarray(0, read))
      read = fs.readSync(fd, buffer, 0, buffer.length, null)
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex').slice(0, 20)
}
