// dsh-git-server 启动时序与原生依赖自检回归测试（批次 7）。
// 覆盖：DSH 0.3 volatile 配置引用拆包（首次 spawn 即最终端口，不落 3400）、
// poisoned 配置等待 settings 就绪、reconcile 串行合并、native 依赖失败可见性。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const plugin = (await import('../src/index.js')).default
const runner = (await import('../src/runner.js')).default
const { isVolatileRef, unrefConfigValue, saneConfigValues } = plugin.__internals

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
function volatileRef(value) {
  let current = value
  const ref = {
    get: () => current,
    [VOLATILE_WRITE]: (next) => { current = next },
  }
  return Object.freeze(ref)
}

function makeHost() {
  const listeners = new Map()
  const cleanups = []
  const updates = []
  const routes = []
  const state = { describe: undefined }
  const ctx = {
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    connection: { requestRejection: () => undefined },
    settings: {
      describe: () => state.describe || [],
      update: async (ns, patch) => {
        updates.push({ ns, patch })
        if (ns === 'dsh-git-server') {
          const desc = state.describe && state.describe.find((x) => x.ns === ns)
          if (desc && desc.value) Object.assign(desc.value, patch)
        }
      },
    },
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
    effect: (fn) => {
      const cleanup = fn && fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  return {
    ctx,
    routes,
    updates,
    state,
    emit(event, ...args) { for (const fn of [...(listeners.get(event) || [])]) fn(...args) },
    dispose() {
      for (const cleanup of cleanups.splice(0)) { try { cleanup() } catch {} }
    },
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error('waitFor timed out')
}

function mockRes() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk) },
  }
}

async function withStubbedRunner(fn, overrides = {}) {
  const originalStart = runner.start
  const originalEnsureDeps = runner.ensureDeps
  if (overrides.start) runner.start = overrides.start
  if (overrides.ensureDeps) runner.ensureDeps = overrides.ensureDeps
  try {
    await fn()
  } finally {
    runner.start = originalStart
    runner.ensureDeps = originalEnsureDeps
  }
}

function fakeHandle(pid = 4000) {
  return { pid, onExit() {}, async stop() {} }
}

test('volatile 配置引用：apply 即拆出最终端口，首次 spawn 不用默认 3400', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dgs-timing-'))
  const host = makeHost()
  const starts = []
  host.state.describe = undefined // DSH 0.3 apply 时 describe 尚未就绪（实测）
  const liveValue = {
    enabled: true, port: 3411, dataDir,
    adminPassword: 'pw-1', impersonateSecret: 'sec-1',
  }
  try {
    await withStubbedRunner(async () => {
      runner.ensureDeps = async () => ({ installed: false, missing: [] })
      runner.start = async (cfg) => { starts.push(cfg.port); return fakeHandle() }
      plugin.apply(host.ctx, {
        enabled: volatileRef(true),
        port: volatileRef(3411),
        dataDir: volatileRef(dataDir),
        adminPassword: volatileRef('pw-1'),
        impersonateSecret: volatileRef('sec-1'),
      })
      await waitFor(() => starts.length > 0)
      await sleep(20)
      assert.deepEqual(starts, [3411], '拆出 volatile 引用后首次 spawn 直接用最终端口（不等 settings 事件）')
      assert.ok(!starts.includes(3400), '绝不能先 spawn 默认 3400')

      // settings 文档随后到达同一份最终配置：指纹不变，不应再重启
      host.state.describe = [{ ns: 'dsh-git-server', value: liveValue }]
      host.emit('settings/document-updated', 'dsh-git-server')
      await sleep(30)
      assert.deepEqual(starts, [3411], '配置一致不应重复 spawn')

      const req = { method: 'GET', url: '/dsh-git-server/api/status', headers: {} }
      const res = mockRes()
      await host.routes[0].handler(req, res)
      const status = JSON.parse(res.body)
      assert.equal(status.running, true)
      assert.equal(status.port, 3411)
      assert.equal(status.crashes, 0)
    }, {})
  } finally {
    host.dispose()
  }
})

