#!/usr/bin/env node
// Copy the program only into a clean transfer folder beside this one, ready to
// hand to someone else. Your domains, rooms, names and history stay here.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeTransfer, transferLeftovers, isTransferCopy } from './transfer.mjs'

const source = path.dirname(fileURLToPath(import.meta.url))
const target = process.argv[2] ? path.resolve(process.argv[2]) : path.join(source, '..', 'Nexus Domain - Transfer')

try {
  const result = makeTransfer(source, target)
  console.log(`\n  Transfer copy is ready: ${result.target}`)
  console.log(`  Copied ${result.copied.length} program files. No domains, rooms, logs or keys were copied.\n`)
} catch (error) {
  console.error(`\n  Could not make the transfer copy: ${error.message}\n`)
  process.exit(1)
}

if (isTransferCopy(source)) {
  const leftovers = transferLeftovers(source)
  if (leftovers.length) {
    console.log(`  Note: this program folder itself holds private data (${leftovers.join(', ')}). It was not copied.`)
  }
}
