'use strict'

/**
 * @weibaohui/dsh-git-server — Host half（cordis 宿主接线）。
 *
 * 四件事：
 *  1. settings 服务注册 schema（enabled/host/port/dataDir/authMode，3s 内
 *     热生效——reconciler 指纹比对，变化才重启子进程）；
 *  2. 内嵌 ts-gogs 子进程生命周期（src/runner.js：写 app.ini → spawn →
 *     就绪探测 → 崩溃自动拉起）；
 *  3. 同源路由 /dsh-git-server/api/*（status/settings）给宿主设置页用——
 *     认证由宿主 web 门禁负责，此处不重复做；
 *  4. 管理员密码管理：首次启动自动生成并持久化（settings 优先，token 文件
 *     兜底），设置页可见可轮换。
 *
 * authMode：
 *   - gogs（默认）：ts-gogs 自己的账号/令牌体系（管理员密码在状态里展示）；
 *   - user-management：git HTTP Basic 与网页登录接受 user-management 的
 *     用户名密码（映射到本库管理员），用户库缺失自动回退 gogs 模式。
 */

const fs = require('node:fs')
const path = require('node:path')

const engine = require('./runner')

const name = engine.PLUGIN_ID
const inject = ['webServer', 'settings', 'connection']
const API_PREFIX = '/' + engine.PLUGIN_ID + '/api'
const SETTINGS_NS = engine.PLUGIN_ID

// ── schemastery：从宿主 dsh 全局安装的 vendored 副本同步加载（0.1.7 起
//    settings 服务通过 entry.fiber.runtime.Config 自动发现 schema，不再支持
//    ctx.settings.register，故必须在模块顶层同步构建导出的 Config）。加载
//    失败则 Config 缺席，插件仍可运行（退回进程内兜底）。

const os = require('node:os')

function hostCandidatePaths(pkgName, rel) {
  const prefixes = [process.env.DSH_GLOBAL_PREFIX, os.homedir() + '/.local'].filter(Boolean)
  return prefixes.map((prefix) =>
    path.join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', pkgName, rel),
  )
}

// 同步加载 schemastery（CJS 副本优先，与宿主 settings 服务同源）。
function loadSchemaSync() {
  for (const target of hostCandidatePaths('schemastery', 'lib/index.cjs')) {
    try { return require(target) } catch {}
  }
  try { return require('@deepseek-ai/schemastery') } catch {}
  return null
}

// 测试缝隙：预先注入 Schema，让单测不依赖本机宿主安装
let __schemaOverride = null
function __seedSchema(Schema) {
  __schemaOverride = Schema
  Config = settingsSchema(Schema) ?? undefined
  module.exports.Config = Config
}

// 兼容旧调用方（单测）：异步解析到同一份 Schema 或 null
async function resolveSchema() {
  const S = __schemaOverride || loadSchemaSync()
  return S && typeof S.object === 'function' ? S : null
}

function settingsSchema(S) {
  if (!S || typeof S.object !== 'function') return null
  // 字段标 .volatile()：0.1.7 settings 服务只把 volatile 字段投进设置 UI，
  // 且只有 volatile 字段可经 ctx.settings.update 在线写回。
  return S.object({
    enabled: S.boolean().default(engine.DEFAULTS.enabled).volatile(),
    port: S.number().step(1).min(engine.NUM_RANGES.port[0]).max(engine.NUM_RANGES.port[1]).default(engine.DEFAULTS.port).volatile(),
    dataDir: S.string().default(engine.DEFAULTS.dataDir).volatile(),
    adminPassword: S.string().default(engine.DEFAULTS.adminPassword).volatile(),
    impersonateSecret: S.string().default(engine.DEFAULTS.impersonateSecret).volatile(),
  })
}

// 0.1.7 settings 服务自动发现模块导出的 Config（entry.fiber.runtime.Config）。
// 导出值必须是 undefined 而非 null：宿主 settings 的 schema() 只排除 undefined，
// "toJSON" in null 会抛 TypeError 逃出 describe()，拖垮整份设置文档（同 dsh-continue#4）。
const Schema = __schemaOverride || loadSchemaSync()
let Config = settingsSchema(Schema) ?? undefined

// ── DSH 0.3 宿主鉴权契约（issue #1）──────────────────────────────────────
// 0.3.x 已移除 connection.requestRejection：webServer 按路由 auth:'required'
// 在进入 handler 前完成 Host/Origin + 凭据准入，并把准入的 Peer 作为末尾参数
// 传入。旧宿主（<= 0.2.2）只传 (req, res)，继续用 requestRejection 兜底。
// 任何拒绝都返回非空 JSON；访问/调用抛错一律 fail-closed 403。

function normalizeAuthStatus(status) {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 403
}

function authErrorMessage(status) {
  if (status === 401) return 'unauthorized: connection trust check rejected the request'
  if (status === 503) return 'authentication unavailable: connection trust check failed'
  return 'forbidden: connection trust check rejected the request'
}

function sendAuthError(res, status, error) {
  const safe = normalizeAuthStatus(status)
  const message = typeof error === 'string' && error !== '' ? error : authErrorMessage(safe)
  try {
    res.writeHead(safe, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: message }))
  } catch { /* 客户端早断：响应写不回去就算了 */ }
}