test('毒化配置（无 .get 的 {}）时等待 settings 就绪，不用默认端口抢先 spawn', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dgs-timing-'))
  const host = makeHost()
  const starts = []
  host.state.describe = undefined
  try {
    await withStubbedRunner(async () => {
      runner.ensureDeps = async () => ({ installed: false, missing: [] })
      runner.start = async (cfg) => { starts.push(cfg.port); return fakeHandle() }
      plugin.apply(host.ctx, { enabled: {}, port: {}, dataDir: {}, adminPassword: {}, impersonateSecret: {} })
      await sleep(50)
      assert.deepEqual(starts, [], 'settings 未就绪时不得用 DEFAULTS 先起一次')

      host.state.describe = [{
        ns: 'dsh-git-server',
        value: { enabled: true, port: 3412, dataDir, adminPassword: 'pw', impersonateSecret: 'sec' },
      }]
      host.emit('settings/document-updated', 'dsh-git-server')
      await waitFor(() => starts.length > 0)
      await sleep(20)
      assert.deepEqual(starts, [3412])
      assert.ok(!starts.includes(3400))
    }, {})
  } finally {
    host.dispose()
  }
})

test('毒化配置 + settings 晚到且无事件：1.5s 兜底先重读 settings，直接用最终端口而非 3400', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dgs-timing-'))
  const host = makeHost()
  const starts = []
  host.state.describe = undefined
  try {
    await withStubbedRunner(async () => {
      runner.ensureDeps = async () => ({ installed: false, missing: [] })
      runner.start = async (cfg) => { starts.push(cfg.port); return fakeHandle() }
      plugin.apply(host.ctx, { enabled: {}, port: {}, dataDir: {}, adminPassword: {}, impersonateSecret: {} })
      await sleep(120)
      // settings 就绪但不主动发 document-updated（真实 0.3 宿主启动时可能如此）
      host.state.describe = [{
        ns: 'dsh-git-server',
        value: { enabled: true, port: 3413, dataDir, adminPassword: 'pw', impersonateSecret: 'sec' },
      }]
      await waitFor(() => starts.length > 0, 2600)
      assert.deepEqual(starts, [3413], '1.5s 兜底必须先重读 liveSettings')
      assert.ok(!starts.includes(3400))
    }, {})
  } finally {
    host.dispose()
  }
})

test('旧宿主明文配置：首次 reconcile 直接用明文端口，不等待 1.5s 兜底', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dgs-timing-'))
  const host = makeHost()
  const starts = []
  try {
    await withStubbedRunner(async () => {
      runner.ensureDeps = async () => ({ installed: false, missing: [] })
      runner.start = async (cfg) => { starts.push(cfg.port); return fakeHandle() }
      plugin.apply(host.ctx, { enabled: true, port: 3414, dataDir, adminPassword: 'pw', impersonateSecret: 'sec' })
      await waitFor(() => starts.length > 0, 600)
      assert.deepEqual(starts, [3414])
    }, {})
  } finally {
    host.dispose()
  }
})

test('毒化配置等待期间卸载：取消 1.5s 兜底定时器，不 spawn', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dgs-timing-'))
  const host = makeHost()
  const starts = []
  try {
    await withStubbedRunner(async () => {
      runner.ensureDeps = async () => ({ installed: false, missing: [] })
      runner.start = async (cfg) => { starts.push(cfg.port); return fakeHandle() }
      plugin.apply(host.ctx, { enabled: {}, port: {}, dataDir: {}, adminPassword: {}, impersonateSecret: {} })
      await sleep(30)
      host.dispose()
      await sleep(1650)
      assert.deepEqual(starts, [], '卸载后兜底定时器不得再触发 spawn')
    }, {})
  } finally {
    host.dispose()
  }
})

