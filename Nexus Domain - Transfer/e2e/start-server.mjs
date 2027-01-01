import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const root = path.join(process.cwd(), '.e2e-data')
fs.rmSync(root, { recursive: true, force: true })
fs.mkdirSync(path.join(root, 'Domains', 'Main', 'Hub'), { recursive: true })
fs.writeFileSync(
  path.join(root, 'Domains', 'Main', 'Hub', 'config.json'),
  JSON.stringify({ hubCode: '1234', name: 'Main' }, null, 2),
)

const child = spawn(process.execPath, ['server.mjs'], {
  cwd: process.cwd(),
  env: { ...process.env, NEXUS_DOMAIN_DATA: root, NEXUS_DOMAIN_PORT: '8642' },
  stdio: 'inherit',
})

const stop = () => { try { child.kill() } catch {} }
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.on('exit', stop)

child.on('exit', (code) => process.exit(code ?? 0))
