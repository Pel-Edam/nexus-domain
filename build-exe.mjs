// Rebuild NexusDomain.exe from the program folder.
// Run: node build-exe.mjs
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const nodeMajor = Number(process.version.slice(1).split('.')[0])
if (nodeMajor < 24) {
  console.error('Node.js 24 or newer is required to build (this is ' + process.version + ').')
  process.exit(1)
}

const src = 'Nexus Domain - Transfer'
const outDir = 'sea-build'
fs.mkdirSync(outDir, { recursive: true })

const skipDirs = new Set(['Domains', 'Retired domains', 'Logs', 'Backups', 'Updates', 'node', '.git', 'sea-build'])
const skipFiles = new Set(['session.key', 'session-registry.json', 'last-backup.txt', 'settings.txt', 'TRANSFER-COPY.txt'])

const zipPath = path.join(outDir, 'assets.zip')
// remove old zip
try { fs.unlinkSync(zipPath) } catch {}
// use node:zlib? Use adm-zip? Not available. Use python? Simpler: call python.
// We'll build the zip with a small python invocation.
const py = `
import os, zipfile
src = ${JSON.stringify(src)}
out = ${JSON.stringify(zipPath)}
skip_dirs = ${JSON.stringify([...skipDirs])}
skip_files = ${JSON.stringify([...skipFiles])}
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d not in skip_dirs]
        for f in files:
            if f in skip_files: continue
            full = os.path.join(root, f)
            arc = os.path.relpath(full, src)
            z.write(full, arc)
print('zip ready')
`
fs.writeFileSync(path.join(outDir, 'makezip.py'), py)
execFileSync('python', [path.join(outDir, 'makezip.py')], { stdio: 'inherit' })

const cfg = {
  main: `${src}/server.mjs`,
  mainFormat: 'module',
  output: `${outDir}/NexusDomain.exe`,
  useVfs: true,
  vfsArchive: zipPath,
  disableExperimentalSEAWarning: true,
}
fs.writeFileSync(path.join(outDir, 'sea-config.json'), JSON.stringify(cfg, null, 2))

execFileSync('node', ['--build-sea', path.join(outDir, 'sea-config.json')], { stdio: 'inherit' })

// Node's base binary is signed; the SEA copy keeps a now-invalid certificate
// table entry, which makes signtool reject the file. Clear it.
const exeBuf = fs.readFileSync(path.join(outDir, 'NexusDomain.exe'))
const peOff = exeBuf.readUInt32LE(0x3C)
const certEntryOff = peOff + 4 + 20 + 112 + 4 * 8
exeBuf.writeUInt32LE(0, certEntryOff)
exeBuf.writeUInt32LE(0, certEntryOff + 4)
fs.writeFileSync(path.join(outDir, 'NexusDomain.exe'), exeBuf)

// clean up build helpers, keep only the exe
for (const f of ['assets.zip', 'sea-config.json', 'makezip.py']) {
  try { fs.unlinkSync(path.join(outDir, f)) } catch {}
}
console.log('Done: sea-build/NexusDomain.exe')