/**
 * Copy runtime non-TS assets next to the compiled server output.
 * server/.npmignore excludes src/, so anything the server reads at runtime
 * must live under server/dist/ (db.ts looks for dist/db/schema.sql first).
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const assets = [['server/src/db/schema.sql', 'server/dist/db/schema.sql']]

for (const [from, to] of assets) {
  const src = join(repo, from)
  const dst = join(repo, to)
  if (!existsSync(src)) {
    console.error(`missing runtime asset: ${from}`)
    process.exit(1)
  }
  mkdirSync(dirname(dst), { recursive: true })
  copyFileSync(src, dst)
}
console.log(`copied ${assets.length} runtime asset(s) into server/dist`)