test('插件卸载时撤销 pending reconcile：start 在途返回的迟到句柄被停止，不再 spawn 新配置', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dgs-timing-'))
  const host = makeHost()
  const starts = []
  const handles = []
  let releaseStart
  host.state.describe = [{
    ns: 'dsh-git-server',
    value: { enabled: true, port: 3411, dataDir, adminPassword: 'pw', impersonateSecret: 'sec' },
  }]
  try {
    await withStubbedRunner(async () => {
      runner.ensureDeps = async () => ({ installed: false, missing: [] })
      runner.start = async (cfg) => {
        starts.push(cfg.port)
        if (cfg.port === 3411) await new Promise((resolve) => { releaseStart = resolve })
        const handle = {
          pid: 5000 + starts.length,
          stopped: false,
          onExit() {},
          async stop() { this.stopped = true },
        }
        handles.push(handle)
        return handle
      }
      plugin.apply(host.ctx, {
        enabled: volatileRef(true),
        port: volatileRef(3411),
        dataDir: volatileRef(dataDir),
        adminPassword: volatileRef('pw'),
        impersonateSecret: volatileRef('sec'),
      })
      await waitFor(() => typeof releaseStart === 'function')
      // 启动在途时又来了新配置（pending），随后插件卸载
      host.state.describe[0].value.port = 3412
      host.emit('settings/document-updated', 'dsh-git-server')
      host.dispose()
      releaseStart()
      await sleep(80)
      assert.deepEqual(starts, [3411], '卸载后不得再按 pending 配置 spawn 3412')
      assert.equal(handles.length, 1)
      assert.equal(handles[0].stopped, true, '卸载后迟到的 start 句柄必须被停止')
    }, {})
  } finally {
    host.dispose()
  }
})

test('reconcile 串行合并：并发文档更新不重叠 spawn，只按最新配置重启一次', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dgs-timing-'))
  const host = makeHost()
  const events = []
  let active = 0
  let maxActive = 0
  let releaseFirst
  host.state.describe = [{
    ns: 'dsh-git-server',
    value: { enabled: true, port: 3421, dataDir, adminPassword: 'pw', impersonateSecret: 'sec' },
  }]
  try {
    await withStubbedRunner(async () => {
      runner.ensureDeps = async () => ({ installed: false, missing: [] })
      runner.start = async (cfg) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        events.push(`start:${cfg.port}`)
        if (cfg.port === 3421) await new Promise((resolve) => { releaseFirst = resolve })
        active -= 1
        return fakeHandle()
      }
      plugin.apply(host.ctx, {
        enabled: volatileRef(true),
        port: volatileRef(3421),
        dataDir: volatileRef(dataDir),
        adminPassword: volatileRef('pw'),
        impersonateSecret: volatileRef('sec'),
      })
      await waitFor(() => typeof releaseFirst === 'function')
      // 第一次 spawn 还在进行中，连续两次文档更新（第二次端口变了）
      host.emit('settings/document-updated', 'dsh-git-server')
      host.state.describe[0].value.port = 3422
      host.emit('settings/document-updated', 'dsh-git-server')
      host.state.describe[0].value.port = 3423
      host.emit('settings/document-updated', 'dsh-git-server')
      releaseFirst()
      await waitFor(() => events.some((e) => e === 'start:3423'))
      await sleep(30)
      assert.equal(maxActive, 1, 'reconcile 必须串行，不能并发 spawn')
      assert.deepEqual(events, ['start:3421', 'start:3423'], '合并期间多次变更只补跑一次最新配置')
    }, {})
  } finally {
    host.dispose()
  }
})

test('native 依赖自检失败：/api/status 暴露 deps=failed 与可操作错误首行', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dgs-timing-'))
  const host = makeHost()
  const starts = []
  const failure = Object.assign(
    new Error('better-sqlite3 原生模块加载失败（Node v24.23.0 (ABI 137, darwin-arm64)）: Could not locate the bindings file. Tried:\n  - /x/build/Release/better_sqlite3.node\n请执行 "npm rebuild better-sqlite3"'),
    { code: 'NATIVE_DEPS_FAILED' },
  )
  try {
    await withStubbedRunner(async () => {
      runner.ensureDeps = async () => { throw failure }
      runner.start = async (cfg) => { starts.push(cfg.port); return fakeHandle() }
      plugin.apply(host.ctx, {
        enabled: volatileRef(true),
        port: volatileRef(3431),
        dataDir: volatileRef(dataDir),
        adminPassword: volatileRef('pw'),
        impersonateSecret: volatileRef('sec'),
      })
      const route = host.routes[0]
      const deadline = Date.now() + 2000
      let status
      while (Date.now() < deadline) {
        const res = mockRes()
        await route.handler({ method: 'GET', url: '/dsh-git-server/api/status', headers: {} }, res)
        status = JSON.parse(res.body)
        if (status.deps === 'failed') break
        await sleep(10)
      }
      assert.equal(starts.length, 0, '原生依赖失败时不得 spawn 子进程')
      assert.equal(status.running, false)
      assert.equal(status.deps, 'failed')
      assert.match(status.error, /better-sqlite3 原生模块加载失败/)
      assert.match(status.error, /Could not locate the bindings file\. Tried:/, '错误必须包含完整首行')
      assert.match(status.error, /npm rebuild better-sqlite3/)
    }, {})
  } finally {
    host.dispose()
  }
})

