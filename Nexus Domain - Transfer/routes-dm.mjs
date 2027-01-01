// Direct-message routes. They live in the domain, not in a room, and only the
// two names in a thread can ever read, send, download or take back anything -
// the server checks the signed session, so a room or runner privilege adds nothing.
import fs from 'node:fs'
import path from 'node:path'
import { sendFileWithRange } from './range.mjs'
import { sanitizeName } from './store.mjs'

export function createDmRoutes({ send, readBody, sendToPeople, knownName, FILE_TYPES, MAX_UPLOAD, MAX_CHUNK }) {
  // Returns true when this module answered the request.
  async function handle(req, res, url, preBody, { hub, actor }) {
    const pathname = url.pathname

    if (pathname === '/api/dms' && req.method === 'GET') {
      send(res, 200, { ok: true, threads: hub.dmThreadsFor(actor.name) })
      return true
    }

    if (pathname === '/api/dm' && req.method === 'GET') {
      const other = sanitizeName(url.searchParams.get('with') || '')
      const thread = hub.dmThread(actor.name, other)
      if (actor.name.toLowerCase() === other.toLowerCase()) {
        send(res, 400, { ok: false, error: 'That is yourself' })
        return true
      }
      send(res, 200, { ok: true, with: other.toLowerCase(), messages: thread })
      return true
    }

    if (pathname === '/api/dm' && req.method === 'POST') {
      const other = sanitizeName(preBody.to || '')
      if (actor.name.toLowerCase() === other.toLowerCase()) {
        send(res, 400, { ok: false, error: 'That is yourself' })
        return true
      }
      const message = hub.postDm({ from: actor.name, to: other, pc: actor.pc, text: preBody.text })
      sendToPeople({ type: 'dm', message }, hub, [message.from, message.to])
      send(res, 200, { ok: true, message })
      return true
    }

    // A deleted direct message leaves no words behind for anybody to read.
    if (pathname === '/api/dm/delete' && req.method === 'POST') {
      const other = sanitizeName(preBody.with || '')
      const result = hub.removeDm({ name: actor.name, with: other, id: preBody.id })
      sendToPeople({ type: 'dm-delete', with: other.toLowerCase(), id: Number(preBody.id), by: actor.name }, hub, [result.gone.from, result.gone.to])
      send(res, 200, { ok: true, gone: result.gone.id })
      return true
    }

    // A file sent inside a direct message. It rides the same resumable pieces as
    // a room upload but lands on a private shelf keyed by the two names, so it
    // never joins a room list, an activity feed or anything the runner can read.
    if (pathname === '/api/dm/file/start' && req.method === 'POST') {
      const other = sanitizeName(preBody.to || '')
      if (actor.name.toLowerCase() === other.toLowerCase()) {
        send(res, 400, { ok: false, error: 'That is yourself' })
        return true
      }
      if (!String(preBody.name || '').trim()) {
        send(res, 400, { error: 'The file needs a name' })
        return true
      }
      const size = Number(preBody.size)
      if (!Number.isSafeInteger(size) || size <= 0) {
        send(res, 400, { error: 'That file has nothing in it' })
        return true
      }
      if (size > MAX_UPLOAD) {
        send(res, 413, { error: 'That file is larger than 2 GB' })
        return true
      }
      const started = hub.dmStore(actor.name, other).startPart({
        key: `Other/${sanitizeName(preBody.name)}`,
        size,
        resume: preBody.resume || '',
      })
      send(res, 200, { ok: true, chunk: MAX_CHUNK / 2, ...started })
      return true
    }

    if (pathname === '/api/dm/file/chunk' && req.method === 'PUT') {
      const other = sanitizeName(url.searchParams.get('with') || '')
      const offset = Number(url.searchParams.get('offset'))
      if (!Number.isSafeInteger(offset) || offset < 0) {
        send(res, 400, { error: 'The piece position was not readable' })
        return true
      }
      const shelf = hub.dmStore(actor.name, other)
      const id = url.searchParams.get('id')
      shelf.partReceived(id)
      const bytes = await readBody(req, MAX_CHUNK)
      try {
        send(res, 200, { ok: true, ...shelf.appendPart(id, offset, bytes) })
      } catch (error) {
        send(res, error.statusCode || 500, { error: error.message, received: error.received })
      }
      return true
    }

    if (pathname === '/api/dm/file/finish' && req.method === 'POST') {
      const other = sanitizeName(preBody.to || '')
      if (actor.name.toLowerCase() === other.toLowerCase()) {
        send(res, 400, { ok: false, error: 'That is yourself' })
        return true
      }
      const shelf = hub.dmStore(actor.name, other)
      let result
      try {
        result = await shelf.finishPartBlob(preBody.id)
      } catch (error) {
        send(res, error.statusCode || 500, { error: error.message, received: error.received })
        return true
      }
      let message
      if (result.repeated) {
        // A retried finish must not post the same attachment twice.
        message = hub.dmThread(actor.name, other).find((entry) => entry.file && entry.file.id === result.id)
        if (!message) {
          send(res, 404, { error: 'That file is not here any more' })
          return true
        }
      } else {
        message = hub.postDmFile({ from: actor.name, to: other, pc: actor.pc, file: result })
        sendToPeople({ type: 'dm', message }, hub, [message.from, message.to])
      }
      send(res, 200, { ok: true, message, file: { id: result.id, name: result.name, size: result.size } })
      return true
    }

    // Only a name in the pair can reach the shelf, and only a file that is an
    // actual message in their thread comes back out - the same door-code rule
    // as the words beside it, never a room or runner privilege.
    if (pathname === '/api/dm/file' && req.method === 'GET') {
      const name = knownName(req, actor)
      const other = sanitizeName(url.searchParams.get('with') || '')
      if (name.toLowerCase() === other.toLowerCase()) {
        send(res, 400, { error: 'That is yourself' })
        return true
      }
      const id = url.searchParams.get('id') || ''
      const message = hub.dmThread(name, other).find((entry) => entry.file && entry.file.id === id)
      const file = message ? hub.dmStore(name, other).blobFile(id) : ''
      if (!message || !fs.existsSync(file)) {
        send(res, 404, { error: 'That file is not here any more' })
        return true
      }
      const inline = url.searchParams.get('open') === '1'
      const ext = path.extname(message.file.name).toLowerCase()
      const type = FILE_TYPES[ext] || 'application/octet-stream'
      const disposition = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(message.file.name)}`
      sendFileWithRange(req, res, file, type, disposition)
      return true
    }

    return false
  }

  return { handle }
}
