// Pure page helpers shared by app.js and the page-view modules. No page state
// and no network calls live here.

export const EXT_CAT = {
  doc: 'Documents', docx: 'Documents', odt: 'Documents', rtf: 'Documents', txt: 'Documents', pages: 'Documents', wpd: 'Documents',
  xls: 'Spreadsheets', xlsx: 'Spreadsheets', ods: 'Spreadsheets', csv: 'Spreadsheets', numbers: 'Spreadsheets', tsv: 'Spreadsheets',
  ppt: 'Presentations', pptx: 'Presentations', odp: 'Presentations', key: 'Presentations',
  md: 'Notes', markdown: 'Notes',
}

const PALETTE = ['#5ee0b8', '#4aa8ff', '#ffb454', '#f472b6', '#a78bfa', '#34d399', '#f87171', '#facc15', '#38bdf8', '#c084fc']

export function el(tag, attrs = {}, kids = []) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v
    else if (k === 'text') node.textContent = v
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v)
    else node.setAttribute(k, v)
  }
  for (const kid of [].concat(kids)) if (kid) node.append(kid)
  return node
}

export function colorFor(name) {
  let sum = 0
  for (const ch of String(name)) sum = (sum * 31 + ch.codePointAt(0)) >>> 0
  return PALETTE[sum % PALETTE.length]
}

export function initialsFor(name) {
  const parts = String(name).trim().split(/[\s._-]+/).filter(Boolean)
  if (!parts.length) return '?'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[1][0]).toUpperCase()
}

export function fmtBytes(n) {
  if (!Number.isFinite(n)) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

export function fmtWhen(iso) {
  const then = new Date(iso).getTime()
  if (!Number.isFinite(then)) return ''
  const mins = Math.round((Date.now() - then) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} min ago`
  const hours = Math.round(mins / 60)
  if (hours < 24) return `${hours} h ago`
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

export const fmtClock = (iso) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

export function extOf(name) {
  const dot = String(name).lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

export const categoryOf = (name) => EXT_CAT[extOf(name)] || 'Other'

export const short = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 90)
