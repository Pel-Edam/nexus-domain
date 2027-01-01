// Upload and download routes for room files. Kept in their own module so the
// main server file stays easier to read; each route needs the same shared
// pieces (send, broadcast, limits), so they arrive through one object.
import fs from 'node:fs'
import path from 'node:path'
import { sendFileWithRange } from './range.mjs'
import { normalizeKey, sanitizeName } from './store.mjs'

export function createUploadRoutes({ send, readBody, broadcast, FILE_TYPES, MAX_UPLOAD, MAX_CHUNK }) {
  async function serveUpload(req, res, url, hub, actor) {
    const room = hub.resolveSlug(url.searchParams.get('room'))
    const store = hub.store(room)
    const key = normalizeKey(url.searchParams.get('key') || '', url.searchParams.get('name'))
    const baseRev = url.searchParams.get('baseRev')
    const note = url.searchParams.get('note') || ''
    const stream = store.createUploadStream(sanitizeName(key.split('/')[1]))
    let received = 0
    let failed = false

    req.on('data', (chunk) => {
      received += chunk.length
      if (received > MAX_UPLOAD) {
        failed = true
        req.destroy()
        stream.destroy()
        fs.rmSync(stream.tmpPath, { force: true })
        if (!res.writableEnded) send(res, 413, { error: 'That file is larger than 2 GB' })
      }
    })
    req.on('error', () => {
      if (!res.writableEnded) send(res, 400, { error: 'The upload stopped before it finished' })
    })

    req.pipe(stream)
    stream.on('finish', async () => {
      if (failed || res.writableEnded) return
      try {
        const result = await store.saveUpload({
          key,
          tmpPath: stream.tmpPath,
          by: actor.name,
          pc: actor.pc,
          baseRev: baseRev === null || baseRev === '' ? null : Number(baseRev),
          note,
        })
        broadcast({
          type: 'file',
          room,
          action: result.unchanged ? 'same' : 'save',
          key: result.key,
          by: actor.name,
          pc: actor.pc,
          rev: result.rev,
          conflict: result.conflict || null,
        }, hub)
        send(res, 200, { ok: true, room, ...result })
      } catch (error) {
        fs.rmSync(stream.tmpPath, { force: true })
        send(res, error.statusCode || 500, { error: error.message })
      }
    })
    stream.on('error', (error) => {
      if (!res.writableEnded) send(res, 500, { error: error.message })
    })
  }

  function serveDownload(req, res, url, hub) {
    const store = hub.store(hub.resolveSlug(url.searchParams.get('room')))
    const resolved = store.resolve(normalizeKey(url.searchParams.get('key') || ''))
    if (!fs.existsSync(resolved.file)) {
      send(res, 404, { error: 'That file is not here any more' })
      return
    }
    const inline = url.searchParams.get('open') === '1'
    const ext = path.extname(resolved.name).toLowerCase()
    const type = FILE_TYPES[ext] || 'application/octet-stream'
    const disposition = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(resolved.name)}`
    sendFileWithRange(req, res, resolved.file, type, disposition)
  }

  // Returns true when this module answered the request.
  async function handle(req, res, url, preBody, { hub, store, slug, actor }) {
    const pathname = url.pathname

    if (pathname === '/api/upload/start' && req.method === 'POST') {
      const size = Number(preBody.size)
      if (!Number.isSafeInteger(size) || size < 0) {
        send(res, 400, { error: 'The file size was not readable' })
        return true
      }
      if (size > MAX_UPLOAD) {
        send(res, 413, { error: 'That file is larger than 2 GB' })
        return true
      }
      const baseRev = preBody.baseRev === null || preBody.baseRev === undefined || preBody.baseRev === '' ? null : Number(preBody.baseRev)
      const started = store.startPart({
        key: normalizeKey(preBody.key || '', preBody.name),
        size,
        baseRev: Number.isFinite(baseRev) ? baseRev : null,
        note: preBody.note || '',
        resume: preBody.resume || '',
      })
      send(res, 200, { ok: true, room: slug, chunk: MAX_CHUNK / 2, ...started })
      return true
    }

    if (pathname === '/api/upload/chunk' && req.method === 'PUT') {
      const offset = Number(url.searchParams.get('offset'))
      if (!Number.isSafeInteger(offset) || offset < 0) {
        send(res, 400, { error: 'The piece position was not readable' })
        return true
      }
      const id = url.searchParams.get('id')
      store.partReceived(id)
      const bytes = await readBody(req, MAX_CHUNK)
      try {
        send(res, 200, { ok: true, ...store.appendPart(id, offset, bytes) })
      } catch (error) {
        send(res, error.statusCode || 500, { error: error.message, received: error.received })
      }
      return true
    }

    if (pathname === '/api/upload/finish' && req.method === 'POST') {
      let result
      try {
        result = await store.finishPart(preBody.id, { by: actor.name, pc: actor.pc })
      } catch (error) {
        send(res, error.statusCode || 500, { error: error.message, received: error.received })
        return true
      }
      if (!result.repeated) {
        broadcast({
          type: 'file',
          room: slug,
          action: result.unchanged ? 'same' : 'save',
          key: result.key,
          by: actor.name,
          pc: actor.pc,
          rev: result.rev,
          conflict: result.conflict || null,
        }, hub)
      }
      send(res, 200, { ok: true, room: slug, ...result })
      return true
    }

    if (pathname === '/api/file' && req.method === 'PUT') {
      await serveUpload(req, res, url, hub, actor)
      return true
    }

    if (pathname === '/api/file' && req.method === 'GET') {
      serveDownload(req, res, url, hub)
      return true
    }

    return false
  }

  return { handle }
}