test('checkNativeSqlite：加载/打开失败给出 ABI+arch+首行+修复指引', () => {
  const { checkNativeSqlite } = runner.__internals
  const fakeDlopen = Object.assign(
    new Error('Could not locate the bindings file. Tried:\n  - /a/b.node\n  - /c/d.node\n    at bindings (bindings.js:112)'),
    { code: 'MODULE_NOT_FOUND' },
  )
  const failed = checkNativeSqlite(() => { throw fakeDlopen })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /Could not locate the bindings file\. Tried:/)
  assert.ok(!failed.error.includes('at bindings'), '只取错误首行，不贴栈尾')
  assert.match(failed.error, new RegExp(`ABI ${process.versions.modules}`))
  assert.match(failed.error, new RegExp(`${process.platform}-${process.arch}`))
  assert.match(failed.error, /npm rebuild better-sqlite3/)

  const okDb = class { constructor() {} prepare() { return { get: () => ({ 1: 1 }) } } close() {} }
  assert.deepEqual(checkNativeSqlite(() => okDb), { ok: true })

  const runtimeFail = checkNativeSqlite(() => class { constructor() { throw new Error('ERR_DLOPEN_FAILED: wrong ELF class') } })
  assert.equal(runtimeFail.ok, false)
  assert.match(runtimeFail.error, /ERR_DLOPEN_FAILED: wrong ELF class/)
})

test('ensureDeps：native 加载失败抛 NATIVE_DEPS_FAILED，正常时通过', () => {
  const failingProbe = Object.assign(
    () => { throw new Error('ERR_DLOPEN_FAILED: incompatible ABI') },
    { resolve: () => '/x/better-sqlite3' },
  )
  assert.throws(
    () => runner.ensureDeps({ probe: failingProbe }),
    (e) => e.code === 'NATIVE_DEPS_FAILED' && /npm rebuild better-sqlite3/.test(e.message) && /incompatible ABI/.test(e.message),
  )
  const okDb = class { constructor() {} prepare() { return { get: () => ({}) } } close() {} }
  const okProbe = Object.assign(
    (name) => (name === 'better-sqlite3' ? okDb : {}),
    { resolve: () => '/x/mod.js' },
  )
  assert.deepEqual(runner.ensureDeps({ probe: okProbe }), { installed: false, missing: [] })
})

test('volatile 引用拆包工具：isVolatileRef / unrefConfigValue / saneConfigValues', () => {
  const ref = volatileRef(3411)
  assert.equal(isVolatileRef(ref), true)
  assert.equal(isVolatileRef({}), false)
  assert.equal(unrefConfigValue(ref), 3411)
  assert.equal(unrefConfigValue(3411), 3411)
  const sane = saneConfigValues({
    enabled: volatileRef(true),
    port: volatileRef(3411),
    dataDir: volatileRef('/tmp/x'),
    adminPassword: {},
    junk: 'x',
  })
  assert.deepEqual(sane, { enabled: true, port: 3411, dataDir: '/tmp/x' })
  // 旧宿主明文字符串端口可收敛；异常 getter 不炸 apply，按不可信字段丢弃
  const throwingRef = { get() { throw new Error('boom') }, [VOLATILE_WRITE]: () => {} }
  assert.deepEqual(
    saneConfigValues({ port: '3411', dataDir: throwingRef, enabled: volatileRef(true) }),
    { enabled: true, port: 3411 },
  )
})
