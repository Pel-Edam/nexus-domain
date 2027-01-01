// Building a clean transfer copy of the program. Only names on this list are
// ever copied; Domains, Logs, Backups, updates packs, session keys and settings
// are never on it, so a copy made here can be handed to someone else safely.
import fs from 'node:fs'
import path from 'node:path'

// Data folders and secret files that must never travel in a transfer copy.
export const DATA_DIRS = ['Domains', 'Retired domains', 'Logs', 'Backups', 'Updates', 'node']
export const SECRET_FILES = ['session.key', 'session-registry.json', 'last-backup.txt', 'settings.txt']
export const MARKER = 'TRANSFER-COPY.txt'

// Program files copied into a transfer folder. Tests travel with the program;
// anything missing from the source folder is skipped quietly.
export const PROGRAM_FILES = [
  'server.mjs', 'domains.mjs', 'hub.mjs', 'store.mjs', 'connection-info.mjs', 'qr.mjs',
  'backup.mjs', 'transfer.mjs', 'make-transfer.mjs', 'routes-upload.mjs', 'routes-dm.mjs', 'range.mjs',
  'app.js', 'ui-utils.mjs', 'ui-help.mjs', 'index.html', 'style.css', 'sw.js',
  'favicon.svg', 'icon.png', 'manifest.webmanifest', 'version.txt', 'package.json',
  'README.txt', 'Connect other computers.txt', 'settings example.txt',
  'Open Nexus Domain.cmd', 'Open Nexus Domain.command', 'Run on Mac.txt', 'Check.cmd', 'Start at login.cmd',
  'Stop starting.cmd', 'Keep it running.cmd', 'Go online.cmd', 'Update from pack.cmd',
  'Make transfer folder.cmd',
]

// Data or secrets that should not be sitting in a transfer folder.
export function transferLeftovers(dir) {
  const found = []
  for (const name of [...DATA_DIRS, ...SECRET_FILES]) {
    if (fs.existsSync(path.join(dir, name))) found.push(name)
  }
  return found
}

export function isTransferCopy(dir) {
  return fs.existsSync(path.join(dir, MARKER))
}

// Copy the program files from source into target. Refuses to overwrite the
// source folder itself, and removes nothing from either folder.
export function makeTransfer(source, target) {
  const from = path.resolve(source)
  const to = path.resolve(target)
  if (from === to) throw new Error('The transfer folder must be a different folder from the program folder')
  const already = transferLeftovers(to)
  if (already.length) {
    throw new Error(`The transfer folder already holds private data: ${already.join(', ')}. Move it out first.`)
  }
  fs.mkdirSync(to, { recursive: true })
  const names = new Set(PROGRAM_FILES)
  try {
    for (const name of fs.readdirSync(from)) if (name.endsWith('.test.mjs')) names.add(name)
  } catch {}
  const copied = []
  for (const name of names) {
    const src = path.join(from, name)
    let stat
    try {
      stat = fs.statSync(src)
    } catch {
      continue
    }
    if (!stat.isFile()) continue
    fs.copyFileSync(src, path.join(to, name))
    copied.push(name)
  }
  const markerText = [
    'This is a transfer copy of Nexus Domain: program files only.',
    'It must not hold Domains, Logs, Backups, session.key or session-registry.json.',
    'If you run Nexus Domain in this folder as a host, its work is kept here from now on.',
    '',
  ].join('\r\n')
  fs.writeFileSync(path.join(to, MARKER), markerText)
  return { target: to, copied }
}