function resolvePermissionRejection(ctx, req, hasPeerArg, peer) {
  if (hasPeerArg) {
    if (peer === null || typeof peer !== 'object') {
      return { status: 403, error: 'forbidden: authenticated peer required' }
    }
    const principal = peer.principal
    if (principal === null || typeof principal !== 'object' || principal.kind !== 'owner') {
      return { status: 403, error: 'forbidden: owner access required' }
    }
    if (peer.signal !== undefined && peer.signal !== null && peer.signal.aborted === true) {
      return { status: 401, error: 'unauthorized: peer is no longer active' }
    }
    return undefined
  }
  let connection
  try {
    connection = ctx.connection
  } catch {
    return { status: 403, error: 'forbidden: connection trust check failed' }
  }
  if (connection === undefined || connection === null) return undefined
  if (typeof connection.requestRejection !== 'function') {
    // 只有 admit() 的过渡宿主本应经 webServer 传入 peer；没有 peer 就 fail-closed。
    // 两者都没有的更早宿主没有鉴权栅栏，保持放行。
    if (typeof connection.admit === 'function') {
      return { status: 403, error: 'forbidden: authenticated peer required' }
    }
    return undefined
  }
  let rejection
  try {
    rejection = connection.requestRejection(req)
  } catch {
    return { status: 403, error: 'forbidden: connection trust check failed' }
  }
  if (rejection === undefined || rejection === null) return undefined
  const status = normalizeAuthStatus(rejection)
  return { status, error: authErrorMessage(status) }
}

// ── 插件 ─────────────────────────────────────────────────────────────────

// DSH 0.1.7+ 的 schemastery .volatile() 字段经 resolveConfig 后以引用对象传入
// apply(ctx, config)：JSON 序列化是 {}，真实值要经 .get() 读取（cosmokit
// volatile 协议）。不拆引用会把最终配置（profile patch 的端口/dataDir/密码）
// 当成空对象 → normalizeConfig 回落 DEFAULTS（3400），首次 reconcile 用默认
// 端口 spawn，随后 settings 就绪再重启（启动竞态 / EADDRINUSE / crashes:1）。
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

function isVolatileRef(value) {
  try {
    return value !== null && typeof value === 'object' && VOLATILE_WRITE in value && typeof value.get === 'function'
  } catch {
    return false
  }
}

function unrefConfigValue(value) {
  try {
    return isVolatileRef(value) ? value.get() : value
  } catch {
    return undefined
  }
}

// 只收与 DEFAULTS 同类型的字段：拆引用后的最终配置与旧宿主明文配置都原样
// 通过，毒化后的 {} 占位对象被丢弃（base 保留 DEFAULTS，等 settings 就绪）。
function saneConfigValues(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [key, rawValue] of Object.entries(raw)) {
    const def = engine.DEFAULTS[key]
    if (def === undefined) continue
    let value = unrefConfigValue(rawValue)
    if (typeof def === 'number' && typeof value === 'string' && value.trim() !== '') {
      const n = Number(value)
      if (Number.isFinite(n)) value = n
    }
    if (typeof value !== typeof def) continue
    if (typeof value === 'number' && !Number.isFinite(value)) continue
    out[key] = value
  }
  return out
}

