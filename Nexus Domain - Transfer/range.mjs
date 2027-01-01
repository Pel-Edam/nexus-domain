// Send one file with HTTP Range support so a paused or dropped download can
// resume instead of starting again.
import fs from 'node:fs'

export function sendFileWithRange(req, res, file, type, disposition) {
  const size = fs.statSync(file).size
  const range = String(req.headers.range || '')
  const match = /^bytes=(\d+)-(\d*)$/.exec(range.trim())
  if (match) {
    const start = Number(match[1])
    const end = match[2] === '' ? size - 1 : Number(match[2])
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= size) {
      res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' })
      res.end()
      return
    }
    const last = Math.min(end, size - 1)
    const length = last - start + 1
    res.writeHead(206, {
      'Content-Type': type,
      'Content-Length': length,
      'Content-Range': `bytes ${start}-${last}/${size}`,
      'Accept-Ranges': 'bytes',
      'Content-Disposition': disposition,
      'Cache-Control': 'no-store',
    })
    fs.createReadStream(file, { start, end: last }).pipe(res)
    return
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': size,
    'Accept-Ranges': 'bytes',
    'Content-Disposition': disposition,
    'Cache-Control': 'no-store',
  })
  fs.createReadStream(file).pipe(res)
}
