// npm 发布包冒烟测试（issue #5）：真实 npm pack 后核对 tarball 包含运行期必需资源。
// 背景：server/.npmignore 排除 src/，schema.sql 必须由 build:server 复制到 dist/db/。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('..', import.meta.url))
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

const REQUIRED_ENTRIES = [
  'package/package.json',
  'package/src/index.js',
  'package/client/bundle.js',
  'package/cordis.patch.yml',
  'package/server/dist/index.js',
  'package/server/dist/db/db.js',
  'package/server/dist/db/schema.sql',
  'package/server/vendored-conf/app.ini',
  'package/server/public/img/avatar_default.png',
]

let packDir
let tarball
let entries

test.before(() => {
  packDir = mkdtempSync(join(tmpdir(), 'dgs-pack-'))
  execFileSync(npm, ['run', 'build:server'], { cwd: repo, stdio: 'pipe' })
  const out = execFileSync(npm, ['pack', '--json', '--pack-destination', packDir], {
    cwd: repo,
    encoding: 'utf8',
  })
  const manifest = JSON.parse(out)
  const packageManifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
  const expectedName = `weibaohui-dsh-git-server-${packageManifest.version}.tgz`
  const records = Array.isArray(manifest) ? manifest : manifest.packages ?? []
  const packedName = records.map((record) => record?.filename).find(Boolean) ?? expectedName
  tarball = join(packDir, packedName)
  assert.ok(existsSync(tarball), `npm pack 未产出 tarball: ${packedName}`)
  entries = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
})

test.after(() => {
  if (packDir) rmSync(packDir, { recursive: true, force: true })
})

test('tarball 包含 server/dist/db/schema.sql 及全部必需运行期资源', () => {
  for (const entry of REQUIRED_ENTRIES) {
    assert.ok(entries.includes(entry), `tarball 缺少必需文件: ${entry}`)
  }
})

test('tarball 内 schema.sql 与源码一致', () => {
  const extractDir = mkdtempSync(join(tmpdir(), 'dgs-pack-extract-'))
  execFileSync('tar', ['-xzf', tarball, '-C', extractDir])
  const packed = readFileSync(join(extractDir, 'package/server/dist/db/schema.sql'), 'utf8')
  const source = readFileSync(join(repo, 'server/src/db/schema.sql'), 'utf8')
  assert.ok(packed.length > 0)
  assert.equal(packed, source)
  rmSync(extractDir, { recursive: true, force: true })
})

test('tarball 不包含 TS 源码（保持发布瘦身）', () => {
  assert.ok(!entries.some((entry) => entry.startsWith('package/server/src/')), 'server/src/ 不应进入发布包')
  assert.ok(!entries.some((entry) => entry.endsWith('.map')), 'sourcemap 不应进入发布包')
})