module.exports = {
  name,
  inject,
  Config: Config ?? undefined,
  version: '0.1.0',
  __internals: {
    settingsSchema, loadSchemaSync, resolveSchema, __seedSchema, API_PREFIX, SETTINGS_NS,
    isVolatileRef, unrefConfigValue, saneConfigValues,
  },

  apply(ctx, config) {
    // 宿主可能过滤插件 logger 输出；console.error 走 stderr 保底可见（launchd 下进 err.log）
    const hostLogger = ctx.logger && typeof ctx.logger.warn === 'function' ? ctx.logger : null
    const logger = {
      info(m) { try { hostLogger && hostLogger.info && hostLogger.info(m) } catch {} console.error(m) },
      warn(m) { try { hostLogger && hostLogger.warn && hostLogger.warn(m) } catch {} console.error(m) },
      error(m) { try { hostLogger && hostLogger.error && hostLogger.error(m) } catch {} console.error(m) },
    }
    const webServer = ctx.webServer

    const initialConfig = saneConfigValues(config)
    const base = engine.normalizeConfig({ ...engine.DEFAULTS, ...initialConfig })
    let liveSettings = {} // 0.1.7：settings 文档里的实时 volatile 值（事件驱动刷新）
    let memoryPatch = {} // settings 写回失败时的进程内兜底
    let pwFileCache = null
    let disposed = false

    const state = { handle: null, fingerprint: '', error: null, restarting: 0, deps: 'ok' }

    const warnThrottledAt = new Map()
    function warnThrottled(key, line, ttlMs = 60000) {
      const t = Date.now()
      if (t - (warnThrottledAt.get(key) || 0) < ttlMs) return
      warnThrottledAt.set(key, t)
      logger.warn(`dsh-git-server: ${line}`)
    }

    function passwordFile() {
      return path.join(engine.resolveDataDir(base.dataDir || ''), 'custom', 'admin-password.txt')
    }
    function readPasswordFile() {
      if (pwFileCache !== null) return pwFileCache
      try { pwFileCache = fs.readFileSync(passwordFile(), 'utf8').trim() } catch { pwFileCache = '' }
      return pwFileCache
    }
    function writePasswordFile(pw) {
      try {
        fs.mkdirSync(path.dirname(passwordFile()), { recursive: true })
        fs.writeFileSync(passwordFile(), pw + '\n', { mode: 0o600 })
        pwFileCache = pw
      } catch (e) {
        logger.warn(`dsh-git-server: 管理员密码文件写入失败: ${(e && e.message) || e}`)
      }
    }

    /** 确保管理员密码存在：settings → 密码文件（已有的先采纳）→ 自动生成。 */
    async function ensureAdminPassword(cfg) {
      if (cfg.adminPassword) return
      const fromFile = readPasswordFile()
      if (fromFile) {
        memoryPatch.adminPassword = fromFile
        cfg.adminPassword = fromFile
        return
      }
      const pw = engine.generateSecret().slice(0, 20)
      if (ctx.settings && typeof ctx.settings.update === 'function') {
        try {
          await ctx.settings.update(SETTINGS_NS, { adminPassword: pw })
        } catch (e) {
          logger.warn(`dsh-git-server: 管理员密码写入 settings 失败，退回文件: ${(e && e.message) || e}`)
          memoryPatch.adminPassword = pw
          writePasswordFile(pw)
        }
      } else {
        memoryPatch.adminPassword = pw
        writePasswordFile(pw)
      }
      cfg.adminPassword = pw
    }

    // ── 用户桥（宿主侧全程无内核 HTTP）：dsh 会话用户名 → 影子建号（宿主读
    // UM users.json + 写共享 gogs.db）→ 铸个人令牌（直插 access_token 表）。
    // 内核不再为此服务 HTTP；只保留 git HTTP/LFS 的 basic 认证。
    const userTokens = new Map() // username → { pw, token }（子进程重启由 reconcile 清空）
    async function kernelTokenFor(cfg, username) {
      const hit = userTokens.get(username)
      if (hit && hit.pw === cfg.adminPassword) return hit.token
      const { ensureShadowHost, mintTokenHost } = require('./dsh-host')
      await ensureShadowHost(cfg, username)
      const token = await mintTokenHost(cfg, username)
      userTokens.set(username, { pw: cfg.adminPassword, token })
      return token
    }
    async function kernelApi(cfg, username, method, path, body) {
      const token = await kernelTokenFor(cfg, username)
      const headers = { Authorization: `token ${token}` }
      if (body !== undefined) headers['Content-Type'] = 'application/json'
      const res = await fetch(`http://127.0.0.1:${cfg.port}/api/v1${path}`, {
        method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const text = await res.text()
      let json = null
      try { json = JSON.parse(text) } catch {}
      return { status: res.status, json }
    }
    function umUsernameOf(req) {
      // 网关链路：um_session 由网关代理以 x-um-session 头转发（cookie 被其
      // 替换为 dsh-auth）；直连链路：cookie 里带 um_session。两者都查。
      const hdr = req.headers['x-um-session']
      const m = hdr ? [null, String(hdr)] : String(req.headers.cookie || '').match(/um_session=([^;]+)/)
      if (!m) return null
      return umUsernameForSession(decodeURIComponent(m[1]))
    }

    // ── ts-gogs 管理桥：用 root:adminPassword 铸 token，代理仓库管理 ──────
    let adminTokenCache = null
    async function adminToken(cfg) {
      if (adminTokenCache && adminTokenCache.pw === cfg.adminPassword) return adminTokenCache.token
      const auth = 'Basic ' + Buffer.from(`root:${cfg.adminPassword}`).toString('base64')
      const res = await fetch(`http://127.0.0.1:${cfg.port}/api/v1/users/root/tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: auth },
        body: JSON.stringify({ name: 'dsh-settings-' + Date.now().toString(36) }),
      })
      if (res.status !== 200 && res.status !== 201) throw new Error(`铸管理令牌失败: ${res.status}`)
      const token = ((await res.json()) || {}).sha1
      adminTokenCache = { pw: cfg.adminPassword, token }
      return token
    }
    async function gogsApi(cfg, method, path, body) {
      const token = await adminToken(cfg)
      const headers = { Authorization: `token ${token}` }
      if (body !== undefined) headers['Content-Type'] = 'application/json'
      const res = await fetch(`http://127.0.0.1:${cfg.port}/api/v1${path}`, {
        method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const text = await res.text()
      let json = null
      try { json = JSON.parse(text) } catch {}
      return { status: res.status, json, text }
    }

    function impersonateFile() {
      return path.join(engine.resolveDataDir(base.dataDir || ''), 'custom', 'impersonate-secret.txt')
    }
    function readImpersonateFile() {
      try { return fs.readFileSync(impersonateFile(), 'utf8').trim() } catch { return '' }
    }
    function writeImpersonateFile(v) {
      try {
        fs.mkdirSync(path.dirname(impersonateFile()), { recursive: true })
        fs.writeFileSync(impersonateFile(), v + '\n', { mode: 0o600 })
      } catch (e) {
        logger.warn(`dsh-git-server: impersonate secret 文件写入失败: ${(e && e.message) || e}`)
      }
    }
    async function ensureImpersonateSecret(cfg) {
      if (cfg.impersonateSecret) return
      const fromFile = readImpersonateFile()
      const pw = fromFile || engine.generateSecret()
      memoryPatch.impersonateSecret = pw
      cfg.impersonateSecret = pw
      if (fromFile) return
      if (ctx.settings && typeof ctx.settings.update === 'function') {
        try { await ctx.settings.update(SETTINGS_NS, { impersonateSecret: pw }) } catch (e) {
          logger.warn(`dsh-git-server: impersonate secret 写入 settings 失败，退回文件: ${(e && e.message) || e}`)
          writeImpersonateFile(pw)
        }
      } else writeImpersonateFile(pw)
    }

    // dsh 会话（um_session cookie）→ user-management 用户名
    let umSessionsCache = null
    let umSessionsStamp = null
    function umUsernameForSession(token) {
      const file = path.join(engine.dshHome(), 'user-management', 'sessions.json')
      let stamp = null
      try { const st = fs.statSync(file); stamp = `${st.mtimeMs}:${st.size}` } catch { return null }
      if (stamp !== umSessionsStamp || !umSessionsCache) {
        try {
          umSessionsCache = JSON.parse(fs.readFileSync(file, 'utf8')).tokens || {}
          umSessionsStamp = stamp
        } catch { umSessionsCache = {} }
      }
      const rec = umSessionsCache[token]
      if (!rec || (rec.expiresAt && rec.expiresAt < Date.now())) return null
      return rec.username || null
    }

    function umAvailability(cfg) {
      const mod = engine.locateUmStore()
      if (!mod) return 'missing'
      try { fs.statSync(mod); return 'ok' } catch { return 'missing' }
    }

    function status() {
      const cfg = engine.normalizeConfig(effective())
      const lan = require('node:os').networkInterfaces()
      let lanIp = null
      for (const list of Object.values(lan)) {
        for (const ni of list || []) {
          if (ni.family === 'IPv4' && !ni.internal) { lanIp = ni.address; break }
        }
        if (lanIp) break
      }
      const openToLan = cfg.host === '0.0.0.0' || cfg.host === '::'
      const urlHost = openToLan ? (lanIp || '127.0.0.1') : cfg.host
      return {
        ok: true,
        running: Boolean(state.handle),
        pid: state.handle ? state.handle.pid : null,
        enabled: cfg.enabled,
        error: state.error,
        host: cfg.host,
        port: cfg.port,
        urlLocal: `http://127.0.0.1:${cfg.port}/`,
        urlLan: openToLan && lanIp ? `http://${lanIp}:${cfg.port}/` : null,
        urlDisplay: `http://${urlHost}:${cfg.port}/`,
        dataDir: cfg.dataDir,
        umAvailable: umAvailability(cfg),
        adminUser: 'root',
        adminPassword: cfg.adminPassword || readPasswordFile(),
        crashes: state.restarting,
        deps: state.deps,
      }
    }

    // 0.1.7：读取本命名空间在 settings 文档里的实时值（describe 投影后的 volatile 字段）。
    // 没有 Config 或 settings 服务缺席时返回 {}，effective() 退回 base + memoryPatch。
    function readLiveSettings() {
      try {
        if (!ctx.settings || typeof ctx.settings.describe !== 'function') return {}
        const d = ctx.settings.describe().find((x) => x.ns === SETTINGS_NS)
        return d && d.value ? d.value : {}
      } catch {
        return {}
      }
    }

    function readLiveSettingsHasNs() {
      try {
        if (!ctx.settings || typeof ctx.settings.describe !== 'function') return false
        const d = ctx.settings.describe().find((x) => x.ns === SETTINGS_NS)
        return Boolean(d && d.value && typeof d.value === 'object' && Object.keys(d.value).length > 0)
      } catch {
        return false
      }
    }

    const configUsable = Object.keys(initialConfig).length > 0

    function effective() {
      return engine.normalizeConfig({ ...base, ...liveSettings, ...memoryPatch })
    }

    let restartTimer = null
    let initialReconcileTimer = null
    let reconcileRunning = null
    let reconcilePending = false

    /** 串行化 + 合并 reconcile：同一时刻只跑一次，期间到来多次请求只补跑一次最新配置。 */
    function requestReconcile() {
      if (disposed) return Promise.resolve(status())
      if (reconcileRunning) {
        reconcilePending = true
        return reconcileRunning
      }
      reconcileRunning = (async () => {
        try {
          do {
            reconcilePending = false
            if (disposed) break
            await reconcile()
          } while (reconcilePending && !disposed)
        } catch (e) {
          logger.error(`dsh-git-server: reconcile: ${(e && e.message) || e}`)
        } finally {
          reconcileRunning = null
        }
      })()
      return reconcileRunning
    }

    /** 配置协调器：指纹变化才重启子进程；enabled=false 则停机。 */
    async function reconcile() {
      if (disposed) return status()
      const cfg = engine.normalizeConfig(effective())
      if (state.retryAt && Date.now() < state.retryAt) return status()
      await ensureAdminPassword(cfg)
      await ensureImpersonateSecret(cfg)
      const fp = engine.serverFingerprint(cfg)
      if (fp === state.fingerprint) return status()

      if (!cfg.enabled) {
        if (state.handle) { await state.handle.stop(); state.handle = null }
        state.fingerprint = fp
        state.error = null
        logger.info('dsh-git-server: 已停用，git 服务器子进程关闭')
        return status()
      }

      state.fingerprint = fp // 先记账防并发重建；失败时错误落在 state.error
      userTokens.clear()
      if (state.handle) { await state.handle.stop(); state.handle = null }
      try {
        // 依赖自检/自动安装的日志始终可见；子进程自身输出仅在 verbose 模式转发
        await engine.ensureDeps({ logger: (line) => logger.info(`dsh-git-server: ${line}`) })
        if (disposed) return status()
        state.deps = 'ok'
        const handle = await engine.start(cfg, {
          logger: (line) => { if (process.env.DSH_GIT_SERVER_VERBOSE) logger.info(`dsh-git-server: ${line}`) },
        })
        // 卸载（插件重载/宿主退出）发生在 start 在途期间：清理函数当时还没拿到
        // 句柄，这里立即停掉迟到的子进程，绝不让旧实例继续监听。
        if (disposed) {
          await handle.stop().catch(() => {})
          state.handle = null
          return status()
        }
        handle.onExit(({ code, stderrTail }) => {
          // 意外退出：清指纹让 reconciler 的下一跳（3s）自动拉起
          if (state.handle === handle) state.handle = null
          state.fingerprint = ''
          state.restarting++
          logger.warn(`dsh-git-server: ts-gogs 意外退出 code=${code}，3s 后自动拉起\n${(stderrTail || '').slice(-400)}`)
        })
        state.handle = handle
        state.error = null
        logger.info(
          `dsh-git-server: Git 服务器 http://${cfg.host}:${cfg.port}/ ` +
            `auth=${cfg.authMode === 'user-management' ? 'user-management' : 'gogs'} dataDir=${cfg.dataDir}`,
        )
      } catch (e) {
        const msg = String((e && e.message) || e)
        // 失败后清指纹 + 30s 退避，让心跳自动重试（in-flight 去重防并发装）
        state.handle = null
        state.fingerprint = ''
        state.retryAt = Date.now() + 30000
        if (e && e.code === 'NATIVE_DEPS_FAILED') {
          state.deps = 'failed'
          state.error = msg
          logger.error('dsh-git-server: ' + msg + '（修复后 30s 内自动重试）')
        } else if (/依赖自动安装/.test(msg)) {
          state.deps = 'failed'
          state.error = msg
          logger.warn('dsh-git-server: ' + msg + '（30s 后自动重试）')
        } else {
          state.deps = 'ok'
          state.error = msg
          logger.error('dsh-git-server: ' + msg)
        }
      }
      return status()
    }

    // ── settings 接线（0.1.7：导出 Config 即自动注册 schema + 自动生成设置
    //    页面；这里只订阅文档变更刷新缓存，再 reconcile。settings 服务缺席或
    //    Config 未构建时退回进程内兜底，不阻塞宿主半其余功能。）──────────────
    ;(async () => {
      liveSettings = readLiveSettings()
      if (!Config) {
        logger.warn(
          `dsh-git-server: Config schema 未构建（schemastery 未加载）——配置退回进程内兜底`,
        )
      }
      if (ctx.on && typeof ctx.on === 'function') {
        ctx.effect(() => {
          const off = ctx.on('settings/document-updated', (ns) => {
            if (ns !== SETTINGS_NS) return
            liveSettings = readLiveSettings()
            if (initialReconcileTimer) { clearTimeout(initialReconcileTimer); initialReconcileTimer = null }
            requestReconcile()
          })
          return () => { try { off() } catch {} }
        }, 'dsh-git-server: settings watch')
      }
      // 拆引用后 config 即可信（DSH 0.3 的最终 profile 配置），首次 reconcile 直接
      // 用最终端口。只有 config 完全不可信（毒化占位对象且未拆出任何字段）时，
      // 才等待 settings 文档就绪；1.5s 兜底避免没有 settings 服务的旧宿主卡住。
      if (configUsable || readLiveSettingsHasNs()) {
        await requestReconcile()
      } else {
        initialReconcileTimer = setTimeout(() => {
          initialReconcileTimer = null
          liveSettings = readLiveSettings()
          requestReconcile()
        }, 1500)
        if (initialReconcileTimer.unref) initialReconcileTimer.unref()
      }
    })().catch((e) => logger.error(`dsh-git-server: init: ${(e && e.message) || e}`))

    // ── 同源 API：status / settings ─────────────────────────────────────
    function repoCard(x, actor) {
      return {
        id: x.id, name: x.name, owner: (x.owner && (x.owner.login || x.owner.username)) || '',
        fullName: x.full_name, private: !!x.private,
        stars: x.stars_count || 0, issues: x.open_issues_count || 0, forks: x.forks_count || 0,
        description: x.description || '',
      }
    }
    function errText(r) {
      const j = r.json
      if (j && j.message) return String(j.message)
      if (Array.isArray(j) && j[0] && j[0].message) return j[0].message
      return 'kernel ' + r.status
    }

    function sendJson(res, statusCode, payloadOut) {
      const body = JSON.stringify(payloadOut)
      res.writeHead(statusCode, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      })
      res.end(body)
    }

    function readBody(req) {
      return new Promise((resolve, reject) => {
        const chunks = []
        let size = 0
        req.on('data', (c) => {
          size += c.length
          if (size > 64 * 1024) {
            reject(new Error('body too large'))
            req.destroy()
            return
          }
          chunks.push(c)
        })
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
        req.on('error', reject)
      })
    }

    if (webServer && typeof webServer.register === 'function') {
      ctx.effect(() => {
        webServer.register({
          kind: 'prefix',
          path: API_PREFIX,
          // 新宿主（0.3.x）由 webServer 按 auth:'required' 完成准入并传入 owner
          // peer；旧宿主只传 (req, res)，由 resolvePermissionRejection 回退到
          // connection.requestRejection。新宿主路径绝不触碰 connection API。
          auth: 'required',
          handler: async (req, res, ...hostArgs) => {
            const authError = resolvePermissionRejection(
              ctx,
              req,
              hostArgs.length > 0,
              hostArgs[hostArgs.length - 1],
            )
            if (authError !== undefined) {
              sendAuthError(res, authError.status, authError.error)
              return
            }
            const url = new URL(req.url || '/', 'http://dsh.local')
            const rest = url.pathname.slice(API_PREFIX.length)
            try {
              if (req.method === 'GET' && (rest === '' || rest === '/' || rest === '/status')) {
                sendJson(res, 200, status())
                return
              }
              const cfg = engine.normalizeConfig(effective())
              const actor = umUsernameOf(req) // dsh 会话 → 操作者本人
              if (!actor) { sendJson(res, 401, { ok: false, error: '需要 dsh 登录' }); return }
              const parts = rest.split('/').filter(Boolean) // dsh|repos,o,r,what...

              // 未启用/未运行时，数据面路由返回清晰提示（而不是去 fetch 内核撞
              // ECONNREFUSED 变成一句莫名其妙的 "fetch failed"）。PUT /settings 例外
              // 放行——那是启用入口，必须可用；GET /status 在上面 459 行已先行返回。
              const isSettingsWrite = req.method === 'PUT' && rest === '/settings'
              if (!isSettingsWrite) {
                if (!cfg.enabled) {
                  sendJson(res, 503, { ok: false, disabled: true, enabled: false, error: 'git 服务器未启用：请到「设置 → Git 服务器」勾选启用后重试' })
                  return
                }
                if (!state.handle) {
                  sendJson(res, 503, { ok: false, starting: true, enabled: true, running: false, error: 'git 服务器正在启动或异常重启中，请稍候重试' })
                  return
                }
              }

              // GET /me — 本人 + 仓库列表
              if (req.method === 'GET' && (rest === '/me' || rest === '' || rest === '/')) {
                const me = await kernelApi(cfg, actor, 'GET', '/user')
                const repos = await kernelApi(cfg, actor, 'GET', '/user/repos')
                sendJson(res, 200, {
                  ok: true,
                  user: { name: actor, isAdmin: !!(me.json && me.json.is_admin) },
                  repos: Array.isArray(repos.json) ? repos.json.map((x) => repoCard(x)) : [],
                })
                return
              }
              // POST /repos — 建仓（本人身份）
              if (req.method === 'POST' && rest === '/repos') {
                const body = JSON.parse((await readBody(req)) || '{}')
                const name = String(body.name || '').trim()
                if (!name) { sendJson(res, 400, { ok: false, error: '仓库名不能为空' }); return }
                const r = await kernelApi(cfg, actor, 'POST', '/user/repos',
                  { name, private: !!body.private, auto_init: body.autoInit !== false, readme: 'Default' })
                sendJson(res, r.status === 201 ? 200 : r.status,
                  r.status === 201 ? { ok: true, repo: repoCard(r.json, actor) } : { ok: false, error: errText(r) })
                return
              }
              // DELETE /repos/:owner/:name
              const delM = req.method === 'DELETE' && rest.startsWith('/repos/') && rest.split('/').length === 4
              if (delM) {
                const [, , owner, name] = rest.split('/')
                const r = await kernelApi(cfg, actor, 'DELETE', `/repos/${owner}/${name}`)
                sendJson(res, [200, 204].includes(r.status) ? 200 : r.status,
                  [200, 204].includes(r.status) ? { ok: true } : { ok: false, error: '删除失败（无权限或不存在）' })
                return
              }
              // GET /repos/:o/:r/tree|raw|commits|branches|issues...
              if (req.method === 'GET' && parts[0] === 'repos' && parts.length >= 4) {
                const [, owner, repo, ...tail] = parts
                const what = tail.join('/')
                const q = (n) => url.searchParams.get(n) || ''
                if (what === 'tree') {
                  const pth = q('path') ? '?ref=' + encodeURIComponent(q('ref') || '') + '&path=' + encodeURIComponent(q('path'))
                    : '?ref=' + encodeURIComponent(q('ref') || '')
                  const r = await kernelApi(cfg, actor, 'GET', `/repos/${owner}/${repo}/contents${pth}`)
                  sendJson(res, r.status, Array.isArray(r.json)
                    ? { ok: true, entries: r.json.map((e) => ({ name: e.name, type: e.type, path: e.path, size: e.size })) }
                    : { ok: false, error: errText(r) })
                  return
                }
                if (what === 'raw') {
                  const r = await kernelApi(cfg, actor, 'GET',
                    `/repos/${owner}/${repo}/raw/${encodeURIComponent(q('ref'))}/${q('path').split('/').map(encodeURIComponent).join('/')}`)
                  // raw 端点返回文本（非 JSON）
                  const res2 = await fetch(`http://127.0.0.1:${cfg.port}/api/v1/repos/${owner}/${repo}/raw/${encodeURIComponent(q('ref'))}/${q('path').split('/').map(encodeURIComponent).join('/')}`,
                    { headers: { Authorization: 'token ' + await kernelTokenFor(cfg, actor) } })
                  const text = await res2.text()
                  sendJson(res, 200, { ok: res2.status === 200, text: res2.status === 200 ? text.slice(0, 512 * 1024) : '', error: res2.status === 200 ? null : 'not found' })
                  return
                }
                if (what === 'commits') {
                  const r = await kernelApi(cfg, actor, 'GET', `/repos/${owner}/${repo}/commits${q('ref') ? '?sha=' + encodeURIComponent(q('ref')) : ''}`)
                  const list = Array.isArray(r.json) ? r.json : (r.json && r.json.data) || []
                  sendJson(res, r.status, { ok: Array.isArray(list), commits: (Array.isArray(list) ? list : []).slice(0, 30).map((c) => ({
                    sha: (c.sha || '').slice(0, 10), message: (c.commit && c.commit.message) || c.message || '',
                    author: (c.author && (c.author.login || c.author.name)) || (c.commit && c.commit.author && c.commit.author.name) || '',
                    date: (c.commit && c.commit.author && c.commit.author.date) || c.created_at || '',
                  })) })
                  return
                }
                if (what === 'branches') {
                  const r = await kernelApi(cfg, actor, 'GET', `/repos/${owner}/${repo}/branches`)
                  sendJson(res, r.status, { ok: Array.isArray(r.json), branches: (Array.isArray(r.json) ? r.json : []).map((b) => ({ name: b.name, sha: (b.commit && b.commit.id) || b.sha })) })
                  return
                }
                if (what === 'issues') {
                  const state = q('state') || 'open'
                  const r = await kernelApi(cfg, actor, 'GET', `/repos/${owner}/${repo}/issues?state=${state}&type=issues`)
                  sendJson(res, r.status, { ok: Array.isArray(r.json), issues: (Array.isArray(r.json) ? r.json : []).map((i) => ({
                    number: i.number, title: i.title, state: i.state, user: i.user && i.user.login,
                    comments: i.comments, updatedAt: i.updated_at,
                  })) })
                  return
                }
                if (what.startsWith('issues/') && tail.length === 3) {
                  // issues/:idx/comments
                  const idx = tail[1]
                  if (tail[2] === 'comments') {
                    const r = await kernelApi(cfg, actor, 'GET', `/repos/${owner}/${repo}/issues/${idx}/comments`)
                    sendJson(res, r.status, { ok: Array.isArray(r.json), comments: (Array.isArray(r.json) ? r.json : []).map((c) => ({
                      id: c.id, body: c.body, user: c.user && c.user.login, created: c.created_at,
                      type: c.type || 0, commit_sha: c.commit_sha || '',
                    })) })
                    return
                  }
                }
              }
              // POST /repos/:o/:r/issues — 建工单
              if (req.method === 'POST' && parts[0] === 'repos' && parts[3] === 'issues' && parts.length === 4) {
                const [, owner, repo] = parts
                const body = JSON.parse((await readBody(req)) || '{}')
                const r = await kernelApi(cfg, actor, 'POST', `/repos/${owner}/${repo}/issues`, {
                  title: String(body.title || ''), body: String(body.body || ''),
                  ...(Array.isArray(body.labels) ? { labels: body.labels } : {}),
                  ...(body.milestone ? { milestone: body.milestone } : {}),
                  ...(body.assignee ? { assignee: body.assignee } : {}),
                })
                sendJson(res, r.status === 201 ? 200 : r.status, r.status === 201 ? { ok: true } : { ok: false, error: errText(r) })
                return
              }
              // POST /repos/:o/:r/issues/:idx/comments
              if (req.method === 'POST' && parts[0] === 'repos' && parts[3] === 'issues' && parts[5] === 'comments') {
                const [, owner, repo, , idx] = parts
                const body = JSON.parse((await readBody(req)) || '{}')
                const r = await kernelApi(cfg, actor, 'POST', `/repos/${owner}/${repo}/issues/${idx}/comments`, { body: String(body.body || '') })
                sendJson(res, r.status === 201 ? 200 : r.status, r.status === 201 ? { ok: true } : { ok: false, error: errText(r) })
                return
              }
              // PATCH/DELETE /repos/:o/:r/issues/comments/:id — 评论编辑/删除
              if ((req.method === 'PATCH' || req.method === 'DELETE') && parts[0] === 'repos' && parts[3] === 'issues' && parts[4] === 'comments' && parts[5]) {
                const [, owner, repo, , , cid] = parts
                const body = req.method === 'PATCH' ? JSON.parse((await readBody(req)) || '{}') : undefined
                const r = await kernelApi(cfg, actor, req.method, `/repos/${owner}/${repo}/issues/comments/${cid}`, body)
                sendJson(res, [200, 201, 204].includes(r.status) ? 200 : r.status,
                  [200, 201, 204].includes(r.status) ? { ok: true } : { ok: false, error: errText(r) })
                return
              }
              // /dsh/*：宿主进程内直接执行内核 dshapi（省铸令牌+HTTP 跳转）。
              // 异常/未匹配路由回退到原来的 HTTP 转发，保证任何内核端点仍可到达。
              if (parts && parts[0] === 'dsh') {
                try {
                  const token = await kernelTokenFor(cfg, actor)
                  const { dispatch } = require('./dsh-host')
                  // rest 只是路径部分；进程内 dispatch 需要连同 query 一起（blame/tree 等带参端点）
                  const handled = await dispatch(cfg, actor, req.method, rest + (url.search || ''), req, res, token)
                  if (handled) return
                } catch (e) {
                  sendJson(res, 502, { ok: false, error: 'in-process dispatch failed: ' + String((e && e.message) || e) })
                  return
                }
                // 未匹配（理论上不会发生——dshapi 的路由全注册了）则回退透传
                const kernelPath = '/api' + (rest.startsWith('/') ? rest : '/' + rest) + (url.search || '')
                try {
                  const token = await kernelTokenFor(cfg, actor)
                  const headers = { Authorization: 'token ' + token }
                  let bodyStr
                  if (req.method !== 'GET' && req.method !== 'HEAD') {
                    bodyStr = await readBody(req)
                    headers['Content-Type'] = 'application/json'
                  }
                  const upstream = await fetch(`http://127.0.0.1:${cfg.port}${kernelPath}`, {
                    method: req.method, headers, body: bodyStr,
                  })
                  const text = await upstream.text()
                  let json = null
                  try { json = JSON.parse(text) } catch { json = { ok: false, error: text.slice(0, 200) } }
                  sendJson(res, upstream.status, json)
                } catch (e) {
                  sendJson(res, 502, { ok: false, error: String((e && e.message) || e) })
                }
                return
              }

              // PATCH /repos/:o/:r/issues/:idx — 开/关工单
              if (req.method === 'PATCH' && parts[0] === 'repos' && parts[3] === 'issues' && parts.length === 5) {
                const [, owner, repo, , idx] = parts
                const body = JSON.parse((await readBody(req)) || '{}')
                const r = await kernelApi(cfg, actor, 'PATCH', `/repos/${owner}/${repo}/issues/${idx}`, { state: body.state === 'closed' ? 'closed' : 'open' })
                sendJson(res, r.status === 201 || r.status === 200 ? 200 : r.status, { ok: [200, 201].includes(r.status) })
                return
              }

              if (req.method === 'PUT' && rest === '/settings') {
                let patchBody = null
                try {
                  patchBody = JSON.parse((await readBody(req)) || '{}')
                } catch {
                  sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
                  return
                }
                const patch = engine.sanitizePatch(patchBody, effective())
                memoryPatch = { ...memoryPatch, ...patch }
                if (typeof patch.adminPassword === 'string' && patch.adminPassword) writePasswordFile(patch.adminPassword)
                if (ctx.settings && typeof ctx.settings.update === 'function') {
                  try {
                    await ctx.settings.update(SETTINGS_NS, patch)
                  } catch (e) {
                    logger.warn(`dsh-git-server: settings update 失败（仅本次进程生效）: ${(e && e.message) || e}`)
                  }
                }
                await requestReconcile()
                sendJson(res, 200, status())
                return
              }
              sendJson(res, 404, { ok: false, error: 'not found' })
            } catch (e) {
              try { sendJson(res, 500, { ok: false, error: String((e && e.message) || e) }) } catch {}
            }
          },
        })
      }, 'dsh-git-server: api route')
    } else {
      logger.warn('dsh-git-server: webServer 不可用，设置 API 未注册')
    }

    // ── 协调器心跳：兜住手改 settings.yaml / 意外退出的自动拉起 ───────────
    ctx.effect(() => {
      restartTimer = setInterval(() => {
        requestReconcile()
      }, 3000)
      return () => {
        disposed = true
        clearInterval(restartTimer)
        if (initialReconcileTimer) { clearTimeout(initialReconcileTimer); initialReconcileTimer = null }
        if (state.handle) state.handle.stop().catch(() => {})
      }
    }, 'dsh-git-server: reconciler + child process')
  },
}
