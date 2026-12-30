/**
 * dsh-an-shore · 岸
 *
 * 给 dsh-world 的鲸鲸开一个手机直连的极简聊天口。关键点：**端口开在 DSH 自己的进程里**，
 * 随 DSH 启停，不需要另起任何程序（没有 .bat、没有第二个 node 进程）。
 *
 * 两头都走 dsh-world 已经给出的口子，一行它的源码都不改：
 *   递话：读 worlds/<世界>/bridge.json 的 origin + sayPath + token，
 *        POST 过去（头 x-dsh-world-token），拿到 words.id。
 *   拿回话：监听 ctx.on('session/event')，用 words.id 认出「这句是我递进去的」，
 *        再从 assistant/message 里取她这一轮真正说出口的话，turn/end 收口。
 *        （判定规则照抄 dsh-world 自己的出站逻辑，见 lib/ecosystem/bridge/bridge.js）
 *
 * 手机地址形如 http://<局域网 IP>:8899/an/<secret>，App 会在后面拼 /chat。
 */
import http from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { gzipSync } from 'node:zlib'
import { Readable } from 'node:stream'
import { renameSync, readFileSync, existsSync, writeFileSync, appendFileSync, statSync, mkdirSync, readdirSync, openSync, closeSync, unlinkSync, realpathSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { networkInterfaces } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

import {garden} from './lib/garden-store.js'
import { createFeed, openOffice, pictures, routes, tripClock, tripInvitation } from './lib/postoffice.js'
import { createWorldProbe, validWorldId } from './lib/world.js'
import { clientManifest, readApk } from './lib/update-store.js'

export const name = 'dsh-an-shore'
export const inject = ['agents', 'sessions']

/**
 * 配置 schema 只给设置页用。宿主没解析到 schemastery 时不该连插件都起不来，
 * 所以用 require + try 兜住（profile 里是 hoisted 平铺，正常都能 require 到）。
 */
const pluginRequire = createRequire(import.meta.url)

/** 缩略图要 sharp；宿主没装就退回原图（相册会慢，但不至于不能用）。 */
let sharp
try {
  sharp = pluginRequire('sharp')
} catch {
  sharp = undefined
}
let Schema
try {
  const loaded = pluginRequire('schemastery')
  Schema = loaded?.default ?? loaded
} catch {
  Schema = undefined
}

export const Config = Schema
  ? Schema.object({
      worldId: Schema.string().default('default').description('接哪个 dsh-world 世界（默认 default）。多个世界时这是默认打开的那个。'),
      worldIds: Schema.array(Schema.string())
        .default([])
        .description('还可以切到哪些世界（多世界）。留空就只连 worldId 一个。'),
      host: Schema.string().default('127.0.0.1').description('默认只在本机监听。用手机连接请设置口令并配置监听地址。'),
      port: Schema.number().default(8899).description('监听端口。手机地址里的端口就是它。'),
      secret: Schema.string().default('').description('手机地址里那段口令；留空等于不设防。'),
      shoreLibrary: Schema.boolean().default(false).description('允许已授权 World 分享生活资料、记忆、家会话用量和模型管理'),
      shoreControl: Schema.boolean().default(false).description("允许本进程明确启用的 World 手机管理，需配置口令"),
      busyAfterSec: Schema.number().default(180).description('多少秒还没回话就告诉她「她在忙」（不发话，只改页面上的提示）。'),
      replyTimeoutSec: Schema.number().default(600).description('最多等多少秒，超过就报「等了太久」。'),
      pageTitle: Schema.string().default('岸').description('页头那个名字。'),
      tunnel: Schema.string()
        .default('')
        .description("跨网用的隧道：'cloudflare' = 启动时自动拉 cloudflared 开一条 quick tunnel（地址每次变）；'' = 只留局域网。"),
      cloudflaredPath: Schema.string().default('').description('cloudflared.exe 的路径；留空就找 <插件目录>/bin 和本机已知位置。'),
    })
  : undefined

const DEFAULTS = {
  worldId: 'default',
  worldIds: [],
  // 默认只绑本机；要局域网/公网用，配置里显式写 0.0.0.0。
  host: '127.0.0.1',
  port: 8899,
  secret: '',
  busyAfterSec: 180,
  replyTimeoutSec: 600,
  pageTitle: '岸',
  tunnel: '',
  cloudflaredPath: '',
}

const RESULT_KEEP_MS = 30 * 60_000
// 手机重试时可能已经被服务端接收，只是响应在路上丢了。客户端带来的
// clientId 在这里做一层幂等保护，避免「点一次，鱼收到两次」。
const IDEMPOTENCY_KEEP_MS = 24 * 60 * 60_000
const IDEMPOTENCY_MAX = 2000
const MAX_PROXY_BUFFER = 16 * 1024 * 1024

function usableTunnelSecret(value) {
  const secret = String(value ?? '').trim()
  if (secret.length < 12 || secret.length > 128) return false
  if (/^[<{].*[>}]$/.test(secret) || /^(your[-_ ]?secret|change[-_ ]?me|replace[-_ ]?me)$/i.test(secret)) return false
  return /^[A-Za-z0-9._~-]+$/.test(secret)
}
/** 每个世界的排队上限：出故障时不能让队列无限长下去。 */
const MAX_QUEUE_PER_WORLD = 20

export function apply(ctx, config = {}) {
  const opts = { ...DEFAULTS, ...(config ?? {}) }
  if (!validWorldId(opts.worldId)) {
    ctx.logger?.error?.(`[dsh-an-shore] worldId 非法：${JSON.stringify(opts.worldId)}，插件不启动`)
    return
  }
  const rawLog = {
    info: (message) => (ctx.logger?.info ? ctx.logger.info(message) : console.info(message)),
    warn: (message) => (ctx.logger?.warn ? ctx.logger.warn(message) : console.warn(message)),
    error: (message) => (ctx.logger?.error ? ctx.logger.error(message) : console.error(message)),
  }
  /**
   * 口令不进日志：手机地址是给人看的，但日志会被翻、被截图、被收集。
   * 所有经这里的消息把路径里的口令段换成 ***，控制台和页面照常显示完整地址。
   */
  const log = (() => {
    const mask = (msg) => opts.secret ? String(msg).split(`/an/${opts.secret}`).join('/an/***') : String(msg)
    const wrap = (fn) => (msg) => fn(mask(msg))
    return { info: wrap(rawLog.info), warn: wrap(rawLog.warn), error: wrap(rawLog.error) }
  })()

  /**
   * DSH 0.3.0-rc.1 起，宿主 webserver 默认要求已认证 Peer，连插件自己的回环上游请求也先过
   * connection.authentication。这里用只在内存里的随机秘密注册一个 provider，并创建归属本插件
   * 作用域的 owner Peer；只给插件发往 dsh-world 的请求加内部头。手机入站头另有白名单，不会
   * 透传这个头。旧宿主没有 connection.authentication 时保持原来的直连方式。
   */
  let hostAuth
  if (typeof ctx.inject === 'function') {
    const header = 'x-dsh-an-shore-host-peer'
    const token = randomBytes(32).toString('hex')
    ctx.inject(['connection', 'connection.authentication'], (scope) => {
      const connection = scope?.connection
      const authentication = connection?.authentication
      if (typeof connection?.createPeer !== 'function' || typeof authentication?.register !== 'function') return
      let peer
      let stopped = false
      let unregister
      const stop = async () => {
        if (stopped) return
        stopped = true
        if (hostAuth?.peer === peer) hostAuth = undefined
        try { await unregister?.() } catch { /* scope 可能已清理 */ }
        try { await peer?.dispose?.() } catch { /* scope 可能已释放 Peer */ }
      }
      try {
        peer = connection.createPeer({ principal: { kind: 'owner' }, interactions: 'none' })
        if (!peer || peer.signal?.aborted) throw new Error('宿主没有给出可用的 Peer')
        unregister = authentication.register({
          authenticate(request) {
            if (stopped || peer.signal.aborted) return undefined
            const supplied = headerValue(request?.headers, header)
            if (!sameSecret(supplied, token)) return undefined
            return peer
          },
        })
        hostAuth = { header, token, peer }
        if (typeof scope?.effect === 'function') scope.effect(() => stop, 'dsh-an-shore 宿主鉴权')
        else if (typeof ctx.effect === 'function') ctx.effect(() => stop, 'dsh-an-shore 宿主鉴权')
      } catch (error) {
        void stop()
        log.warn('[dsh-an-shore] 宿主鉴权通道没能注册，沿用旧宿主直连：' + (error?.message ?? error))
      }
    })
  }
  function fetchWorld(input, init = {}) {
    if (!hostAuth) return fetch(input, init)
    const headers = new Headers(init.headers)
    headers.set(hostAuth.header, hostAuth.token)
    return fetch(input, { ...init, headers })
  }

  const world = createWorldProbe()
  /**
   * 多世界：请求里用 ?w=<worldId> 指定，没给就用配置里的默认那个。
   * 用 AsyncLocalStorage 存，省得把 worldId 顺着二十来个函数签名一路传下去。
   */
  const worldCtx = new AsyncLocalStorage()
  function worldId() {
    const picked = worldCtx.getStore()
    return typeof picked === 'string' && picked ? picked : opts.worldId
  }
  // Optional in-process, read-only day sharing. A separate service, no console credentials.
  function dayProvider(id) {
    if (!usableTunnelSecret(opts.secret) || !configuredWorlds().includes(id)) return
    const root = Reflect.get(ctx, Symbol.for('cordis.root')) ?? ctx.root
    return root?.get?.('dshWorldShoreDay')?.get?.(id)
  }
  function watchProvider(id){
    if(opts.shoreControl!==true||!usableTunnelSecret(opts.secret)||!configuredWorlds().includes(id))return
    const root=Reflect.get(ctx,Symbol.for('cordis.root'))??ctx.root
    return root?.get?.('dshWorldShoreControl')?.get?.(id)
  }
  const pluginDir = dirname(fileURLToPath(import.meta.url))
  /**
   * 页面每次按 mtime 重读：改 lib/page.html 不用重启 DSH，也不用等插件重新加载。
   */
  let pageCache = { at: -1, text: '' }
  function pageText() {
    // 页面可以是单文件旧包，也可以把新增模块拆到 lib 目录。
    // 可选模块缺失时仍返回主页面，不能因为一个体验模块没随包带上就白屏。
    const files = ['page.html', 'shore.css', 'attachments.css', 'interactions.css', 'outbox.css', 'journey.js', 'outbox.js', 'attachments.js', 'post.js', 'post.css', 'garden.js', 'garden.css'].map(name => join(pluginDir, 'lib', name))
    try {
      const mtime = files.map(file => {
        try { return statSync(file).mtimeMs } catch { return 0 }
      }).join('/')
      if (mtime !== pageCache.at) {
        const readOptional = (file) => {
          try { return readFileSync(file, 'utf8') } catch { return '' }
        }
        const html = readFileSync(files[0], 'utf8')
        if (!html.trim()) throw new Error('empty page')
        const [css, attachmentsCss, interactionsCss, outboxCss, journey, outbox, attachments, post, postCss, lifeJs, lifeCss] = files.slice(1).map(readOptional)
        pageCache = { at: mtime, text: html.replace('/*SHORE_CSS*/', () => [css, attachmentsCss, interactionsCss, outboxCss, postCss, lifeCss].filter(Boolean).join('\n'))
          .replace('/*SHORE_GARDEN*/',()=>lifeJs).replace('/*SHORE_POST*/', () => post.replace('/*SHORE_ROUTES*/[]',()=>JSON.stringify(routes))).replace('/*SHORE_JOURNEY*/', () => journey).replace('/*SHORE_OUTBOX*/', () => outbox)
          .replace('/*SHORE_ATTACHMENTS*/', () => attachments) }
      }
      return pageCache.text
    } catch {
      return '<!doctype html><meta charset="utf-8"><body style="background:#0b1018;color:#d6e2ef;font:15px sans-serif;padding:24px">页面文件读不出来：lib/page.html</body>'
    }
  }
  /**
   * 小屋低画质补丁（注入到 room-lite 页面 head 里的那段脚本）。
   * 同样按 mtime 重读：改 lib/room-lite.js 不用重启 DSH，手机上重开一次小屋就是新的。
   */
  let liteCache = { at: -1, text: '' }
  function liteScript() {
    const file = join(pluginDir, 'lib', 'room-lite.js')
    try {
      const mtime = statSync(file).mtimeMs
      if (mtime !== liteCache.at) liteCache = { at: mtime, text: readFileSync(file, 'utf8') }
      return liteCache.text
    } catch {
      return '/* lib/room-lite.js 读不出来，本次按原画质跑 */'
    }
  }
  const base = opts.secret ? `/an/${opts.secret}` : '/an'
  const busyAfterMs = Math.max(1, opts.busyAfterSec) * 1000
  const replyTimeoutMs = Math.max(5, opts.replyTimeoutSec) * 1000

  /** 待取的回答：手机不能一直挂着一条连接，所以贴上去只回编号，结果另取。 */
  const jobs = new Map()
  const IDEMPOTENCY_FILE = join(world.dshHome, 'an-shore-idempotency.json')
  const idempotency = new Map()
  try {
    const parsed = JSON.parse(readFileSync(IDEMPOTENCY_FILE, 'utf8'))
    const now = Date.now()
    if (Array.isArray(parsed)) {
      for (const pair of parsed) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[1]?.at) continue
        if (now - Number(pair[1].at) <= IDEMPOTENCY_KEEP_MS) idempotency.set(pair[0], pair[1])
      }
    }
  } catch { /* 首次启动或旧版本没有幂等记录 */ }

  let saveTimer
  function saveIdempotency(strict = false) {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = undefined
    try {
      const temp = IDEMPOTENCY_FILE + '.tmp'
      writeFileSync(temp, JSON.stringify([...idempotency].slice(-IDEMPOTENCY_MAX)) + '\n', 'utf8')
      renameSync(temp, IDEMPOTENCY_FILE)
      return true
    } catch (error) {
      log.warn(`[dsh-an-shore] 幂等记录没存下来：${error?.message ?? error}`)
      if (strict) throw error
      return false
    }
  }

  function rememberIdempotency(key, value) {
    if (!key) return
    const before = value.status === 'queued' || value.kind === 'group' ? new Map(idempotency) : null
    idempotency.delete(key)
    idempotency.set(key, { ...value, at: Date.now() })
    while (idempotency.size > IDEMPOTENCY_MAX) idempotency.delete(idempotency.keys().next().value)
    if (value.status === 'queued' || value.kind === 'group') {
      try { saveIdempotency(true) }
      catch (error) {
        idempotency.clear()
        for (const [savedKey, record] of before) idempotency.set(savedKey, record)
        throw Object.assign(new Error('无法可靠保存发送编号，消息未递交'), { persistence: true, cause: error })
      }
    }
    else if (!saveTimer) saveTimer = setTimeout(saveIdempotency, 120)
  }

  /** 返回仍然有效的旧 job。进程重启后，已完成结果也可以重新挂回 jobs。 */
  function existingJob(key) {
    if (!key) return undefined
    const record = idempotency.get(key)
    if (!record || Date.now() - Number(record.at || 0) > IDEMPOTENCY_KEEP_MS) {
      if (record) { idempotency.delete(key); saveIdempotency() }
      return undefined
    }
    if (record.kind !== 'job' || typeof record.id !== 'string') return undefined
    const live = jobs.get(record.id)
    if (live) { live.deduped = true; return live }
    const terminal = record.status === 'done' || record.status === 'error'
    const restored = { ...record, status: terminal ? record.status : 'error', busy: false,
      handed: record.handed === true || record.status === 'done',
      uncertain: terminal ? record.uncertain === true : record.handed !== true,
      error: terminal ? record.error : '岸重新启动过，送达状态待确认。请先查看聊天记录。', deduped: true }
    jobs.set(record.id, restored)
    return restored
  }

  function restoreResult(id) {
    for (const [key, record] of idempotency) {
      if (record.kind === 'job' && record.id === id && record.world === worldId()) return existingJob(key)
    }
  }
  const digest = text => createHash('sha256').update(text).digest('hex')
  function checkMessage(text) {
    if (Array.from(text).length > 2000) throw new Error('每条消息最多 2000 字，请分开发送')
    return text
  }
  /**
   * 每个世界一条独立车道：自己一个队列、一个「在等回复」的 job。
   * 在 A 世界发的消息不会因为切到 B 就串线。
   */
  const lanes = new Map()
  function laneOf(wid = worldId()) {
    let lane = lanes.get(wid)
    if (!lane) {
      lane = { queue: [], inflight: undefined, seq: 0 }
      lanes.set(wid, lane)
    }
    return lane
  }

  /** 配置里所有世界的 id（默认世界永远在里面）。 */
  function configuredWorlds() {
    const extra = Array.isArray(opts.worldIds) ? opts.worldIds : []
    return Array.from(new Set([opts.worldId, ...extra])).filter((id) => validWorldId(id))
  }

  /**
   * 反查一个会话属于哪个世界。
   * session/event 是全局的，没有请求上下文，只能拿 session.id 去比各世界的家会话。
   * 比不到就返回 undefined —— 那多半不是她的会话，别乱认领。
   *
   * 这个函数每个 session 事件都会跑一次，所以命中过的缓存起来（只缓存命中：
   * 没命中的可能是刚建的新会话，下次也许就命中了）。
   */
  const sessionWorldCache = new Map()
  function worldOfSession(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return undefined
    if (sessionWorldCache.has(sessionId)) {
      const hit = sessionWorldCache.get(sessionId)
      if (world.homeSessionId(hit) === sessionId) return hit
      sessionWorldCache.delete(sessionId)
    }
    for (const id of configuredWorlds()) {
      if (world.homeSessionId(id) === sessionId) {
        sessionWorldCache.set(sessionId, id)
        return id
      }
    }
    return undefined
  }
  /** 她主动找你、或者没有对应问题的回话，进这里等页面来取。 */
  /** 她主动找你说的话，按世界分开：切到另一条鱼时不能看到这条鱼的话。 */
  const inboxes = new Map()
  function inboxOf(wid = worldId()) {
    let box = inboxes.get(wid)
    if (!box) {
      box = { items: [], seq: 0 }
      inboxes.set(wid, box)
    }
    return box
  }

  /**
   * 能从手机上改的设置：静态配置是默认值，改了之后落一份到
   * $DSH_HOME/an-shore-settings.json，下次启动以文件为准。
   */
  const SETTINGS_FILE = join(world.dshHome, 'an-shore-settings.json')
  const settings = { tunnel: opts.tunnel, pageTitle: opts.pageTitle, background: '', listen: false }
  try {
    const saved = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    if (saved?.tunnel === '' || saved?.tunnel === 'cloudflare') settings.tunnel = saved.tunnel
    if (typeof saved?.pageTitle === 'string' && saved.pageTitle.trim()) settings.pageTitle = saved.pageTitle.trim()
    if (typeof saved?.background === 'string') settings.background = saved.background
    // 她在别处（QQ、生活线唤醒）真正说出口的话，要不要也推到手机上
    if (typeof saved?.listen === 'boolean') settings.listen = saved.listen
  } catch {
    /* 没有或者坏了就用配置里的默认值 */
  }

  function saveSettings() {
    try {
      writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n', 'utf8')
      return true
    } catch (error) {
      log.warn(`[dsh-an-shore] 设置没存下来：${error?.message ?? error}`)
      return false
    }
  }

  /**
   * 群聊：把几条鱼放进同一个会话。
   *
   * 每条鱼仍然是独立的世界（独立上下文、独立记忆、独立家会话），
   * 群只是「这句话投给谁」的集合。所以它能做到的极限是：
   * 你说一句，被叫到的鱼各自回；**鱼之间看不到彼此**。
   *
   * 两份文件：
   *   an-shore-groups.json        群定义（id / 名字 / 成员世界）
   *   an-shore-group-<id>.jsonl   这个群的聊天记录（独立一份，不进任何一条鱼的记录）
   */
  const GROUPS_FILE = join(world.dshHome, 'an-shore-groups.json')

  /** 读群定义。坏文件当成没有，不让一个烂 json 把整个插件带下去。 */
  function readGroups() {
    try {
      const raw = readFileSync(GROUPS_FILE, 'utf8')
      const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
      const list = Array.isArray(parsed?.groups) ? parsed.groups : []
      // 群 id 会被拼进文件名，必须是合法标识符
      return list.filter((g) => g && typeof g.id === 'string' && validWorldId(g.id))
    } catch {
      return []
    }
  }

  function saveGroups(list) {
    writeFileSync(GROUPS_FILE, JSON.stringify({ groups: list }, null, 2) + '\n', 'utf8')
  }

  function groupOf(id) {
    if (!validWorldId(id)) return undefined
    return readGroups().find((g) => g.id === id)
  }

  function groupLogFile(gid) {
    return join(world.dshHome, `an-shore-group-${gid}.jsonl`)
  }

  /** 往群记录里接一条。写失败只记日志——聊天的正事不能被记录拖住。 */
  function appendGroupLog(gid, entry) {
    try {
      appendFileSync(groupLogFile(gid), `${JSON.stringify(entry)}\n`, 'utf8')
    } catch (error) {
      log.warn(`[dsh-an-shore] 写群记录失败：${error?.message ?? error}`)
    }
  }

  /** 读群记录（取尾巴，最多 1000 条）。 */
  function readGroupLog(gid, limit = 200) {
    try {
      const raw = readFileSync(groupLogFile(gid), 'utf8')
      // 群里存了思考过程，单行可能很长；这里按行切，坏的跳过
      const lines = raw.split('\n')
      const tail = lines.slice(-limit)
      const out = []
      for (const one of tail) {
        if (!one) continue
        try {
          const parsed = JSON.parse(one)
          if (parsed && typeof parsed === 'object') out.push(parsed)
        } catch {
          /* 半行（写到一半）跳过 */
        }
      }
      return out
    } catch {
      return []
    }
  }

  /**
   * 聊天历史不用自己另存——dsh-world 的 `worlds/<id>/conversations/` 就是全量，
   * 而且连 QQ 那边的一起记着。这里只留一个按天取键的小工具。
   */
  function dayKey(at) {
    const d = new Date(at)
    const two = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
  }

  // One shared, bounded feed per world. Only references are transmitted.
  const feed = createFeed()
  const gardenBook=garden(world.dshHome)
  const office = openOffice(world.dshHome, feed.emit)
  const trips = tripClock(office, Date.now, setTimeout, clearTimeout,
    () => log.warn('[岸] 无法读取出游记录，将稍后重试'))
  ctx.effect(() => {
    for(const id of configuredWorlds())trips.arm(id)
    return () => { trips.close(); feed.close() }
  }, '岸 · 出游回信')

  /**
   * 读屏幕 / 代操作。
   *
   * App 里那个无障碍服务把当前界面压成很小的节点树 POST 过来，我们存最近一份；
   * 要操作时反过来由这边排队下发指令，App 取走执行、回一条回执。
   *
   * 只留「此刻的屏幕」：界面快照没有历史价值，留多份只会越存越大、还会把
   * 用户以前看过的东西一直留着。
   */
  const a11y = {
    snapshot: undefined,   // 最近一次上报的界面
    seenAt: 0,             // 最后一次收到上报的时间
    queue: [],             // 待下发的指令
    running: [],           // 最近下发过的指令与它们的回执
    seq: 0,
    error: undefined,
  }

  /** 把网页/AI 递过来的一条要求翻成给 App 的指令；认不出来的返回 undefined。 */
  function a11yCommand(input) {
    if (!input || typeof input !== 'object') return undefined
    const act = String(input.act ?? input.action ?? '')
    const id = `a${++a11y.seq}`
    const one = { id, act, at: Date.now() }
    // 坐标上限：屏幕再大也到不了两万；不设的话 AI 传个离谱数字，App 那边白点一下
    const MAX_COORD = 20000
    // 文字上限：ACTION_SET_TEXT 塞几万字会直接卡住输入法
    const MAX_TEXT = 2000
    if (act === 'click') {
      const x = Math.round(Number(input.x))
      const y = Math.round(Number(input.y))
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) return undefined
      if (x > MAX_COORD || y > MAX_COORD) return undefined
      one.x = x
      one.y = y
      return one
    }
    if (act === 'clickText') {
      const text = String(input.text ?? '').trim().slice(0, MAX_TEXT)
      if (!text) return undefined
      one.text = text
      return one
    }
    if (act === 'input') {
      const text = String(input.text ?? '').slice(0, MAX_TEXT)
      if (!text) return undefined
      one.text = text
      return one
    }
    if (act === 'back' || act === 'home') return one
    if (act === 'scroll') {
      // 走 performAction 而不是手势：华为把注入的滑动当 fling 掐掉，
      // 手指滑动那条路不可靠，滚动得用这条。
      one.dir = String(input.dir ?? '') === 'up' ? 'up' : 'down'
      return one
    }
    if (act === 'swipe') {
      const nums = ['x1', 'y1', 'x2', 'y2'].map((k) => Math.round(Number(input[k])))
      if (nums.some((n) => !Number.isFinite(n))) return undefined
      one.x1 = nums[0]
      one.y1 = nums[1]
      one.x2 = nums[2]
      one.y2 = nums[3]
      one.ms = Math.max(60, Math.min(2000, Number(input.ms) || 300))
      return one
    }
    return undefined
  }

  /**
   * 用 adb 在手机上滑一下。
   *
   * 为什么不用无障碍手势：华为的触摸检测会把「注入的滑动」当成 fling 掐掉
   * （logcat: HiTouch_PressGestureDetector / SCENE_GESTURE_FLING）——
   * dispatchGesture 返回成功、回调也说成功，但界面纹丝不动。
   * adb input swipe 走 InputManager，不经过那层，所以抖音这种自绘滑动只能靠它。
   *
   * 手动验证过：同一个坐标，无障碍 swipe 后界面文字 0 条变化，
   * adb input swipe 后 4 条变化。
   */
  function adbSwipe(x1, y1, x2, y2, ms) {
    const adb = String(opts.adbPath || 'adb')
    const device = opts.adbDevice || firstAdbDevice(adb)
    if (!device) return { ok: false, why: '没有连着 adb 设备' }
    try {
      const r = spawnSync(adb, [
        '-s', device, 'shell', 'input', 'swipe',
        String(Math.round(x1)), String(Math.round(y1)),
        String(Math.round(x2)), String(Math.round(y2)),
        String(Math.max(80, Math.min(2000, Number(ms) || 300))),
      ], { encoding: 'utf8', timeout: 8000 })
      if (r.status === 0 && !r.error) return { ok: true, device }
      return { ok: false, why: (String(r.stderr || r.stdout || '')).trim().slice(0, 120) || `exit ${r.status}` }
    } catch (error) {
      return { ok: false, why: error?.message ?? 'adb 调用失败' }
    }
  }

  /** 找一台 ready 的设备（优先 tcp 的，也就是无线连的那台）。 */
  function firstAdbDevice(adb) {
    try {
      const r = spawnSync(adb, ['devices'], { encoding: 'utf8', timeout: 5000 })
      const lines = String(r.stdout || '').split('\n').slice(1)
      const ready = []
      for (const line of lines) {
        const parts = line.trim().split(/\s+/)
        if (parts.length >= 2 && parts[1] === 'device') ready.push(parts[0])
      }
      return ready.find((one) => one.includes(':')) || ready[0] || ''
    } catch {
      return ''
    }
  }

  /**
   * 用 adb 滑一屏（scroll 的可靠版本）。
   *
   * performAction(ACTION_SCROLL_FORWARD) 只对标准可滚控件有效；
   * 抖音那种自绘竖向流返回 false。所以 scroll 也走 adb 滑屏。
   */
  function adbScroll(dir) {
    const adb = String(opts.adbPath || 'adb')
    const device = opts.adbDevice || firstAdbDevice(adb)
    if (!device) return { ok: false, why: '没有连着 adb 设备' }
    let w = 1080
    let h = 2400
    try {
      const r = spawnSync(adb, ['-s', device, 'shell', 'wm', 'size'], { encoding: 'utf8', timeout: 5000 })
      const m = /(\d+)\s*x\s*(\d+)/.exec(String(r.stdout || ''))
      if (m) {
        w = Number(m[1])
        h = Number(m[2])
      }
    } catch {
      /* 拿不到就用默认尺寸 */
    }
    const cx = Math.round(w / 2)
    const up = dir === 'up'
    // 从下往上滑 = 看下面的内容；从上往下滑 = 往回滚
    const y1 = up ? Math.round(h * 0.3) : Math.round(h * 0.72)
    const y2 = up ? Math.round(h * 0.72) : Math.round(h * 0.3)
    return adbSwipe(cx, y1, cx, y2, 320)
  }

  /** 把一次屏幕快照说成人能读的一段话（给工具的渲染用）。 */
  function a11yScreenText(value) {
    if (!value || !value.alive) return value?.note ?? '手机那边没在报屏幕'
    const nodes = Array.isArray(value.nodes) ? value.nodes : []
    const lines = [`前台：${value.pkg || '未知'}`, `控件 ${nodes.length} 个：`]
    for (const n of nodes.slice(0, 80)) {
      const b = Array.isArray(n.b) ? n.b : [0, 0, 0, 0]
      const cx = Math.round((Number(b[0]) + Number(b[2])) / 2)
      const cy = Math.round((Number(b[1]) + Number(b[3])) / 2)
      const label = n.t || n.d || ''
      lines.push(`- ${label ? `${label} ` : ''}[${n.c || '?'}] 中心(${cx},${cy})${n.k ? ' 可点' : ''}`)
    }
    return lines.join('\n')
  }

  /**
   * 给她两只手：看屏幕、按一下。
   *
   * 全局注册而不是挂在某个会话上，因为「岸」是跟着世界走的，不绑某一个聊天。
   * 手机那边没开无障碍时这两个工具会明确说「没在报屏幕」，不会静默失败、更不会乱点。
   *
   * tools 是可选依赖（ctx.get 而不是 inject）：没这个服务时最多是少两个工具，
   * 不该连手机聊天、读屏、全部路由一起不加载。
   */
  const toolsService = typeof ctx.get === 'function' ? ctx.get('tools') : undefined
  if (toolsService && typeof toolsService.register === 'function') {
    const phoneTools = [
      {
        name: 'phone_screen',
        description:
          '看当前手机上显示的界面：返回前台应用的包名，以及界面上能读、能点的控件（带屏幕坐标和中心点）。只有手机上的「岸」开着无障碍服务时才拿得到内容。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: {
          schema: {
            type: 'object',
            properties: {
              alive: { type: 'boolean', description: '手机那边是不是在报屏幕' },
              pkg: { type: 'string', description: '前台应用包名' },
              nodes: { type: 'array', description: '界面上的控件', items: { type: 'object' } },
              note: { type: 'string', description: '拿不到时的说明' },
            },
          },
          render: (args, value) => [{ type: 'text', text: a11yScreenText(value) }],
        },
        async execute() {
          const alive = a11y.seenAt ? Date.now() - a11y.seenAt < 15000 : false
          const snap = a11y.snapshot
          if (!alive || !snap) {
            return {
              alive: false,
              pkg: '',
              nodes: [],
              note: '手机那边没在报屏幕：确认「岸」的无障碍服务开着、App 在前台',
            }
          }
          return { alive: true, pkg: snap.pkg ?? '', nodes: snap.nodes ?? [] }
        },
      },
      {
        name: 'phone_act',
        description:
          '在手机上做一次操作：按坐标点、按文字点、往输入框打字、返回、回首页、滚动/滑动页面。滑动类会优先走 adb（华为会拦掉无障碍注入的手势，dispatchGesture 报成功但界面不动），没有 adb 时才退回无障碍手势。先用 phone_screen 看清界面再决定点哪。',
        parameters: {
          type: 'object',
          properties: {
            act: {
              type: 'string',
              enum: ['click', 'clickText', 'input', 'back', 'home', 'scroll', 'swipe'],
              description: '要做的动作',
            },
            dir: { type: 'string', description: 'scroll 用：down（看下面的内容，默认）或 up（往回滚）' },
            x: { type: 'number', description: 'click 用：屏幕横坐标' },
            y: { type: 'number', description: 'click 用：屏幕纵坐标' },
            text: { type: 'string', description: 'clickText 用：要点的文字；input 用：要打的字' },
            x1: { type: 'number', description: 'swipe 用：起点横坐标（不可靠，优先用 scroll）' },
            y1: { type: 'number', description: 'swipe 用：起点纵坐标（不可靠，优先用 scroll）' },
            x2: { type: 'number', description: 'swipe 用：终点横坐标（不可靠，优先用 scroll）' },
            y2: { type: 'number', description: 'swipe 用：终点纵坐标（不可靠，优先用 scroll）' },
            ms: { type: 'number', description: 'swipe 用：滑多久（毫秒），默认 300' },
          },
          required: ['act'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean', description: '做成了没有' },
              note: { type: 'string', description: '结果说明' },
            },
          },
          render: (args, value) => [{ type: 'text', text: value?.note ?? (value?.ok ? '做到了' : '没做成') }],
        },
        async execute(input) {
          const cmd = a11yCommand(input)
          if (!cmd) {
            return { ok: false, note: '参数不对：act 只能是 click / clickText / input / back / home / scroll / swipe' }
          }
          // 滑动类优先走 adb：华为会把无障碍注入的手势当 fling 掐掉，
          // dispatchGesture 报成功但界面不动（抖音就是重灾区）。
          // adb input swipe 走 InputManager，不被拦；不通再退回无障碍，至少试过。
          let why = ''
          if (cmd.act === 'swipe') {
            const one = adbSwipe(cmd.x1, cmd.y1, cmd.x2, cmd.y2, cmd.ms)
            if (one.ok) return { ok: true, note: '滑了（走 adb）' }
            why = one.why || 'adb 滑不动'
          }
          if (cmd.act === 'scroll') {
            const one = adbScroll(cmd.dir)
            if (one.ok) return { ok: true, note: `滚了一屏（走 adb，${cmd.dir || 'down'}）` }
            why = one.why || 'adb 滚不动'
          }
          if (!a11y.seenAt || Date.now() - a11y.seenAt > 60000) {
            return {
              ok: false,
              note: why
                ? `${why}；手机那边也没在报屏幕（确认无障碍服务开着、岸在前台）`
                : '手机那边没在报屏幕：确认无障碍服务开着、岸在前台',
            }
          }
          cmd.by = '她'
          a11y.queue.push(cmd)
          if (a11y.queue.length > 20) a11y.queue.splice(0, a11y.queue.length - 20)
          // 等回执：手机 800ms 一跳，最多等 6 秒；等不到就说等不到，不假装成功
          const started = Date.now()
          while (Date.now() - started < 6000) {
            const done = a11y.running.find((one) => one.id === cmd.id && one.doneAt)
            if (done) return { ok: !!done.ok, note: done.ok ? '做到了' : done.note || '没做到' }
            await new Promise((resolve) => setTimeout(resolve, 200))
          }
          // 超时了必须把这条从队列里摘掉。留着的话，App 稍后连上会照样执行，
          // 而这边已经告诉她「没做成」——她会重试，于是同一个按钮点两下。
          const at = a11y.queue.indexOf(cmd)
          if (at >= 0) a11y.queue.splice(at, 1)
          return { ok: false, note: '等回执超时了（手机可能不在线，或界面没响应）' }
        },
      },
    ]
    ctx.effect(() => {
      const disposers = []
      for (const def of phoneTools) {
        try {
          disposers.push(toolsService.register(def))
        } catch (error) {
          log.warn(`[dsh-an-shore] 注册工具 ${def.name} 失败：${error?.message ?? error}`)
        }
      }
      return () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* 已经卸掉了 */
          }
        }
      }
    })
  }

  /**
   * 结算：这个 job 不再等回话了。终态只有 done / error 两种。
   * 清计时器、放开车道、把它从队列里也摘掉（还没被取走的排队项也要摘，
   * 否则它既不在 inflight 也不会再被 pump 取，成了谁也不管的孤儿）。
   */
  function settle(job, patch) {
    Object.assign(job, patch, { at: Date.now() })
    delete job.committedThought
    delete job.liveThought
    if(job.status==='error')delete job.thought
    if (job.timer) clearTimeout(job.timer)
    if (job.busyTimer) clearTimeout(job.busyTimer)
    job.timer = undefined
    job.busyTimer = undefined
    if (job.dedupeKey) {
      rememberIdempotency(job.dedupeKey, {
        kind: 'job', id: job.id, world: job.world, status: job.status,
        reply: job.reply?.slice(0, 32000), fingerprint: job.fingerprint, error: job.error?.slice(0, 500),
        handed: job.handed === true, uncertain: job.uncertain === true, cancelled: job.cancelled === true,
      })
    }
    const lane = laneOf(job.world)
    if (lane.inflight === job) lane.inflight = undefined
    dropFromQueue(lane, job)
    // 群里的答复不弹手机通知：三条鱼各回一句就是三条通知，太吵。
    // 单聊照旧推。
    if(job.gardenId){
      try{gardenBook.reply(job.world,job.gardenId,job.stamp,patch?.status==='done'?patch.reply:null)}catch{log.warn('手账回复未保存')}
    }
    if (job.tripId) {
      // A writing request belongs only to the active trip. It never produces a chat notification.
      if (patch?.status === 'done' && patch.reply) {
        try { office.seal(job.world,job.tripId,patch.reply) }
        catch { log.warn('[岸] 旅途短笺未保存，保留原行程') }
      }
    } else if (patch?.status === 'done' && patch.reply && !job.group) feed.emit(job.world ?? worldId(), 'reply', job.id)
    // 群聊：把这条鱼的答复（连她想的过程）记进群记录。
    // 群记录单独一份，不进她自己的单聊记录——所以她在群里说过的话，
    // 回头在单聊里翻不到，这是有意的（两个场合的话不该互相污染）。
    if (job.group) {
      const wid = job.world ?? worldId()
      if (patch?.status === 'done' && patch.reply) {
        appendGroupLog(job.group, {
          at: Date.now(),
          who: wid,
          name: world.bridge(wid)?.name ?? wid,
          text: patch.reply,
          thought: job.thought ?? '',
        })
      } else if (patch?.status === 'error') {
        appendGroupLog(job.group, {
          at: Date.now(),
          who: wid,
          name: world.bridge(wid)?.name ?? wid,
          error: String(patch.error ?? '出错了').slice(0, 400),
        })
      }
    }
    pump(job.world)
  }

  /** 把某个 job 从车道队列里删掉（还在排队就被放弃时用）。 */
  function dropFromQueue(lane, job) {
    const at = lane.queue.indexOf(job)
    if (at >= 0) lane.queue.splice(at, 1)
  }

  /** 递一句进她的家。返回 dsh-world 给的 words.id。 */
  async function hand(text, wid = worldId()) {
    const door = world.bridge(wid)
    if (!door) throw new Error('找不到 bridge.json：她的世界生活线没开，或 dsh-world 没开 bridge')
    let res
    try {
      res = await fetchWorld(new URL(door.sayPath, door.origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-world-token': door.token },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(20_000),
      })
    } catch (error) {
      error.uncertain = true
      throw error
    }
    if (res.status === 403) throw new Error('递话口不认令牌（她那边刚重启过？等几秒再发）')
    if (res.status === 503) throw new Error('她的家没开：世界生活线没启动')
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      const error = new Error(body?.error ?? `HTTP ${res.status}`)
      error.uncertain = res.status >= 500
      throw error
    }
    if (!body?.id) {
      const error = new Error('递话口没给编号')
      error.uncertain = true
      throw error
    }
    return String(body.id)
  }

  /**
   * 递话进去之后、words.id 还没回来之前，她那边可能已经把 user/message 发过来了
   * （bridge 收到就立刻播事件，而 hand() 要等 HTTP 202 才拿到 id）。这时 job.wordsId
   * 还是空的，认领比对必然落空，这条消息就再也没人认领、这一问永远等不到回答。
   * 所以先按会话把「暂时无主的 user/message」记下来，wordsId 一到就补认。
   */
  const unclaimed = new Map()
  const UNCLAIMED_KEEP_MS = 60_000
  const UNCLAIMED_MAX = 20

  function rememberUnclaimed(sid, messageId, wid) {
    if (!sid || !messageId) return
    unclaimed.set(`${wid}:${messageId}`, { sid, wid, at: Date.now() })
    // 只留最近一批：Map 按插入顺序迭代，第一个就是最老的，不用排序。
    while (unclaimed.size > UNCLAIMED_MAX) {
      const oldest = unclaimed.keys().next()
      if (oldest.done) break
      unclaimed.delete(oldest.value)
    }
  }

  /** wordsId 拿到后补认：这条消息如果是刚才那条无主的，就认到 job 上。 */
  function claimLate(job, wid) {
    if (!job.wordsId) return
    for (const [key, one] of unclaimed) {
      if (one.wid !== wid) continue
      if (key.slice(wid.length + 1) !== job.wordsId) continue
      unclaimed.delete(key)
      job.admitted = true
      job.sessionId = one.sid
      return
    }
  }

  async function pump(wid = worldId()) {
    const lane = laneOf(wid)
    if (lane.inflight || !lane.queue.length) return
    // 已经关掉了就别再往下递：stop 之后 in-flight 的 hand 回来不能继续排程
    if (disposed) return
    const job = lane.queue.shift()
    if(job.tripId && Date.now()>=job.backAt){
      settle(job,{status:'error',error:'行程已结束'})
      return
    }
    lane.inflight = job
    job.status = 'sent'
    job.sentAt = Date.now()
    try {
      job.wordsId = await hand(job.text, wid)
      job.handed = true
      // 初始 queued 编号已经落盘。写入 handed 状态失败时仍保留原记录，
      // 重启后客户端会看到“状态待确认”，不会拿新编号再递一遍。
      if (job.dedupeKey) {
        try { rememberIdempotency(job.dedupeKey, { kind: 'job', id: job.id, world: job.world, status: 'queued', fingerprint: job.fingerprint, handed: true }) }
        catch { /* 初始幂等编号仍在磁盘，保持运行并用当前 job 等回执 */ }
      }
      // 递进去了才发现插件已经被关掉：这一问不该再挂着
      if (disposed) {
        settle(job, { status: 'error', error: '手机端已关闭，这一句没有送到' })
        return
      }
      claimLate(job, wid)
      job.timer = setTimeout(() => {
        if (lane.inflight === job && job.status === 'sent') {
          settle(job, { status: 'error', error: `等了 ${Math.round(replyTimeoutMs / 60000)} 分钟没等到回话` })
        }
      }, replyTimeoutMs)
      job.busyTimer = setTimeout(() => {
        if (lane.inflight === job && job.status === 'sent') job.busy = true
      }, busyAfterMs)
    } catch (error) {
      settle(job, { status: 'error', error: error?.message ?? String(error), uncertain: error?.uncertain === true })
    }
  }

  function enqueue(text, options = {}) {
    const wid = worldId()
    const dedupeKey = typeof options.dedupeKey === 'string' ? options.dedupeKey : ''
    checkMessage(text)
    const fingerprint = digest(text)
    const old = existingJob(dedupeKey)
    if (old) {
      if (old.fingerprint !== fingerprint) throw Object.assign(new Error('发送编号已用于其他消息'), { conflict: true })
      return old
    }
    const lane = laneOf(wid)
    // 每个世界一条队列要有上限：坏掉的时候会一直往里塞，最后拖垮整个插件。
    // 满了就如实拒绝（调用方回 429），不静默丢——静默丢她会以为自己在等。
    if (lane.queue.length >= MAX_QUEUE_PER_WORLD) {
      const error = new Error(`排队的消息太多了（${MAX_QUEUE_PER_WORLD} 条），等她回完再发`)
      error.tooMany = true
      throw error
    }
    // id 带上世界前缀：两个世界的 seq 各自从 1 开始，不加会撞
    const id = `${wid}-${++lane.seq}-${Date.now().toString(36)}`
    const job = { id, text, status: 'queued', at: Date.now(), busy: false, world: wid, dedupeKey, fingerprint }
    if(options.gardenId){job.gardenId=options.gardenId;job.stamp=options.stamp}
    if (options.tripId) {job.tripId=options.tripId;job.backAt=options.backAt}
    jobs.set(id, job)
    if (dedupeKey) {
      try { rememberIdempotency(dedupeKey, { kind: 'job', id, world: wid, status: 'queued', fingerprint }) }
      catch (error) { jobs.delete(id); throw error }
    }
    lane.queue.push(job)
    void pump(wid)
    return job
  }

  /** 她这一轮真正说出口的话：带 tool-call 的 assistant/message 只是旁白，丢掉。 */
  function speechOf(message) {
    const content = Array.isArray(message?.content) ? message.content : []
    if (!content.length) return undefined
    if (content.some((block) => block?.type === 'tool-call')) return undefined
    const text = content
      .flatMap((block) => (block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
      .join('\n')
      .trim()
    return text || undefined
  }

  /**
   * 她这一条消息里「想过」的部分。
   *
   * DSH 把推理单独放成 type: 'reasoning' 的块（内部往外交时叫 agent_thought_chunk），
   * 和 speechOf 取的是两样东西：那边只要她说出口的话，这边是想到的过程。
   *
   * 为什么不和 text 一起取：推理常常很长、还夹着试错，塞进聊天气泡会把真正说的那句冲掉。
   * 分开存，手机上折叠着看。
   */
  function thoughtOf(message) {
    const content = Array.isArray(message?.content) ? message.content : []
    if (!content.length) return undefined
    const text = content
      .flatMap((block) => (block?.type === 'reasoning' && typeof block.text === 'string' ? [block.text] : []))
      .join('\n')
      .trim()
    return text || undefined
  }

  const capThought=text=>text.length>8000?text.slice(0,8000).replace(/[\uD800-\uDBFF]$/,'')+'…':text
  const joinThought=(previous,step)=>capThought([previous,step].filter(Boolean).join('\n\n'))
  function jobOfSession(sessionId) {
    for (const lane of lanes.values()) {
      const job = lane.inflight
      if (job && job.status === 'sent' && job.admitted && job.sessionId === sessionId) return job
    }
    return undefined
  }

  /** 她主动说的一句，排队等页面来取；只留最近 50 条，免得越攒越多。 */
  function pushInbox(kind, text, wid = worldId()) {
    const box = inboxOf(wid)
    box.items.push({ seq: ++box.seq, kind, text, at: Date.now() })
    feed.emit(wid, 'say', box.seq)
    if (box.items.length > 50) box.items.splice(0, box.items.length - 50)
  }

  /** 没在等我回话时，她在别处说的那一段先按会话攒着，等 turn 结束再入队。 */
  const heardElsewhere = new Map()

  function onSessionEvent(session, event) {
    if (!event || typeof event.type !== 'string') return
    const sid = session?.id
    const wid = worldOfSession(sid)
    if (!wid) return

    // 1) 认出「这条是我递进去的」：任何世界的 user/message 都试着认领。
    //    必须放在最前——认领之后 jobOfSession 才认得这个会话。
    if (event.type === 'user/message') {
      // DSH 0.3 起，每轮会往会话里追加若干条 source.kind 不是 'user' 的合成用户消息：
      // 'runtime-context'、'ptc-mode'、'time-context' …… 它们各有自己的 id，
      // 和递进去的 words.id 永远对不上。它们不是人说的话，既不能认领，也不能算「别人插话」。
      // 不过滤的话，每句话都会在 2 秒内被判成「会话收到了其他消息，本轮回复归属已变化」。
      const sourceKind = event.data?.source?.kind
      if (sourceKind && sourceKind !== 'user' && sourceKind !== 'retry') return
      const messageId = event.data?.id ? String(event.data.id) : undefined
      let claimed = false
      for (const lane of lanes.values()) {
        const inflight = lane.inflight
        if (inflight && inflight.world === wid && inflight.wordsId && messageId && inflight.wordsId === messageId) {
          inflight.admitted = true
          inflight.sessionId = sid
          claimed = true
        }
      }
      // 没认到：可能 wordsId 还没回来（见 claimLate）。先按世界记一笔，等 id 到了补认。
      if (!claimed && messageId) {
        const old = jobOfSession(sid)
        if (old && old.wordsId !== messageId) settle(old, { status: 'error', error: '会话收到了其他消息，本轮回复归属已变化' })
        rememberUnclaimed(sid, messageId, wid)
      }
      return
    }

    // 2) 这个会话是不是「正在等回复」的那条？是 → 当作回复。
    //    按会话判断，不能用全局 anyInflight：否则 A 在等回复时，B 主动说的话会被当成
    //    「不是回复」又找不到 job 而丢掉。
    const job = jobOfSession(sid)
    if (job) {
      if (event.type === 'assistant/message') {
        // 同一回合多次 assistant/message：最后一条才是她这一轮的话
        job.finalText = speechOf(event.data?.message)
        // 用完整块校准当前步。多步工具调用保留各步，流式片段不重复拼入。
        if(!job.tripId&&!job.gardenId){
          const complete=thoughtOf(event.data?.message)||job.liveThought
          job.committedThought=joinThought(job.committedThought,complete)
          job.thought=job.committedThought
          job.liveThought=''
        }
        return
      }
      if (event.type === 'turn/end') {
        const text = job.finalText
        const thought = job.thought
        job.finalText = undefined
        job.thought = undefined
        // 不管这轮是怎么结束的都要结算：被中断、出错、空回复也结算，
        // 否则这一问永远停在「在想」，后面排队的话全都堵死。
        if (event.data?.reason?.kind === 'completed' && text) {
          settle(job, { status: 'done', reply: text, thought })
          return
        }
        settle(job, { status: 'error', error: text ? '这一轮被中断了，没说完' : '这一轮没有回话', thought })
      }
      return
    }

    // 3) 不是等回复的会话 → 她自己在别处说的（QQ、生活线唤醒、想起什么）。
    //    默认不推，免得她在家自言自语也刷到手机上；要在设置里打开「她主动说的」。
    //    按世界进各自的 inbox，A 的话不会跑到 B 那儿。
    if (!settings.listen) return
    const key = sid ?? ''
    if (event.type === 'assistant/message') {
      const said = speechOf(event.data?.message)
      if (said) heardElsewhere.set(key, said)
      return
    }
    if (event.type === 'turn/end') {
      const said = heardElsewhere.get(key)
      heardElsewhere.delete(key)
      if (said && event.data?.reason?.kind === 'completed') pushInbox('say', said, wid)
    }
  }

  // ---- HTTP ----
  function send(res, status, body, type = 'application/json; charset=utf-8') {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  }

  /**
   * 收请求体。必须按 Buffer 收、最后一次性解码：
   * `raw += chunk` 会把 chunk 隐式转成字符串，一个汉字的三个字节正好跨在两个 chunk 之间时
   * 就被切成两个乱码（她写的每个中文字都可能中招，表现为 "text 不能为空" 或半截话）。
   * 上限按字节算，超了标记 tooBig 让调用方回 413。
   */
  function readBody(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      let tooBig = false
      req.on('data', (chunk) => {
        if (tooBig) return
        size += chunk.length
        if (size > limit) {
          tooBig = true
          chunks.length = 0
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (tooBig) reject(Object.assign(new Error('太大了'), { tooBig: true }))
        else resolve(Buffer.concat(chunks).toString('utf8'))
      })
      req.on('error', reject)
    })
  }

  /** 二进制版：背景图要原样收下，不能当字符串拼。 */
  function readBinary(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > limit) {
          reject(Object.assign(new Error('太大了'), { tooBig: true }))
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })
  }

  /** 只看文件头，别信 content-type。 */
  function sniffImage(buf) {
    if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: 'png', type: 'image/png' }
    if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', type: 'image/jpeg' }
    if (buf.length > 6 && buf.slice(0, 4).toString('latin1') === 'GIF8') return { ext: 'gif', type: 'image/gif' }
    if (buf.length > 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return { ext: 'webp', type: 'image/webp' }
    return undefined
  }

  function lanUrls() {
    if (opts.host === '127.0.0.1' || opts.host === 'localhost') return [`http://127.0.0.1:${opts.port}${base}`]
    // 只监听指定网卡时，其他网卡上的地址无法连接。
    if (opts.host && opts.host !== '0.0.0.0' && opts.host !== '::') {
      const host = opts.host.includes(':') ? `[${opts.host}]` : opts.host
      return [`http://${host}:${opts.port}${base}`]
    }
    const urls = []
    for (const list of Object.values(networkInterfaces())) {
      for (const one of list ?? []) {
        if (one.family === 'IPv4' && !one.internal) urls.push(`http://${one.address}:${opts.port}${base}`)
      }
    }
    return urls
  }

  /**
   * 给一个本机 IPv4 分个类，好让手机那边知道「这是哪条路」。
   * Tailscale 用的是 100.64.0.0/10 这个段，不是全部 100.x。
   */
  function classifyV4(ip) {
    const s = String(ip ?? '')
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(s)) return 'tailscale'
    // Radmin VPN 默认落在 26.x
    if (/^26\./.test(s)) return 'radmin'
    if (/^192\.168\./.test(s) || /^10\./.test(s) || /^172\.(1[6-9]|2\d|3[01])\./.test(s)) return 'lan'
    return 'other'
  }

  /**
   * 自检：把「靠外部提供的东西」逐个摸一遍。
   * 出问题时最怕静默降级——页面上只是显示空白，看不出是「真的没有」还是「路径错了」。
   * 这里替人先看一眼。
   */
  function probeAdb() {
    const exe = 'D:\\platform-tools\\adb.exe'
    if (!existsSync(exe)) return { ok: true, note: '没装 adb（不用手机控制就正常）' }
    const tmp = join(world.dshHome, '_adb-check.txt')
    try {
      const fd = openSync(tmp, 'w')
      try {
        spawnSync(exe, ['devices'], { stdio: ['ignore', fd, 'ignore'], timeout: 6000 })
      } finally {
        closeSync(fd)
      }
      const text = readFileSync(tmp, 'utf8')
      unlinkSync(tmp)
      const ready = /\tdevice(\s|$)/m.test(text)
      return ready
        ? { ok: true, note: '手机连着' }
        : { ok: false, note: '没连上（手机重启过？要插一次线跑 phone.mjs up）' }
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* 已经不在了 */ }
      return { ok: false, note: `检查失败：${error?.message ?? error}` }
    }
  }

  /** 小屋的低画质是靠替换 stage.js 里那几行实现的，dsh-world 一升级就可能对不上。 */
  async function probeRoomPatch(door) {
    if (!door) return { ok: false, note: '没有 bridge.json，查不了' }
    const prefix = door.sayPath.replace(/\/bridge\/say$/, '') || `/dsh-world/worlds/${worldId()}`
    try {
      const r = await fetchWorld(`${door.origin}${prefix}/room/js/stage.js`, { signal: AbortSignal.timeout(6000) })
      if (!r.ok) return { ok: false, note: `取不到 stage.js（HTTP ${r.status}）` }
      const text = await r.text()
      const missing = []
      if (!text.includes('renderer.shadowMap.enabled = true;')) missing.push('shadowMap 开关')
      if (!text.includes('key.shadow.mapSize.set(4096, 4096);')) missing.push('主光阴影尺寸')
      if (!text.includes('beam.shadow.mapSize.set(2048, 2048);')) missing.push('射灯阴影尺寸')
      if (!text.includes('samples: 4')) missing.push('MSAA')
      return missing.length
        ? { ok: false, note: `这几处找不到，低画质补丁失效了：${missing.join('、')}（dsh-world 可能升过级）` }
        : { ok: true, note: '四处替换点都在' }
    } catch (error) {
      return { ok: false, note: `检查失败：${error?.message ?? error}` }
    }
  }

  async function selfCheck() {
    const out = []
    const room = join(world.dshHome, 'worlds', worldId(), 'room')
    const door = world.bridge(worldId())
    const push = (name, ok, note) => out.push({ name, ok, note })

    push('世界的桥', Boolean(door), door ? door.origin : '找不到 bridge.json —— 她的生活线没开')

    try {
      const names = readdirSync(convDir()).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort()
      push('对话记录', names.length > 0, names.length
        ? `${names.length} 天，最新 ${names[names.length - 1].slice(0, 10)}`
        : '目录是空的')
    } catch {
      push('对话记录', false, `读不到 ${convDir()}`)
    }

    try {
      const list = scanMemes()
      push('表情库', list.items.length > 0, list.items.length
        ? `${list.items.length} 张 / ${list.tags.length} 个情绪`
        : 'meme-packs 里没有图')
    } catch (error) {
      push('表情库', false, error?.message ?? '读不到')
    }

    for (const [label, files] of [['作息', ['作息.md']], ['我是谁', SELF_FILES]]) {
      const hit = files.find((name) => existsSync(join(room, name)))
      push(`她的${label}`, Boolean(hit), hit ? '在' : `缺 room/${files.join(' 或 ')}`)
    }

    const roomPatch = await probeRoomPatch(door)
    push('小屋低画质补丁', roomPatch.ok, roomPatch.note)

    const adb = probeAdb()
    push('手机控制', adb.ok, adb.note)

    return out
  }

  async function diag() {
    const door = world.bridge(worldId())
    return {
      pluginVersion: '0.9.1',
      now: new Date().toISOString(),
      world: worldId(),
      home: world.homeSessionId(worldId()) ?? null,
      listen: `${opts.host}:${opts.port}${base}`,
      urls: lanUrls(),
      door: door ? { file: door.file, origin: door.origin, sayPath: door.sayPath, name: door.name, token: `…${door.token.slice(-6)}` } : null,
      inflight: (() => {
        const job = laneOf().inflight
        return job ? { id: job.id, status: job.status, busy: job.busy, admitted: Boolean(job.admitted), waitedMs: Date.now() - (job.sentAt ?? job.at) } : null
      })(),
      queued: laneOf().queue.length,
      lanes: [...lanes.entries()].map(([wid, lane]) => ({ world: wid, queued: lane.queue.length, busy: Boolean(lane.inflight && lane.inflight.status === 'sent') })),
      inbox: inboxOf().items.length,
      inboxes: [...inboxes.entries()].map(([wid, box]) => ({ world: wid, pending: box.items.length })),
      tunnel: {
        mode: settings.tunnel || 'off',
        on: tunnel.on,
        publicUrl: tunnel.url ? `${tunnel.url}${base}` : null,
        since: tunnel.since,
        restarts: tunnel.restarts,
        lastError: tunnel.lastError,
        exe: tunnel.exe,
      },
      settings: { ...settings },
      checks: await selfCheck(),
    }
  }

  /**
   * 反向代理 dsh-world 的页面与接口。
   * 她的 web 服务只绑 127.0.0.1，手机够不着；插件在同一个进程里，所以由它转一手。
   * 顺带把 CSP 头摘掉，小屋页面才能被手机页面用 iframe 框住。
   */
  /**
   * 手机能经 /w/* 碰到的 dsh-world 接口，按「方法 + 路径」精确放行。
   * 口令是聊天用的钥匙，不该等于控制台管理权：任意转发会把 qq/native（能起任意脚本）、
   * world-prompt、workspace-permission、cordis 补丁这些全暴露给拿到口令的人——
   * 手机丢了、口令截图漏了、公网隧道被扫到，都等于把整台机器交出去。
   * 这张表就是手机页面实际用到的全部；要加新接口，先在这里过一遍
   * 「拿到口令的人该不该有这个权」。qq/native、qq/console 永远不进这张表。
   */
  const WORLD_READ = new Set([
    '/console/snapshot', '/console/activity', '/console/diary', '/console/diary-dates',
    '/console/memory/find', '/console/memory/read',
    '/console/prompts', '/console/photos', '/console/photo',
  ])
  const WORLD_WRITE = new Set([
    '/console/start', '/console/stop', '/console/apply-home', '/console/persona',
    '/console/budget', '/console/memory', '/console/modules', '/console/schedule',
    '/console/cottage/weather', '/console/room/install',
  ])
  function worldAllowed(method, rest) {
    if (method === 'GET' || method === 'HEAD') {
      if (WORLD_READ.has(rest)) return true
      // 小屋页面和它的静态资源。资源要允许多级子路径：index.html 的 importmap 会去取
      // ./vendor/three/build/three.module.js 和 ./vendor/three/examples/jsm/controls/…，
      // 只放一层文件名的正则会把 three.js 挡掉，小屋整个白屏。
      // 每段只收字母数字和 . _ -，所以 ../ 和 %2e%2e 混不进来。
      const seg = '[A-Za-z0-9._-]+'
      return new RegExp(`^/(room|room-lite)/?$`).test(rest)
        || new RegExp(`^/(room|room-lite)/(?:${seg}/)*${seg}$`).test(rest)
    }
    return method === 'POST' && WORLD_WRITE.has(rest)
  }

  async function proxyWorld(req, res, rest, search = '') {
    if (!worldAllowed(req.method, rest)) return send(res, 403, { error: '这个接口不对手机开放' })
    const door = world.bridge(worldId())
    if (!door) return send(res, 503, { error: '找不到 bridge.json：她的世界生活线没开' })
    const worldPrefix = door.sayPath.replace(/\/bridge\/say$/, '') || `/dsh-world/worlds/${worldId()}`
    // 低画质版本：手机上直接跑原画质会卡，这里注入一点改动，路径仍映射到 /room/
    const lite = rest.startsWith('/room-lite/')
    const upstreamRest = lite ? rest.replace('/room-lite/', '/room/') : rest
    let target
    try {
      target = new URL(worldPrefix + upstreamRest + search, door.origin)
    } catch {
      return send(res, 400, { error: '路径不对' })
    }
    const headers = {}
    for (const key of ['content-type', 'accept', 'range', 'x-dsh-world']) {
      const value = req.headers[key]
      if (typeof value === 'string') headers[key] = value
    }
    let body
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        body = await readBody(req, 2 * 1024 * 1024)
      } catch (error) {
        return send(res, error?.tooBig ? 413 : 400, { error: 'body 太大或读不出来' })
      }
    }
    let upstream
    try {
      upstream = await fetchWorld(target, { method: req.method, headers, body, signal: AbortSignal.timeout(30_000) })
    } catch (error) {
      return send(res, 502, { error: `转不出去：${error?.message ?? error}` })
    }
    // 静态资源（脚本、她的立绘和视频）给一小段缓存：手机上每次重开小屋不用把 three.js
    // 那 678 KB 再下一遍。页面本身和接口仍然不缓存，改完刷新就能看见。
    const staticAsset = /\/(vendor|js|her|assets)\//.test(upstreamRest)
    const out = {
      'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream',
      'cache-control': staticAsset ? 'public, max-age=300' : 'no-store',
      'x-content-type-options': 'nosniff',
    }
    for (const key of ['content-range', 'accept-ranges', 'content-length']) {
      const value = upstream.headers.get(key)
      if (value) out[key] = value
    }
    const location = upstream.headers.get('location')
    if (location) out.location = location.split(door.origin + worldPrefix).join(`${base}/w`)
    const contentType = String(out['content-type'] || '')
    const compressible = /^(text\/|application\/(javascript|json|xml)|image\/svg)/.test(contentType)
    const rewrite = lite && (contentType.includes('text/html') || upstreamRest.endsWith('/js/stage.js'))
    // 视频、音频和大型静态资源不要先 arrayBuffer() 整个读进 DSH 内存。
    if (upstream.headers.has('content-encoding')) delete out['content-length']
    if (req.method === 'HEAD') { res.writeHead(upstream.status, out); return res.end() }
    if (!rewrite && !compressible && req.method !== 'HEAD' && upstream.body) {
      res.writeHead(upstream.status, out)
      const stream = Readable.fromWeb(upstream.body)
      res.once('close', () => stream.destroy())
      stream.on('error', () => res.destroy()).pipe(res)
      return
    }
    const declaredLength = Number(upstream.headers.get('content-length') || 0)
    if (declaredLength > MAX_PROXY_BUFFER) {
      return send(res, 413, { error: '这个资源太大，手机口不缓存转发' })
    }
    const chunks = []
    let size = 0
    for await (const chunk of upstream.body ?? []) {
      size += chunk.length
      if (size > MAX_PROXY_BUFFER) return send(res, 413, { error: '页面内容超过 16 MB' })
      chunks.push(chunk)
    }
    let buf = Buffer.concat(chunks)
    if (req.method !== 'HEAD') out['content-length'] = String(size)
    if (lite) {
      const type = String(out['content-type'] || '')
      if (type.includes('text/html')) {
        // 补丁脚本放 lib/room-lite.js，按 mtime 热读：改它不用重启 DSH。
        const cap = `<script>\n${liteScript()}\n</script>`
        // 用回调替换而不是字符串：脚本内容里只要出现 $& / $' / $` 这类序列，
        // 字符串形式的 replace 会把它当替换模式展开，注入进去的脚本就被改坏了。
        buf = Buffer.from(buf.toString('utf8').replace('</head>', () => cap + '</head>'), 'utf8')
        delete out['content-length']
      } else if (upstreamRest.endsWith('/js/stage.js')) {
        // 手机上最贵的三样：4096² 的阴影贴图、两盏投影灯、MSAA 4x 的离屏缓冲。
        // 逐条降下来；哪一句将来改了写法没命中，也只是没降，不影响能看。
        let text = buf.toString('utf8')
        text = text.replace('renderer.shadowMap.enabled = true;', 'renderer.shadowMap.enabled = false;')
        text = text.replace('key.shadow.mapSize.set(4096, 4096);', 'key.shadow.mapSize.set(1024, 1024);')
        text = text.replace('beam.shadow.mapSize.set(2048, 2048);', 'beam.shadow.mapSize.set(1024, 1024);')
        text = text.replace('samples: 4', 'samples: 0')
        buf = Buffer.from(text, 'utf8')
        delete out['content-length']
      }
    }
    // 手机上走 Tailscale/公网时压一下：three.js 那 678 KB 能压到 ~170 KB，
    // 小屋页上那几段 JSON 也一样。视频和图片本来压不动，跳过。
    if (compressible && buf.length > 800 && !out['content-range']
      && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
      buf = gzipSync(buf)
      out['content-encoding'] = 'gzip'
      out['content-length'] = String(buf.length)
      out.vary = 'accept-encoding'
    }
    res.writeHead(upstream.status, out)
    res.end(buf)
  }

  // ---- 表情包 ----
  // 直接读 $DSH_HOME/meme-packs/<库>/memes/<情绪>/<图>，跟 dsh-meme 用同一份图库：
  // 不复制、不接管，用户往目录里丢张新图，这边 10 秒内就能看见。
  const MEME_EXT = /\.(gif|png|jpe?g|webp)$/i
  const MEME_TYPE = { gif: 'image/gif', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }
// 她房间里唱出来的歌（`听歌\` 底下）也在 worlds 白名单里，只是以前被扩展名挡掉。这里补上音频。
const AUDIO_TYPE = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac' }
  let memeCache = { at: 0, items: [], tags: [] }

  function scanMemes() {
    const now = Date.now()
    if (now - memeCache.at < 10_000) return memeCache
    const root = join(world.dshHome, 'meme-packs')
    const items = []
    const counts = new Map()
    let packs = []
    try {
      packs = readdirSync(root, { withFileTypes: true }).filter((one) => one.isDirectory()).map((one) => one.name)
    } catch {
      packs = []
    }
    for (const pack of packs) {
      const dir = join(root, pack, 'memes')
      let tags = []
      try {
        tags = readdirSync(dir, { withFileTypes: true }).filter((one) => one.isDirectory()).map((one) => one.name)
      } catch {
        continue
      }
      for (const tag of tags) {
        let files = []
        try {
          files = readdirSync(join(dir, tag))
        } catch {
          continue
        }
        for (const name of files) {
          if (!MEME_EXT.test(name)) continue
          items.push({ id: `${pack}/${tag}/${name}`, pack, tag, name })
          counts.set(tag, (counts.get(tag) ?? 0) + 1)
        }
      }
    }
    memeCache = {
      at: now,
      items,
      tags: [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([tag, count]) => ({ tag, count })),
    }
    return memeCache
  }

  /** 表情 id 是 `<库>/<情绪>/<文件名>`：三段都不许带路径分隔符，第三段必须是图片扩展名。 */
  function memeFile(id) {
    const hit = /^([A-Za-z0-9_-]{1,64})\/([A-Za-z0-9_-]{1,64})\/([^/\\]{1,160})$/.exec(id)
    if (!hit || !MEME_EXT.test(hit[3])) return undefined
    return { file: join(world.dshHome, 'meme-packs', hit[1], 'memes', hit[2], hit[3]), ext: (hit[3].split('.').pop() ?? '').toLowerCase() }
  }

  /**
   * 页面发出来的两种标记，翻成她能直接看懂的话（带绝对路径，她会自己打开）：
   *   [[表情:库/情绪/文件]]  → 表情库里的那张
   *   [[img:绝对路径]]       → 手机发上来的照片
   */
  function memeToSpeech(text) {
    const face = /^\s*\[\[表情:([^\]]{1,200})\]\]\s*$/.exec(text)
    if (face) {
      const found = memeFile(face[1])
      if (!found) return text
      return `[表情] 我发了个表情，文件在 ${found.file}，你打开看看。`
    }
    const img = /^\s*\[\[img:([^\]]{1,400})\]\]\s*$/.exec(text)
    if (img) {
      return `[图片] 我发了张照片，文件在 ${img[1].trim()}，你打开看看。`
    }
    return text
  }

  /**
   * 她的习惯：作息表、「三条不挪的」、从自述里抽出来的每天小动作，
   * 外加「她这会儿是高峰还是空闲」——这些全来自她自己写的那两个文件。
   */
  /**
   * 她世界自己的对话记录：`worlds/<id>/conversations/YYYY-MM-DD.jsonl`，
   * 一天一个文件，QQ 的和家会话的都在里面（带 channel 的就是从 QQ 来的）。
   * 手机上的「聊天记录」直接读这份，从世界建立那天起就不会缺。
   */
  // 注意：这里必须是函数。写成 const 就只在启动时算一次，切世界后会一直读默认世界的目录。
  function convDir() {
    return join(world.dshHome, 'worlds', worldId(), 'conversations')
  }

  /** 读一天，转成页面要的形状。scope='shore' 时把 QQ 的滤掉。 */
  function readConvDay(text, scope) {
    const out = []
    let lineNumber = 0
    for (const line of text.split('\n')) {
      lineNumber++
      if (!line.trim()) continue
      let one
      try { one = JSON.parse(line) } catch { continue }
      if (!one || typeof one !== 'object' || Array.isArray(one)) continue
      const qq = Boolean(one.channel)
      if (scope === 'shore' && qq) continue
      const said = String(one.content ?? '').trim()
      if (!said) continue
      out.push({
        id: typeof one.recordId === 'string' && one.recordId ? one.recordId : 'line-' + lineNumber,
        at: typeof one.occurredAt === 'string' ? Date.parse(one.occurredAt) || 0 : 0,
        who: one.role === 'user' ? 'me' : 'her',
        text: said,
        qq,
        from: one.speakerName || '',
      })
    }
    return out
  }

  /**
   * 日期索引：每天多少条、第一句是什么。
   * 缓存靠 conversations 目录的 mtime 判断——刚发的消息会落盘，
   * 目录一变就重算，不用等超时（以前固定 20 秒，发完立刻翻记录会看不到）。
   */
  let convCache = { key: '', days: undefined }

  /** 目录里最新那个文件的 mtime，用作缓存键 */
  function convStamp() {
    let newest = 0
    try {
      for (const name of readdirSync(convDir())) {
        if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue
        const at = statSync(join(convDir(), name)).mtimeMs
        if (at > newest) newest = at
      }
    } catch {
      return 'none'
    }
    return String(newest)
  }

  function convDays(scope) {
    // 键里必须带 worldId：两条鱼的目录 mtime 可能撞，撞了就会把 A 的索引发给 B
    const key = `${worldId()}:${scope}:${convStamp()}`
    if (convCache.days && convCache.key === key) return convCache.days
    const days = []
    let names = []
    try {
      names = readdirSync(convDir()).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    } catch {
      names = []
    }
    for (const name of names) {
      const day = name.slice(0, 10)
      let items = []
      try { items = readConvDay(readFileSync(join(convDir(), name), 'utf8'), scope) } catch { continue }
      if (!items.length) continue
      const first = items.find((one) => one.who === 'me') || items[0]
      const flat = String(first.text).replace(/\s+/g, ' ')
      // 图片/表情那条进去的是「[图片] 我发了张照片，文件在…」，列表里只留个标签
      const preview = flat.startsWith('[图片]') ? '[图片]' : flat.startsWith('[表情]') ? '[表情]' : flat.slice(0, 28)
      days.push({
        day,
        count: items.length,
        mine: items.filter((one) => one.who === 'me').length,
        preview,
      })
    }
    days.sort((a, b) => (a.day < b.day ? 1 : -1))
    convCache = { key, days }
    return days
  }

  /**
   * 她房间里的那几份自述。0.8 起叫「我.md」，更早的版本叫「我是谁.md」，
   * 升级过的世界可能两个都在或只剩一个，所以两个都找，谁先找到用谁。
   */
  const SELF_FILES = ['我.md', '我是谁.md']
  function readSelf(room) {
    for (const name of SELF_FILES) {
      try {
        const text = readFileSync(join(room, name), 'utf8')
        if (text.trim()) return text
      } catch { /* 这个没有，试下一个 */ }
    }
    return ''
  }

  function habitsOf() {
    const room = join(world.dshHome, 'worlds', worldId(), 'room')
    const read = (name) => {
      try { return readFileSync(join(room, name), 'utf8') } catch { return '' }
    }
    const scheduleText = read('作息.md')
    const selfText = readSelf(room)

    const day = []
    const rules = []
    let section = ''
    for (const raw of scheduleText.split(/\r?\n/)) {
      const line = raw.trim()
      const head = /^##\s+(.+)$/.exec(line)
      if (head) { section = head[1]; continue }
      const item = /^[-*]\s+(.+)$/.exec(line)
      const num = /^\d+\.\s+(.+)$/.exec(line)
      if (section.includes('我的一天') && item) day.push(item[1].replace(/\*\*/g, ''))
      else if (section.includes('不挪') && num) rules.push(num[1].replace(/\*\*/g, ''))
    }

    // 从自述里挑「每天/每晚/每次…」这类重复性的句子：她的固定小动作就在这儿
    const habits = []
    for (const piece of selfText.split(/[。！；\n]/)) {
      const one = piece.replace(/\*/g, '').trim()
      if (one.length < 8 || one.length > 70) continue
      if (!/每天|每晚|每次|醒后|睡前|三到四次|一天一次/.test(one)) continue
      if (habits.some((had) => had === one)) continue
      habits.push(one)
    }

    const now = new Date()
    const weekend = now.getDay() === 0 || now.getDay() === 6
    const hour = now.getHours() + now.getMinutes() / 60
    const peak = !weekend && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18))
    return {
      now: now.toISOString(),
      weekend,
      phase: peak
        ? { kind: 'peak', label: '高峰', note: '她静着不动手：不读书、不画图、不翻网页。你找她，她照回。' }
        : { kind: 'idle', label: weekend ? '周末 · 全天空闲' : '空闲', note: '她可以读书、画图、自己找事做。' },
      day,
      rules,
      habits: habits.slice(0, 8),
    }
  }

  /**
   * 她回话里可以写 [[img:绝对路径]]；这里把图端出来，但只放行她自己的几个目录。
   * 加 w 参数可以要一张缩图：聊天记录里几十张原图一起解码会卡，气泡里用 480 宽的缩图，
   * 点开看大图再要原图。缩图落盘缓存，同一张只算一次。
   */
  function serveLocalImage(res, raw, width = 0) {
    if (!raw) return send(res, 400, { error: '没给路径' })
    let abs
    try { abs = resolve(raw) } catch { return send(res, 400, { error: '路径不对' }) }
    const allowed = [
      join(world.dshHome, 'worlds'),
      join(world.dshHome, 'meme-packs'),
      join(world.dshHome, 'an-shore-photos'),
    ]
    // 用 realpath 判边界：只看字符串前缀的话，/worlds/x/../../.ssh/id_rsa 这种能穿出去。
    let real
    try { real = realpathSync(abs) } catch { return send(res, 404, { error: '文件不在了' }) }
    const ok = allowed.some((root) => {
      let realRoot
      try { realRoot = realpathSync(root) } catch { return false }
      return real === realRoot || real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)
    })
    if (!ok) return send(res, 403, { error: '这个路径不在允许的范围里' })
    if (!/\.(gif|png|jpe?g|webp|mp3|wav|m4a|ogg|oga|flac)$/i.test(real)) return send(res, 400, { error: '只放行图片和音频' })
    // 后面都按 realpath 读：软链接指到哪里就按哪里判过边界了
    abs = real
    let isFile = false
    try { isFile = statSync(real).isFile() } catch { /* 下面按不存在处理 */ }
    if (!isFile) return send(res, 404, { error: '不是文件' })

    // —— 要缩图 ——
    if (width > 0 && sharp) {
      const w = Math.min(960, Math.max(80, Math.round(width)))
      // 缓存键带上原图的 mtime+大小：原图一改或一删，旧缩略图自然不再命中。
      let stamp
      try {
        const info = statSync(real)
        stamp = createHash('sha1').update(`${real}|${info.mtimeMs}|${info.size}`).digest('hex').slice(0, 16)
      } catch {
        return send(res, 404, { error: '文件不在了' })
      }
      const dir = join(world.dshHome, 'an-shore-thumbs')
      const file = join(dir, `${stamp}-${w}.jpg`)
      try {
        if (existsSync(file)) {
          const data = readFileSync(file)
          res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': data.byteLength, 'cache-control': 'public, max-age=86400' })
          return res.end(data)
        }
        mkdirSync(dir, { recursive: true })
        void sharp(abs)
          .rotate()
          .resize({ width: w, withoutEnlargement: true })
          .jpeg({ quality: 78 })
          .toFile(file)
          .then(() => {
            const data = readFileSync(file)
            res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': data.byteLength, 'cache-control': 'public, max-age=86400' })
            res.end(data)
          })
          .catch(() => send(res, 500, { error: '缩图失败' }))
        return
      } catch {
        // 缩图挂了就退回原图
      }
    }

    try {
      const data = readFileSync(abs)
      const ext = (abs.split('.').pop() ?? '').toLowerCase()
      res.writeHead(200, {
        'content-type': MEME_TYPE[ext] ?? AUDIO_TYPE[ext] ?? 'application/octet-stream',
        'cache-control': 'public, max-age=600',
        'content-length': data.byteLength,
      })
      return res.end(data)
    } catch {
      return send(res, 404, { error: '这张图不在了' })
    }
  }

  /**
   * 最小一套 markdown：粗体、# 标题、行内代码、列表、[[页间链接]]。
   * 页面那边有一份等价的 DOM 版（renderRich），改规则记得两边一起改。
   */
  function mdToHtml(text) {
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const inline = (s) => esc(s)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\[\[(?!表情:|img:)([^\]]+)\]\]/g, '<a class="know-link">$1</a>')

    const out = []
    let list = null
    let fence = false
    let fenceBuf = []
    const closeList = () => { if (list) { out.push(`</${list}>`); list = null } }
    const closeFence = () => {
      if (!fence) return
      // 代码块里只做转义，不再过 inline——不然 < 会被转义两遍
      out.push(`<pre class="md-code"><code>${esc(fenceBuf.join('\n').replace(/^\n+|\n+$/g, ''))}</code></pre>`)
      fence = false
      fenceBuf = []
    }

    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.replace(/\s+$/, '')

      // 三反引号代码块：里面的行原样，不当标题、不当列表
      if (/^\s*```/.test(line)) {
        if (fence) closeFence()
        else { closeList(); fence = true; fenceBuf = [] }
        continue
      }
      if (fence) { fenceBuf.push(raw); continue }

      const head = /^(#{1,3})\s+(.+)$/.exec(line)
      if (head) {
        closeList()
        const n = head[1].length
        out.push(`<h${n}>${inline(head[2])}</h${n}>`)
        continue
      }
      // 引用：一行一条竖线就够，不追求把连续几行并成一块
      const quote = /^\s*>\s?(.*)$/.exec(line)
      if (quote) {
        closeList()
        out.push(`<blockquote>${inline(quote[1])}</blockquote>`)
        continue
      }

      const bullet = /^\s*[-*]\s+(.+)$/.exec(line)
      if (bullet) {
        if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul' }
        out.push(`<li>${inline(bullet[1])}</li>`)
        continue
      }
      const num = /^\s*\d+\.\s+(.+)$/.exec(line)
      if (num) {
        if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol' }
        out.push(`<li>${inline(num[1])}</li>`)
        continue
      }
      closeList()
      if (!line.trim()) continue
      out.push(`<p>${inline(line)}</p>`)
    }
    closeList()
    closeFence()
    return out.join('\n')
  }

  /** 渲染后会显示成什么样（去掉标签、只留人眼看到的字），给她自己核对用。 */
  function mdToPlain(text) {
    return mdToHtml(text)
      .replace(/<li>/g, '· ')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/\n{2,}/g, '\n')
      .trim()
  }

  /**
   * 她的「认识」：room/认识/*.md，一页一个主题。
   * 目录.md 里用 [[页名]] 互链，所以这里也把名字对回文件名。
   * 同样必须是函数——切世界后要跟着变。
   */
  function knowDir() {
    return join(world.dshHome, 'worlds', worldId(), 'room', '认识')
  }

  function knowPages() {
    let names = []
    try {
      names = readdirSync(knowDir()).filter((name) => name.endsWith('.md'))
    } catch {
      return []
    }
    return names
      .map((name) => {
        const file = join(knowDir(), name)
        let stat = { size: 0, mtimeMs: 0 }
        try { stat = statSync(file) } catch { /* 拿不到就算了 */ }
        const page = name.slice(0, -3)
        // 第一行如果是 # 标题就用它，否则用文件名
        let title = page
        try {
          const head = readFileSync(file, 'utf8').match(/^\s*#\s+(.+)$/m)
          if (head) title = head[1].trim()
        } catch { /* 读不动就用文件名 */ }
        return { page, title, bytes: stat.size, at: stat.mtimeMs }
      })
      .sort((a, b) => {
        // 目录排最前，其余按改动时间倒序
        if (a.page === '目录') return -1
        if (b.page === '目录') return 1
        return b.at - a.at
      })
  }

  function knowPage(page) {
    // 只认文件名，不收路径分隔符和 : * ? 等保留字符；再加上 realpath 兜一层，
    // 免得有人往「认识」目录里放软链接指到外面去。
    if (!/^[^/\\:*?"<>|]{1,80}$/.test(page) || page === '.' || page === '..') return undefined
    const root = knowDir()
    const file = join(root, `${page}.md`)
    let real
    try { real = realpathSync(file) } catch { return undefined }
    let realRoot
    try { realRoot = realpathSync(root) } catch { return undefined }
    if (real !== realRoot && !real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) return undefined
    let isFile = false
    try { isFile = statSync(real).isFile() } catch { return undefined }
    if (!isFile) return undefined
    const text = readFileSync(real, 'utf8')
    return { page, text, html: mdToHtml(text) }
  }

  function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    // 这个请求属于哪个世界：手机上切换世界时所有请求都会带上 ?w=<worldId>
    // 这个请求属于哪个世界：手机上切换世界时所有请求都会带上 ?world=<worldId>
    // 用 world 而不是 w，是因为 /file?w=480 里的 w 是图片宽度，会撞。
    // 兜底必须用 opts.worldId，不能用 worldId()——那会读到上一个请求的世界。
    // 也不认配置里没有的 id：手机上存过一个后来被删掉的世界时，退回默认。
    const wantWorld = url.searchParams.get('world')
    if (wantWorld && !configuredWorlds().includes(wantWorld) && req.method === 'POST') {
      return send(res, 409, { error: '这个世界已移除，请刷新页面' })
    }
    worldCtx.enterWith(wantWorld && configuredWorlds().includes(wantWorld) ? wantWorld : opts.worldId)

    /**
     * favicon：浏览器和 WebView 都会自动来要这个，没有就 404。
     *
     * 那个 404 不只是难看——Android 的旧版 WebViewClient.onReceivedError
     * 对**子资源**失败也会回调，App 那边就会把「favicon 没了」当成
     * 「整页加载失败」，换地址、把人弹回连接向导。
     * 这里直接给个空响应（204），从源头消掉这个假失败。
     */
    if (path === '/favicon.ico' || path === `${base}/favicon.ico`) {
      res.writeHead(204, { 'cache-control': 'public, max-age=86400' })
      return res.end()
    }

    // 把 dsh-world 自己的页面和接口原样转给手机：/an/<secret>/w/<rest> → {她的 origin}{世界前缀}/<rest>
    // 小屋（room）、快照、相册、日记都靠这一条，不用改 dsh-world 一行代码。
    if(path===base+'/garden'||path.startsWith(base+'/library/')||path.startsWith(base+'/atlas/')){
      const id=wantWorld||opts.worldId
      if(!configuredWorlds().includes(id)||id!==worldId())return send(res,409,{error:'世界已经切换'})
      const page=path===base+'/garden'
      const service=opts.shoreLibrary===true&&watchProvider(id)?.library
      if(!page&&!service)return send(res,404,{error:'当前世界未授权生活资料'})
      if(path.startsWith(base+'/atlas/')){
        const asset=path.slice((base+'/atlas/').length)
        const mime=new Map([['starmap.html','text/html; charset=utf-8'],['starmap.css','text/css'],['starmap.js','application/javascript'],['starmap-background.webm','video/webm']])
        if(req.method!=='GET'||!mime.has(asset))return send(res,404,{error:'没有这项资源'})
        let data=readFileSync(join(pluginDir,'lib','stars',asset))
        if(asset==='starmap.html')data=data.toString().replace(/(starmap(?:-background)?\.(?:webm|js|css))"/g,'$1?world='+encodeURIComponent(id)+'"')
        res.writeHead(200,{'content-type':mime.get(asset),'cache-control':'private, no-store','referrer-policy':'no-referrer'})
        return res.end(data)
      }
      const key=path.slice((base+'/library/').length)
      void(async()=>{
        try{
          if(req.method==='GET'){
            const result=page?gardenBook.read(id):await service.read(key,url.searchParams)
            if(key==='photo'){
              const type=result?.ref?.mediaType
              if(!result?.data||!/^image\/(jpeg|webp|png|gif|avif)$/.test(type))return send(res,404,{error:'图片不可用'})
              res.writeHead(200,{'content-type':type,'cache-control':'private, no-store'})
              return res.end(result.data)
            }
            return send(res,200,result)
          }
          if(req.method!=='POST'||req.headers['x-shore-action']!==(page?'garden':'library')||!/^application\/json\b/i.test(req.headers['content-type']||'')||(!page&&key!=='change'))return send(res,403,{error:'请从岸操作'})
          const d=JSON.parse(await readBody(req,18000))
          if(d?.worldId!==id||(!page&&service!==watchProvider(id)?.library))return send(res,409,{error:'世界已经切换'})
          if(page){
            const result=gardenBook.edit(id,d,(msg,gardenId,stamp)=>{
              if(!world.bridge(id))throw Error()
              worldCtx.run(id,()=>enqueue(msg,{gardenId,stamp}))
            })
            return send(res,200,result)
          }
          return send(res,200,await service.change(d))
        }catch{return send(res,409,{error:'操作未完成，请检查世界状态、日期或输入内容'})}
      })()
      return
    }
    if (path === `${base}/w` || path.startsWith(`${base}/w/`)) {
      // 必须自己收住：proxyWorld 是 async，handle 外层那个 try/catch 接不到里面抛出来的
      // promise，未处理的 rejection 会直接把进程带走。
      proxyWorld(req, res, path.slice(base.length + 2) || '/', url.search).catch((error) => {
        log.warn(`[dsh-an-shore] 转发失败 ${req.method} ${path}：${error?.message ?? error}`)
        try {
          if (!res.headersSent) send(res, 502, { error: '转发失败' })
          else res.end()
        } catch {
          /* 已经断了 */
        }
      })
      return
    }

    if (path === base+'/watch') {
      const id=wantWorld||opts.worldId
      const service=watchProvider(id)
      if(!service || id!==worldId())return send(res,404,{error:'当前世界未开启手机管理'})
      if(req.method==='GET'){
        try{return send(res,200,service.status())}catch{return send(res,503,{error:'暂时无法读取世界状态'})}
      }
      if(req.method!=='POST'||req.headers['x-shore-action']!=='watch'||!/^application\/json\b/i.test(req.headers['content-type']||''))
        return send(res,403,{error:'请从岸的管理面板操作'})
      void (async()=>{
        try{
          const body=JSON.parse(await readBody(req,2048))
          if(body?.worldId!==id||service!==watchProvider(id))return send(res,409,{error:'世界已经切换'})
          const result=await service.command(body)
          send(res,200,result)
        }catch{return send(res,409,{error:'操作未确认，请核对最新状态后重试'})}
      })()
      return
    }
    if (path === base + '/day-view' && req.method === 'GET') {
      const view = dayProvider(wantWorld || opts.worldId)
      if (typeof view !== 'function') return send(res, 404, { error: '没有共享日程' })
      const data = view()
      if (!data?.dayOnly || data.worldId !== worldId()) return send(res, 409, { error: '世界不匹配' })
      return send(res, 200, data)
    }
    // 旧版安卓向导会把无口令地址末尾的 /an 去掉。仅在无口令时兼容这些入口。
    const bareChat = !opts.secret && (path === '/' || path === '/chat' || path === '/chat/')
    // 统一到不带尾斜杠的聊天页，保证后续相对请求都落在同一个基础地址下。
    if (req.method === 'GET' && (bareChat || path === base || path === `${base}/` || path === `${base}/chat/`)) {
      res.writeHead(302, { location: `${base}/chat${url.search}`, 'cache-control': 'no-store' })
      return res.end()
    }
    if (path === `${base}/chat` && req.method === 'GET') {
      // 只扫描模板一次，避免把世界 ID 或自定义标题里的同名标记再次替换。
      const values = {
        __WORLDS__: JSON.stringify(configuredWorlds()),
        __LIBRARY__: JSON.stringify(configuredWorlds().filter(id=>opts.shoreLibrary===true&&watchProvider(id)?.library)),
        __WATCH__: JSON.stringify(configuredWorlds().filter(id=>!!watchProvider(id))),
        __DAYLINK__: JSON.stringify(configuredWorlds().filter(id => typeof dayProvider(id) === "function")),
        __HAS_PET__: String(existsSync(join(pluginDir, 'lib', 'pet', 'idle', '000.webp'))),
        __TITLE__: escapeHtml(settings.pageTitle),
      }
      let page = pageText().replace(/__(?:WORLDS|LIBRARY|WATCH|DAYLINK|HAS_PET|TITLE)__/g, token => values[token])
      // A 方案：页面里注入更新提示脚本。文件缺失时不影响聊天页。
      try {
        const ui = readFileSync(join(pluginDir, 'lib', 'update-ui.js'), 'utf8')
        const at = page.lastIndexOf('</body>')
        if (at >= 0 && ui.trim()) page = page.slice(0, at) + '<script>\n' + ui + '\n</script>\n' + page.slice(at)
      } catch { /* 没有 update-ui.js 就按原页面发 */ }
      return send(res, 200, page, 'text/html; charset=utf-8')
    }
    if (path === `${base}/update.json` && req.method === 'GET') {
      try { return send(res, 200, clientManifest(world.dshHome)) }
      catch (error) {
        if (error?.code === 'update_missing') return send(res, 404, { error: '还没有可用的更新' })
        return send(res, 500, { error: '更新信息暂时不可用' })
      }
    }
    if ((path === `${base}/update.apk` || path === `${base}/update`) && (req.method === 'GET' || req.method === 'HEAD')) {
      try {
        const { manifest, data } = readApk(world.dshHome)
        const headers = {
          'content-type': 'application/vnd.android.package-archive',
          'content-length': String(data.byteLength),
          'content-disposition': 'attachment; filename="shore-' + manifest.versionName.replace(/[^A-Za-z0-9._-]/g, '_') + '.apk"',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        }
        res.writeHead(200, headers)
        return res.end(req.method === 'HEAD' ? undefined : data)
      } catch (error) {
        if (error?.code === 'update_missing') return send(res, 404, { error: '还没有可用的更新' })
        return send(res, 500, { error: '更新安装包暂时不可用' })
      }
    }
    if ((path === `${base}/health` || (!opts.secret && path === '/health')) && req.method === 'GET') {
      const door = world.bridge(worldId())
      return send(res, 200, { ok: true, name: door?.name ?? null, port: opts.port })
    }
    /**
     * 可选的世界列表。默认世界永远在里面，worldIds 只用来补「还能切到哪」。
     * 手机上靠这个画切换器；ready=false 表示那个世界现在没开 bridge。
     */
    if (path === `${base}/worlds` && req.method === 'GET') {
      const list = configuredWorlds().map((id) => {
        const door = world.bridge(id)
        return { id, name: door?.name ?? id, ready: Boolean(door) }
      })
      return send(res, 200, { current: worldId(), list })
    }
    if (path === `${base}/diag` && req.method === 'GET') {
      // 自检里有 fetch，得等一下；出错了也要把能给的给出去
      void (async () => {
        try {
          return send(res, 200, await diag())
        } catch (error) {
          return send(res, 500, { error: `自检失败：${error?.message ?? error}` })
        }
      })()
      return
    }
    if (path === `${base}/settings` && req.method === 'GET') {
      return send(res, 200, {
        world: worldId(),
        settings,
        urls: lanUrls(),
        publicUrl: tunnel.url ? `${tunnel.url}${base}` : null,
        tunnel: { on: tunnel.on, restarts: tunnel.restarts, lastError: tunnel.lastError },
        name: world.bridge(worldId())?.name ?? null,
        home: world.homeSessionId(worldId()) ?? null,
        inflight: (() => {
          const job = laneOf().inflight
          return job ? { status: job.status, busy: job.busy, waitedMs: Date.now() - (job.sentAt ?? job.at) } : null
        })(),
        queued: laneOf().queue.length,
      })
    }
    if (path === `${base}/settings` && req.method === 'POST') {
      void (async () => {
        try {
          const body = JSON.parse((await readBody(req, 8192)) || '{}')
          if (body?.tunnel !== undefined) {
            if(process.env.SHORE_PHONE && body.tunnel)return send(res,403,{error:"手机 World 只允许本机访问"})
            if (body.tunnel !== '' && body.tunnel !== 'cloudflare') return send(res, 400, { error: "tunnel 只能是 '' 或 'cloudflare'" })
            settings.tunnel = body.tunnel
            settings.tunnel === 'cloudflare' ? startTunnel() : stopTunnel()
          }
          if (typeof body?.pageTitle === 'string' && body.pageTitle.trim()) settings.pageTitle = body.pageTitle.trim().slice(0, 24)
          if (typeof body?.background === 'string') {
            // '' = 默认底色；'photo:<id>' = 她相册里那张
            if (body.background !== '' && !/^(photo:[A-Za-z0-9_-]{1,64}|file:an-shore-bg\.(png|jpg|webp|gif))$/.test(body.background)) return send(res, 400, { error: 'background 只能是 \'\'、photo:<id> 或 file:an-shore-bg.<ext>' })
            settings.background = body.background
          }
          if (typeof body?.listen === 'boolean') settings.listen = body.listen
          const saved = saveSettings()
          return send(res, 200, { ok: true, saved, settings, publicUrl: tunnel.url ? `${tunnel.url}${base}` : null })
        } catch (error) {
          return send(res, 400, { error: error?.message ?? 'bad request' })
        }
      })()
      return
    }
    if (path === `${base}/tunnel` && req.method === 'POST') {
      void (async () => {
        try {
          stopTunnel()
          if (settings.tunnel === 'cloudflare') startTunnel()
          return send(res, 202, { ok: true, on: tunnel.on })
        } catch (error) {
          return send(res, 500, { error: error?.message ?? 'restart failed' })
        }
      })()
      return
    }
    if (path === `${base}/bg` && req.method === 'GET') {
      const hit = /^file:(an-shore-bg\.(png|jpg|webp|gif))$/.exec(settings.background || '')
      if (!hit) return send(res, 404, { error: '还没上传过背景图' })
      const type = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }[hit[2]]
      try {
        const data = readFileSync(join(world.dshHome, hit[1]))
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-length': data.byteLength })
        return res.end(data)
      } catch {
        return send(res, 404, { error: '背景文件不见了' })
      }
    }
    if (path === `${base}/bg` && req.method === 'POST') {
      void (async () => {
        try {
          const buf = await readBinary(req, 12 * 1024 * 1024)
          const kind = sniffImage(buf)
          if (!kind) return send(res, 400, { error: '只收 png / jpg / webp / gif' })
          writeFileSync(join(world.dshHome, `an-shore-bg.${kind.ext}`), buf)
          settings.background = `file:an-shore-bg.${kind.ext}`
          const saved = saveSettings()
          return send(res, 200, { ok: true, saved, bytes: buf.length, type: kind.type, background: settings.background })
        } catch (error) {
          return send(res, error?.tooBig ? 413 : 400, { error: error?.message ?? '上传失败' })
        }
      })()
      return
    }
    /**
     * 手机给她发照片：收下来存在 $DSH_HOME/an-shore-photos/ 下，把绝对路径回给页面，
     * 页面再把路径写进一句话递给她 —— 她那边是 agent，会自己 read_image 打开看。
     * 不经过 dsh-world 的桥，也不用改它一行。
     */
    if (path === `${base}/photo` && req.method === 'POST') {
      void (async () => {
        try {
          const buf = await readBinary(req, 16 * 1024 * 1024)
          const kind = sniffImage(buf)
          if (!kind) return send(res, 400, { error: '只收 png / jpg / webp / gif' })
          const dir = join(world.dshHome, 'an-shore-photos', worldId())
          mkdirSync(dir, { recursive: true })
          const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
          const file = join(dir, `${stamp}-${Math.random().toString(36).slice(2, 6)}.${kind.ext}`)
          writeFileSync(file, buf)
          return send(res, 200, { ok: true, path: file, bytes: buf.length, type: kind.type })
        } catch (error) {
          return send(res, error?.tooBig ? 413 : 400, { error: error?.message ?? '上传失败' })
        }
      })()
      return
    }
    /**
     * 手机给她发文件（不限图片）：收下来存 $DSH_HOME/an-shore-files/，回绝对路径。
     * 和 /photo 的区别只有一条——不认图片格式，什么都能传。
     * 她那边拿到路径，文本她自己 read、图片 read_image，别的看有没有对应工具。
     */
    if (path === `${base}/upload` && req.method === 'POST') {
      void (async () => {
        try {
          const buf = await readBinary(req, 20 * 1024 * 1024)
          if (!buf.length) return send(res, 400, { error: '空文件' })
          const raw = url.searchParams.get('name') ?? 'file.bin'
          // 只留文件名常用字符，长度截到 60，别让路径跑出目录
          const safe = raw.replace(/[\\/:*?"<>|\r\n]/g, '_').trim().slice(-60) || 'file.bin'
          const dir = join(world.dshHome, 'an-shore-files', worldId())
          mkdirSync(dir, { recursive: true })
          const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
          const file = join(dir, `${stamp}-${Math.random().toString(36).slice(2, 6)}-${safe}`)
          writeFileSync(file, buf)
          return send(res, 200, { ok: true, path: file, name: safe, bytes: buf.length })
        } catch (error) {
          return send(res, error?.tooBig ? 413 : 400, { error: error?.message ?? '上传失败' })
        }
      })()
      return
    }
    // ---- 她的认识 ----
    if (path === `${base}/know` && req.method === 'GET') {
      const page = url.searchParams.get('page')
      if (page) {
        const one = knowPage(page)
        if (!one) return send(res, 404, { error: `没有「${page}」这一页` })
        return send(res, 200, one)
      }
      return send(res, 200, { pages: knowPages() })
    }
    /**
     * 预览：她把一段话发过来，回渲染后的 HTML 和「人眼看到的字」。
     * 她要的是「发出去之前能自己看一眼」——plain 里没有星号和井号就说明渲染生效了。
     */
    if (path === `${base}/preview` && req.method === 'POST') {
      void (async () => {
        try {
          const body = JSON.parse((await readBody(req, 64 * 1024)) || '{}')
          const text = String(body?.text ?? '')
          if (!text.trim()) return send(res, 400, { error: 'text 不能为空' })
          return send(res, 200, {
            ok: true,
            html: mdToHtml(text),
            plain: mdToPlain(text),
            chars: text.length,
          })
        } catch (error) {
          return send(res, error?.tooBig ? 413 : 400, { error: error?.message ?? 'bad request' })
        }
      })()
      return
    }
    // ---- 她的习惯 ----
    if (path === `${base}/habits` && req.method === 'GET') {
      return send(res, 200, habitsOf())
    }
    // 她回话里的 [[img:绝对路径]]：只放行她自己的目录
    if (path === `${base}/file` && req.method === 'GET') {
      const wantW = Number(url.searchParams.get('w') ?? 0) || 0
      return serveLocalImage(res, url.searchParams.get('path') ?? '', wantW)
    }
    // ---- 她的小动画：预抠好 alpha 的 WebP 帧序列（_tools/pet/export-frames.cjs 导的）----
    // 一帧一个文件：lib/pet/<动作>/<NNN>.webp，12 帧/秒、每动作 60 帧、264x314。
    if (path === `${base}/pet-frame` && req.method === 'GET') {
      const name = url.searchParams.get('name') ?? 'idle'
      const n = Number(url.searchParams.get('n'))
      const known = { idle: 1, thinking: 1, sleep: 1, wave: 1, shy: 1, jump: 1, tickle: 1, angry: 1, startled: 1, mirror: 1, cat: 1, balloon: 1, flower: 1, dance: 1, swing: 1, maid: 1, whalebubble: 1, bluewhale: 1, tailslap: 1, stretch: 1, yawn: 1, lookaround: 1, hum: 1, float: 1, spin: 1, mutter: 1, celebrate: 1, doze: 1, curtsey: 1, ghost: 1, lion: 1 }
      if (!known[name] || !Number.isInteger(n) || n < 0 || n >= 60) return send(res, 404, { error: '没有这一帧' })
      try {
        const data = readFileSync(join(pluginDir, 'lib', 'pet', name, `${String(n).padStart(3, '0')}.webp`))
        res.writeHead(200, {
          'content-type': 'image/webp',
          'cache-control': 'public, max-age=86400',
          'content-length': data.byteLength,
        })
        return res.end(data)
      } catch {
        return send(res, 404, { error: '帧文件不见了' })
      }
    }
    // ---- 顶栏那个 Q 版头像（三种状态各一张）----
    if (path === `${base}/avatar` && req.method === 'GET') {
      const want = url.searchParams.get('state')
      const state = want === 'thinking' || want === 'off' ? want : 'ok'
      try {
        const data = readFileSync(join(pluginDir, 'lib', `avatar-${state}.png`))
        res.writeHead(200, {
          'content-type': 'image/png',
          'cache-control': 'public, max-age=3600',
          'content-length': data.byteLength,
        })
        return res.end(data)
      } catch {
        return send(res, 404, { error: '头像文件不见了' })
      }
    }
    // ---- 表情包：清单 + 取图 ----
    if (path === `${base}/memes` && req.method === 'GET') {
      const list = scanMemes()
      return send(res, 200, { count: list.items.length, tags: list.tags, items: list.items })
    }
    if (path === `${base}/meme` && req.method === 'GET') {
      const found = memeFile(url.searchParams.get('id') ?? '')
      if (!found) return send(res, 400, { error: '表情 id 不对' })
      try {
        const data = readFileSync(found.file)
        res.writeHead(200, {
          'content-type': MEME_TYPE[found.ext] ?? 'application/octet-stream',
          'cache-control': 'public, max-age=86400',
          'content-length': data.byteLength,
        })
        return res.end(data)
      } catch {
        return send(res, 404, { error: '这张表情不在了' })
      }
    }
    /**
     * 表情面板的缩略图：只取静帧、缩到 180 宽。
     * 图库里 GIF 单张近 1 MB，一屏十几张就是十几 MB，手机上根本转不动；
     * 面板里只要认得出是哪张，点下去才加载原图。
     */
    if (path === `${base}/memethumb` && req.method === 'GET') {
      void (async () => {
        const found = memeFile(url.searchParams.get('id') ?? '')
        if (!found) return send(res, 400, { error: '表情 id 不对' })
        if (!sharp) return send(res, 501, { error: '这个环境没有 sharp' })
        const width = Math.min(360, Math.max(80, Number(url.searchParams.get('w') ?? 180) || 180))
        const dir = join(world.dshHome, 'an-shore-meme-thumbs')
        // 缓存键带上 mtime+大小：图库里的图被换掉或删掉之后，旧缩略图不能再被端出来冒充新图。
        let key
        try {
          const info = statSync(found.file)
          key = createHash('md5').update(`${found.file}|${info.mtimeMs}|${info.size}`).digest('hex')
        } catch {
          return send(res, 404, { error: '表情图不在了' })
        }
        const cacheFile = join(dir, `${key}-${width}.jpg`)
        try {
          if (existsSync(cacheFile)) {
            const data = readFileSync(cacheFile)
            res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': data.byteLength, 'cache-control': 'public, max-age=86400' })
            return res.end(data)
          }
          const original = readFileSync(found.file)
          const small = await sharp(original, { animated: false }).resize({ width, withoutEnlargement: true }).jpeg({ quality: 72 }).toBuffer()
          mkdirSync(dir, { recursive: true })
          writeFileSync(cacheFile, small)
          res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': small.byteLength, 'cache-control': 'public, max-age=86400' })
          return res.end(small)
        } catch (error) {
          return send(res, 500, { error: `缩略图失败：${error?.message ?? error}` })
        }
      })()
      return
    }
    /**
     * 聊天里显示的表情：GIF 转成「会动的 webp」并缩到 240 宽。
     * 原图动辄 600 KB~1 MB，手机上（尤其走 Tailscale）等得肉眼可见；
     * 转完大概 200 KB 上下，动效还在。转不动就退回原图，不让气泡空着。
     */
    if (path === `${base}/memesmall` && req.method === 'GET') {
      void (async () => {
        const found = memeFile(url.searchParams.get('id') ?? '')
        if (!found) return send(res, 400, { error: '表情 id 不对' })
        const raw = () => {
          try {
            const data = readFileSync(found.file)
            res.writeHead(200, {
              'content-type': MEME_TYPE[found.ext] ?? 'application/octet-stream',
              'cache-control': 'public, max-age=86400',
              'content-length': data.byteLength,
            })
            res.end(data)
          } catch {
            send(res, 404, { error: '这张表情不在了' })
          }
        }
        // 只有 GIF 值得转；静态图给原图，本来就不大
        if (found.ext !== 'gif' || !sharp) return raw()
        const width = Math.min(320, Math.max(120, Number(url.searchParams.get('w') ?? 240) || 240))
        const dir = join(world.dshHome, 'an-shore-meme-thumbs')
        // 缓存键带上 mtime+大小：图被换掉或删掉之后，旧的动图 webp 不能再被端出来。
        let key
        try {
          const info = statSync(found.file)
          key = createHash('md5').update(`${found.file}|${info.mtimeMs}|${info.size}`).digest('hex')
        } catch {
          return send(res, 404, { error: '表情图不在了' })
        }
        const cacheFile = join(dir, `${key}-${width}.webp`)
        try {
          if (existsSync(cacheFile)) {
            const data = readFileSync(cacheFile)
            res.writeHead(200, { 'content-type': 'image/webp', 'content-length': data.byteLength, 'cache-control': 'public, max-age=86400' })
            return res.end(data)
          }
          const original = readFileSync(found.file)
          const small = await sharp(original, { animated: true }).resize({ width, withoutEnlargement: true }).webp({ quality: 70, effort: 2 }).toBuffer()
          mkdirSync(dir, { recursive: true })
          writeFileSync(cacheFile, small)
          res.writeHead(200, { 'content-type': 'image/webp', 'content-length': small.byteLength, 'cache-control': 'public, max-age=86400' })
          return res.end(small)
        } catch {
          return raw()
        }
      })()
      return
    }
    if (path === `${base}/thumb` && req.method === 'GET') {
      // 相册缩略图：原图动辄 2 MB，手机上解一张就卡；这里用 sharp 缩到 w 宽，落盘缓存
      void (async () => {
        const id = url.searchParams.get('id') ?? ''
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return send(res, 400, { error: '照片 id 不对' })
        if (!sharp) return send(res, 501, { error: '这个环境没有 sharp，没法缩图' })
        const width = Math.min(640, Math.max(80, Number(url.searchParams.get('w') ?? 320) || 320))
        const dir = join(world.dshHome, 'an-shore-thumbs')
        // 缓存名带世界：两条鱼的照片 id 可能撞，不带会把 A 的缩略图发给 B
        const file = join(dir, `${worldId()}-${id}-${width}.jpg`)
        const door = world.bridge(worldId())
        if (!door) return send(res, 503, { error: '找不到 bridge.json' })
        const prefix = door.sayPath.replace(/\/bridge\/say$/, '') || `/dsh-world/worlds/${worldId()}`
        // 缓存不能只认自己：照片删掉之后缩略图还躺在磁盘上，谁拿旧 id 来要都会拿到一张
        // 已经不存在的照片。所以先问上游「这张还在吗」，在才用缓存。
        // 用 GET 而不是 HEAD：上游的 console 路由只认 GET，HEAD 会回 405，
        // 那样每张缩略图都会被判成「不在了」，第二次请求就开始 404。
        // 只要状态码，所以拿到响应就把 body 丢掉，不把整张原图读进内存。
        if (existsSync(file)) {
          const alive = await (async () => {
            try {
              const probe = await fetchWorld(`${door.origin}${prefix}/console/photo?id=${encodeURIComponent(id)}`, {
                signal: AbortSignal.timeout(5_000),
              })
              probe.body?.cancel().catch(() => { })
              return probe.ok
            } catch {
              return undefined   // 上游没答上来：不当作「删了」，退回缓存，别把能看的图弄丢
            }
          })()
          if (alive === false) {
            // 原图确实不在了，顺手把过期缩略图删掉
            try { unlinkSync(file) } catch { /* 删不掉就算了 */ }
            return send(res, 404, { error: '这张照片不在了' })
          }
          const data = readFileSync(file)
          res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': data.byteLength, 'cache-control': 'public, max-age=86400' })
          return res.end(data)
        }
        try {
          const upstream = await fetchWorld(`${door.origin}${prefix}/console/photo?id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(20_000) })
          if (!upstream.ok) return send(res, upstream.status, { error: '取原图失败' })
          const original = Buffer.from(await upstream.arrayBuffer())
          const small = await sharp(original).rotate().resize({ width, withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer()
          mkdirSync(dir, { recursive: true })
          writeFileSync(file, small)
          res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': small.byteLength, 'cache-control': 'public, max-age=86400' })
          return res.end(small)
        } catch (error) {
          return send(res, 500, { error: `缩图失败：${error?.message ?? error}` })
        }
      })()
      return
    }
    if (path === `${base}/say` && req.method === 'POST') {
      void (async () => {
        try {
           const body = JSON.parse((await readBody(req)) || '{}')
          const raw = String(body?.text ?? '').trim()
          if (!raw) return send(res, 400, { error: 'text 不能为空' })
           const clientId = typeof body?.clientId === 'string' && /^[A-Za-z0-9._~-]{8,100}$/.test(body.clientId) ? body.clientId : ''
           const dedupeKey = clientId ? `say:${worldId()}:${clientId}` : ''
          // 整条是 [[表情:id]] / [[img:路径]] 的话，换成一句她能看懂的话
           const job = enqueue(memeToSpeech(raw), { dedupeKey })
           return send(res, 202, { id: job.id, status: job.status === 'done' || job.status === 'error' ? job.status : 'pending', deduped: Boolean(job.deduped) })
        } catch (error) {
          if (error?.conflict) return send(res, 409, { error: error.message })
          if (error?.tooMany) return send(res, 429, { error: error.message })
          if (error?.persistence) return send(res, 503, { error: error.message })
          return send(res, error?.tooBig ? 413 : 400, { error: error?.message ?? 'bad request' })
        }
      })()
      return
    }
    // ---- 群聊 ----
    // 群 = 一组世界 + 一份独立记录。你说一句，被叫到的鱼各自回；
    // 鱼之间看不到彼此（每条鱼是独立 session，这是架构决定的，不是实现偷懒）。
    if (path === `${base}/groups` && req.method === 'GET') {
      const list = readGroups().map((g) => {
        const members = (Array.isArray(g.worlds) ? g.worlds : []).map((wid) => {
          const door = world.bridge(wid)
          return { id: wid, name: door?.name ?? wid, ready: Boolean(door) }
        })
        return {
          id: g.id,
          name: g.name ?? g.id,
          worlds: Array.isArray(g.worlds) ? g.worlds : [],
          members,
          createdAt: g.createdAt ?? 0,
        }
      })
      return send(res, 200, { list })
    }
    if (path === `${base}/groups` && req.method === 'POST') {
      void (async () => {
        try {
          const body = JSON.parse((await readBody(req, 16384)) || '{}')
          const name = String(body?.name ?? '').trim().slice(0, 24)
          const wanted = Array.isArray(body?.worlds) ? body.worlds : []
          // 成员只能是配置里认的世界，别的 id 一律丢掉（否则能拿它探别人的目录）
          const allowed = new Set([opts.worldId, ...(Array.isArray(opts.worldIds) ? opts.worldIds : [])])
          const picked = [...new Set(wanted)].filter((id) => validWorldId(id) && allowed.has(id))
          if (picked.length < 2) return send(res, 400, { error: '群里至少要有两个世界' })
          if (!name) return send(res, 400, { error: '群名不能为空' })
          const list = readGroups()
          const id = typeof body?.id === 'string' && validWorldId(body.id) ? body.id : `g${Date.now().toString(36)}`
          const at = list.findIndex((g) => g.id === id)
          const one = {
            id,
            name,
            worlds: picked,
            createdAt: at >= 0 ? (list[at].createdAt ?? Date.now()) : Date.now(),
          }
          if (at >= 0) list[at] = one
          else list.push(one)
          saveGroups(list)
          return send(res, 200, { ok: true, group: one })
        } catch (error) {
          return send(res, 400, { error: error?.message ?? 'bad request' })
        }
      })()
      return
    }
    if (path === `${base}/groups` && req.method === 'DELETE') {
      const id = url.searchParams.get('id') ?? ''
      if (!validWorldId(id)) return send(res, 400, { error: '群 id 不合法' })
      saveGroups(readGroups().filter((g) => g.id !== id))
      // 记录跟着群一起删，不留孤儿文件
      try {
        unlinkSync(groupLogFile(id))
      } catch {
        /* 本来就没有记录 */
      }
      return send(res, 200, { ok: true })
    }
    if (path === `${base}/groups/say` && req.method === 'POST') {
      void (async () => {
        try {
          const gid = url.searchParams.get('id') ?? ''
          const group = groupOf(gid)
          if (!group) return send(res, 404, { error: '没有这个群' })
           const body = JSON.parse((await readBody(req)) || '{}')
          const raw = String(body?.text ?? '').trim()
          if (!raw) return send(res, 400, { error: 'text 不能为空' })
           const clientId = typeof body?.clientId === 'string' && /^[A-Za-z0-9._~-]{8,100}$/.test(body.clientId) ? body.clientId : ''
           const requestKey = clientId ? `group-request:${gid}:${clientId}` : ''
           const prior = requestKey ? idempotency.get(requestKey) : undefined
          const at = typeof body?.at === 'string' ? body.at : ''
          if (at && !validWorldId(at)) return send(res, 400, { error: '群成员编号无效' })
          const fingerprint = digest(JSON.stringify([raw, at]))
          if (prior && prior.kind === 'group' && Date.now() - prior.at <= IDEMPOTENCY_KEEP_MS) {
            if (prior.fingerprint !== fingerprint) return send(res, 409, { error: '发送编号已用于其他消息' })
            return send(res, 202, { ...prior.result, deduped: true })
          }
          const text = checkMessage(memeToSpeech(raw))
          const targets = group.worlds.filter(w => configuredWorlds().includes(w) && (!at || w === at))
          if (!targets.length) return send(res, 400, { error: '这个群里没有可用的对应成员' })

          // 先记「你说了什么」：不先写的话，鱼回得快时记录顺序会乱
          appendGroupLog(gid, { at: Date.now(), who: 'you', text: raw, to: at || undefined })

          const ids = []
          for (const wid of targets) {
            if (!world.bridge(wid)) {
              ids.push({ world: wid, error: '这条鱼没开' })
              continue
            }
            try {
              // enqueue 读的是 worldCtx 里的世界，所以必须在这个上下文里跑
              worldCtx.run(wid, () => {
                 const job = enqueue(text, { dedupeKey: clientId ? `group:${gid}:${wid}:${clientId}` : '' })
                job.group = gid
                ids.push({ world: wid, id: job.id })
              })
            } catch (error) {
              ids.push({ world: wid, error: error?.message ?? '发不出去' })
            }
          }
           const result = { ok: true, ids }
          if (requestKey) rememberIdempotency(requestKey, { kind: 'group', result, fingerprint })
          return send(res, 202, result)
        } catch (error) {
          if (error?.tooMany) return send(res, 429, { error: error.message })
          return send(res, error?.tooBig ? 413 : 400, { error: error?.message ?? 'bad request' })
        }
      })()
      return
    }
    if (path === `${base}/groups/history` && req.method === 'GET') {
      const gid = url.searchParams.get('id') ?? ''
      if (!validWorldId(gid)) return send(res, 400, { error: '群 id 不合法' })
      const limit = Math.min(1000, Math.max(10, Number(url.searchParams.get('limit') ?? 200) || 200))
      return send(res, 200, { id: gid, list: readGroupLog(gid, limit) })
    }
    // ---- 语音转文字 ----
    // 这台华为把系统的 voice_recognition_service 指向了
    // com.huawei.vassistant/.voiceui.service.FakeRecognitionService —— 一个空壳。
    // 手机端 SpeechRecognizer 会应答「就绪」但永远不出结果。
    // 所以改成：手机录音 → 这里 → 电脑上常驻的 whisper（127.0.0.1:8890）→ 文字回去。
    if (path === `${base}/voice` && req.method === 'POST') {
      void (async () => {
        try {
          const audio = await readBinary(req, 16 * 1024 * 1024)
          if (!audio.length) return send(res, 400, { error: '没收到音频' })
          let upstream
          try {
            upstream = await fetch('http://127.0.0.1:8890/', {
              method: 'POST',
              headers: { 'content-type': 'application/octet-stream' },
              body: audio,
              signal: AbortSignal.timeout(120_000),
            })
          } catch {
            return send(res, 503, { error: '语音服务没开（电脑上的 asr_server.py）' })
          }
          if (!upstream.ok) {
            const detail = await upstream.text().catch(() => '')
            return send(res, 502, { error: `语音服务出错：${String(detail).slice(0, 200)}` })
          }
          const data = await upstream.json().catch(() => ({}))
          return send(res, 200, { text: String(data?.text ?? ''), seconds: data?.seconds ?? null })
        } catch (error) {
          if (error?.tooBig) return send(res, 413, { error: '录音太长了' })
          return send(res, 500, { error: error?.message ?? '语音处理失败' })
        }
      })()
      return
    }
    if (path === `${base}/queue/cancel` && req.method === 'POST') {
      const job = jobs.get(url.searchParams.get('id'))
      if (!job || job.tripId || job.world !== worldId() || job.group) return send(res, 404, { error: '找不到这条消息' })
      if (job.status !== 'queued') return send(res, 409, { error: '已离开队列，无法撤回' })
      settle(job, { status: 'error', error: '已取消排队', cancelled: true })
      return send(res, 200, { ok: true })
    }
    if (path === `${base}/result` && req.method === 'GET') {
      const id = url.searchParams.get('id') ?? ''
      const job = jobs.get(id) ?? restoreResult(id)
      // 只认本世界的 job：拿着 A 的编号来 B 这儿取，当不存在
      if (!job || job.tripId || (job.world && job.world !== worldId())) return send(res, 404, { status: 'unknown' })
      if (job.status === 'done') return send(res, 200, { status: 'done', text: job.reply ?? '', handed: true, thought: job.thought ?? '' })
      if (job.status === 'error') return send(res, 200, {
        status: 'error', error: job.error, handed: job.handed === true,
        uncertain: job.uncertain === true, cancelled: job.cancelled === true, thought: job.thought ?? '',
      })
      return send(res, 200, {
        status: 'pending',
        queued: job.status === 'queued',
        handed: job.handed === true,
        busy: job.busy === true,
        position: job.status === 'queued' ? laneOf(job.world).queue.indexOf(job) + 1 : 0,
        waited: Math.round((Date.now() - (job.sentAt ?? job.at)) / 1000),
        // 还在想的时候也把已经想到的部分送出去：手机上就能边想边看
        thought: job.thought ?? '',
      })
    }
    // ---- 搜聊天记录：从最新往回扫，够了就停 ----
    if (path === `${base}/history/search` && req.method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim()
      if (!q) return send(res, 400, { error: 'q 不能为空' })
      if (q.length > 60) return send(res, 400, { error: '关键词太长' })
      const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'shore'
      const limit = Math.min(200, Math.max(5, Number(url.searchParams.get('limit') ?? 60) || 60))
      const needle = q.toLowerCase()
      const hits = []
      let names = []
      try {
        names = readdirSync(convDir()).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().reverse()
      } catch {
        names = []
      }
      let scanned = 0
      for (const name of names) {
        if (hits.length >= limit) break
        const day = name.slice(0, 10)
        let items = []
        try { items = readConvDay(readFileSync(join(convDir(), name), 'utf8'), scope) } catch { continue }
        for (const one of items) {
          scanned++
          if (!one.text.toLowerCase().includes(needle)) continue
           hits.push({ day, id: one.id, at: one.at, who: one.who, text: one.text })
          if (hits.length >= limit) break
        }
      }
      return send(res, 200, { q, scope, limit, scanned, hits })
    }
    // ---- 聊天记录：读她世界自己的 conversations，按天 ----
    if (path === `${base}/history/days` && req.method === 'GET') {
      const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'shore'
      return send(res, 200, { scope, days: convDays(scope).slice(0, 400) })
    }
    if (path === `${base}/history` && req.method === 'GET') {
      const day = url.searchParams.get('day') ?? dayKey(Date.now())
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(res, 400, { error: 'day 要 YYYY-MM-DD' })
      const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'shore'
      const limit = Math.min(400, Math.max(20, Number(url.searchParams.get('limit') ?? 100) || 100))
      const before = Number(url.searchParams.get('before') ?? 0) || 0
      let items = []
      try {
        items = readConvDay(readFileSync(join(convDir(), `${day}.jsonl`), 'utf8'), scope)
      } catch {
        items = []
      }
      // 优先使用记录锚点，同一毫秒的重复发言也能逐页翻完。
      const anchor = url.searchParams.get('beforeId')
      const focus = url.searchParams.get('focus')
      const anchorIndex = anchor ? items.findIndex(one => one.id === anchor) : -1
      const focusIndex = focus ? items.findIndex(one => one.id === focus) : -1
      const older = anchorIndex >= 0 ? items.slice(0, anchorIndex)
        : focusIndex >= 0 ? items.slice(0, focusIndex + 1)
        : before ? items.filter(one => one.at <= before) : items
      const slice = older.slice(-limit)
      return send(res, 200, { day, scope, total: items.length, items: slice, hasMore: older.length > slice.length })
    }
    if (path === base+'/notify' && req.method === 'GET') {
      // Legacy shells cannot stop or distinguish foreground. Retire their background queue.
      return send(res, 200, '0\n', 'text/plain; charset=utf-8')
    }
    if (path === base+'/events' || path === base+'/postcards' || path.startsWith(base+'/paintings/')) {
      if (wantWorld && !configuredWorlds().includes(wantWorld)) return send(res, 409, {error:'世界已移除'})
      const id=worldId()
      if (path === base+'/events' && req.method==='GET') return feed.read(id,url.searchParams,res,send)
      if (path.startsWith(base+'/paintings/') && req.method==='GET') {
        const art=path.slice(base.length+11)
        if (!pictures.includes(art)) return send(res,404,{error:'画作不存在'})
        const picture=readFileSync(join(pluginDir,'lib','paintings',art+'.webp'))
        res.writeHead(200,{'content-type':'image/webp','cache-control':'private, max-age=86400','content-length':picture.length})
        return res.end(picture)
      }
      if (path === base+'/postcards' && ['GET','POST'].includes(req.method)) {
        void (async()=>{
          let data
          if(req.method==='POST'){
            try { data=JSON.parse(await readBody(req,2048)) }
            catch {return send(res,400,{error:'设置格式有误'})}
          }
          try {
            const door=world.bridge(id)
            const name=Array.from(String(door?.name||'伙伴')).slice(0,18).join('')
            const state=req.method==='POST'?office.edit(id,data,name):office.get(id)
            if(!state)return send(res,400,{error:'出游选项无效，请刷新页面后重试'})
            if(data?.action==='depart'){
              trips.arm(id)
              const t=state.trip
              if(t?.writer && door){
                try{worldCtx.run(id,()=>enqueue(tripInvitation(t),{tripId:t.id,backAt:t.back}))}
                catch{log.warn('[岸] 出游写信暂不可用，回程将使用风景短笺')}
              }
            }
            send(res,200,{...state,name,canWrite:!!door && (!process.env.SHORE_PHONE||!!process.env.DEEPSEEK_API_KEY),zone:Intl.DateTimeFormat().resolvedOptions().timeZone})
          }catch(e){
            if(e?.conflict)return send(res,409,{error:e.message})
            send(res,503,{error:'信箱无法保存，请检查电脑端存储'})
          }
        })()
        return
      }
      return send(res,405,{error:'请求方式不支持'})
    }
    if (path === `${base}/inbox` && req.method === 'GET') {
      const since = Number(url.searchParams.get('since') ?? 0) || 0
      const box = inboxOf()
      const items = box.items.filter((one) => one.seq > since).map((one) => ({ seq: one.seq, kind: one.kind, text: one.text, at: one.at }))
      return send(res, 200, { cursor: box.seq, items })
    }

    // ---- 有哪些路能连进来 ----
    // 手机连接向导要填地址，但用户不一定知道自己的局域网 IP、Tailscale IP 长什么样。
    // 这个口子把本机所有能连的地址按方式列出来，照着填就行。
    if (path === `${base}/connect/ways` && req.method === 'GET') {
      const ways = []
      const seen = new Set()
      const push = (way, addr, note) => {
        if (!addr || seen.has(addr)) return
        seen.add(addr)
        ways.push({ way, addr, note })
      }
      for (const list of Object.values(networkInterfaces())) {
        for (const one of list ?? []) {
          if (one.internal || (opts.host !== '0.0.0.0' && opts.host !== '::' && one.address !== opts.host)) continue
          if (one.family === 'IPv4') {
            push(classifyV4(one.address), `http://${one.address}:${opts.port}${base}`)
          } else if (one.family === 'IPv6') {
            // 只列真能连的：链路本地(fe80)、私有段(fc00::/7)、Teredo(2001:0:) 都排除。
            // 不排的话，手机上会填一条根本连不上的地址，还以为是电脑没开。
            const ip = String(one.address).split('%')[0]
            if (/^fe80:/i.test(ip)) continue
            if (/^f[cd][0-9a-f]{2}:/i.test(ip)) continue
            if (/^2001:0:/i.test(ip)) continue
            if (ip === '::1') continue
            push('ipv6', `http://[${ip}]:${opts.port}${base}`)
          }
        }
      }
      if (tunnel.url) push('cloudflare', `${tunnel.url}${base}`)
      push('ssh', `http://127.0.0.1:${opts.port}${base}`, '需要自己把远端端口转到手机本地')
      return send(res, 200, { ways, port: opts.port, secret: opts.secret, tunnel: tunnel.url ?? null })
    }

    // ---- 读屏幕 / 代操作 ----
    // App 里那个无障碍服务说话的地方。口令和整站同一个，没有口令就走不到这儿。
    if (path === `${base}/a11y/snapshot` && req.method === 'POST') {
      void (async () => {
        try {
          const raw = await readBody(req, 256 * 1024)
          const snap = JSON.parse(raw || '{}')
          if (!snap || typeof snap !== 'object') throw new Error('不是 JSON')
          // 节点再砍一刀：App 那边已经限过 200，这里防一手异常大的包把网页拖死
          const nodes = Array.isArray(snap.nodes) ? snap.nodes.slice(0, 300) : []
          a11y.snapshot = {
            pkg: String(snap.pkg ?? '').slice(0, 120),
            w: Number(snap.w) || 0,
            h: Number(snap.h) || 0,
            nodes,
            at: Date.now(),
            // 诊断字段：App 读不到界面时会带 diag/wins/ev 上来。
            // 不往下传的话，网页上只能看到「节点 0」，分不清是没界面还是读不到。
            diag: snap.diag ? String(snap.diag).slice(0, 40) : undefined,
            wins: Number.isFinite(Number(snap.wins)) ? Number(snap.wins) : undefined,
            ev: Number.isFinite(Number(snap.ev)) ? Number(snap.ev) : undefined,
            src: snap.src ? String(snap.src).slice(0, 16) : undefined,
            gest: snap.gest ? String(snap.gest).slice(0, 40) : undefined,
          }
          a11y.seenAt = Date.now()
          a11y.error = undefined
          return send(res, 200, { ok: true })
        } catch (error) {
          a11y.error = error?.message ?? String(error)
          return send(res, error?.tooBig ? 413 : 400, { error: a11y.error })
        }
      })()
      return
    }
    if (path === `${base}/a11y/command` && req.method === 'GET') {
      // 取走即清空：同一条指令不能被取两次，否则点两下
      const out = a11y.queue.splice(0, a11y.queue.length)
      for (const one of out) a11y.running.push({ ...one })
      if (a11y.running.length > 60) a11y.running.splice(0, a11y.running.length - 60)
      return send(res, 200, out)
    }
    if (path === `${base}/a11y/ack` && req.method === 'POST') {
      void (async () => {
        try {
          const body = JSON.parse((await readBody(req, 8192)) || '{}')
          const id = String(body?.id ?? '')
          const at = id ? a11y.running.find((one) => one.id === id) : undefined
          if (at) {
            at.ok = !!body.ok
            if (body.note) at.note = String(body.note).slice(0, 200)
            at.doneAt = Date.now()
          }
          return send(res, 200, { ok: true })
        } catch (error) {
          return send(res, error?.tooBig ? 413 : 400, { error: error?.message ?? 'bad request' })
        }
      })()
      return
    }
    if (path === `${base}/a11y/view` && req.method === 'GET') {
      return send(res, 200, {
        seenAt: a11y.seenAt,
        // 30 秒内有上报就算「通着」。手机那边 10 秒一次心跳，界面静止也不会断；
        // 之前是 15 秒且界面不变不重发，界面停 45 秒就误判成「没在报」。
        alive: a11y.seenAt ? Date.now() - a11y.seenAt < 30000 : false,
        snapshot: a11y.snapshot,
        running: a11y.running.slice(-20),
        queued: a11y.queue.length,
        error: a11y.error,
      })
    }
    if (path === `${base}/a11y/act` && req.method === 'POST') {
      void (async () => {
        try {
          const body = JSON.parse((await readBody(req, 16384)) || '{}')
          const cmd = a11yCommand(body)
          if (!cmd) return send(res, 400, { error: '指令不认：act 只能是 click/clickText/input/back/home/swipe/scroll' })
          // 手机那边没在报屏幕，就别排一条永远不会被取走的指令
          if (!a11y.seenAt || Date.now() - a11y.seenAt > 60000) {
            return send(res, 409, { error: '手机那边没在报屏幕：确认无障碍服务开着、岸在前台' })
          }
          cmd.by = String(body.by ?? 'me').slice(0, 24)
          a11y.queue.push(cmd)
          // 队列要浅：积压说明 App 没在取，攒着只会越点越乱
          if (a11y.queue.length > 20) a11y.queue.splice(0, a11y.queue.length - 20)
          return send(res, 200, { ok: true, id: cmd.id })
        } catch (error) {
          return send(res, error?.tooBig ? 413 : 400, { error: error?.message ?? 'bad request' })
        }
      })()
      return
    }

    return send(res, 404, { error: 'not found' })
  }

  const server = http.createServer((req, res) => {
    try {
      handle(req, res)
    } catch (error) {
      log.warn(`[dsh-an-shore] 请求出错：${error?.message ?? error}`)
      try {
        send(res, 500, { error: 'internal' })
      } catch {
        /* 已经发过头了 */
      }
    }
  })
  server.on('error', (error) => {
    log.error(`[dsh-an-shore] 端口 ${opts.host}:${opts.port} 起不来：${error?.message ?? error}`)
  })

  ctx.effect(() => {
    server.listen(opts.port, opts.host, () => {
      const urls = lanUrls()
      log.info(`[dsh-an-shore] ${opts.pageTitle} 的门开了：${opts.host}:${opts.port}${base}`)
      for (const url of urls) log.info(`[dsh-an-shore] 手机地址：${url}`)
      if (!opts.secret) log.warn('[dsh-an-shore] 没设 secret，同一个网络里谁都能连进来；建议在配置里填一段口令')
      else if (!usableTunnelSecret(opts.secret)) log.warn('[dsh-an-shore] secret 不是适合公网隧道的随机口令；cloudflared 已禁用，请改成至少 12 位字母数字口令')
    })
    return () => {
      disposed = true
      clearInterval(cleanupTimer)
      if (saveTimer) { clearTimeout(saveTimer); saveIdempotency() }
      // 在飞的和排队的都要收干净：只清计时器而把 job 留在 jobs/queue 里，
      // 卸载后重新装起来会看到一堆永远「sent」的僵尸，队列也被它们堵着。
      for (const lane of lanes.values()) {
        for (const job of lane.queue) {
          if (job.timer) clearTimeout(job.timer)
          if (job.busyTimer) clearTimeout(job.busyTimer)
          job.status = 'error'
          job.error = '手机端已关闭'
        }
        lane.queue.length = 0
        const inflight = lane.inflight
        if (inflight) {
          if (inflight.timer) clearTimeout(inflight.timer)
          if (inflight.busyTimer) clearTimeout(inflight.busyTimer)
          inflight.status = 'error'
          inflight.error = '手机端已关闭'
          lane.inflight = undefined
        }
      }
      for (const job of jobs.values()) {
        if (job.timer) clearTimeout(job.timer)
        if (job.busyTimer) clearTimeout(job.busyTimer)
        job.timer = undefined
        job.busyTimer = undefined
      }
      unclaimed.clear()
      heardElsewhere.clear()
      server.close()
    }
  }, 'dsh-an-shore 手机口')

  // ---- 跨网：启动时顺手拉一条 cloudflared quick tunnel（不用手动起任何东西） ----
  const tunnel = { on: false, url: undefined, since: undefined, restarts: 0, lastError: undefined, exe: undefined }
  let tunnelChild
  let tunnelTimer
  let disposed = false

  function resolveCloudflared() {
    const candidates = [
      opts.cloudflaredPath,
      join(pluginDir, 'bin', 'cloudflared.exe'),
      join(pluginDir, 'bin', 'cloudflared'),
    ].filter((one) => typeof one === 'string' && one)
    for (const one of candidates) if (existsSync(one)) return one
    return undefined
  }

  function noteTunnel() {
    if (!tunnel.url) return
    try {
      writeFileSync(join(world.dshHome, 'an-shore-tunnel.txt'),
        `手机地址（不在同一个网络时用这条）：\n${tunnel.url}${base}\n\n更新于 ${new Date().toISOString()}\n`, 'utf8')
    } catch {
      /* 写不进去不影响隧道 */
    }
  }

  function startTunnel() {
    if(process.env.SHORE_PHONE)return
    if (disposed || settings.tunnel !== 'cloudflare') return
    // 没设口令就不开公网隧道：quick tunnel 的地址谁扫到谁进，等于把门开到整个互联网。
    // 局域网那条不受影响，照常可用。
    if (!usableTunnelSecret(opts.secret)) {
      tunnel.on = false
      tunnel.lastError = '口令太短、含占位符或字符不安全，不开公网隧道；请换成至少 12 位随机口令'
      log.warn(`[dsh-an-shore] ${tunnel.lastError}`)
      return
    }
    if (tunnelChild) return
    const exe = resolveCloudflared()
    tunnel.exe = exe
    if (!exe) {
      tunnel.lastError = '找不到 cloudflared.exe'
      log.warn('[dsh-an-shore] 想开隧道但找不到 cloudflared.exe：放到 <插件目录>/bin/ 下，或在配置里填 cloudflaredPath')
      return
    }
    let child
    try {
      child = spawn(exe, ['tunnel', '--url', `http://127.0.0.1:${opts.port}`, '--no-autoupdate'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      // 宿主环境不允许起子进程时（比如被沙箱挡住），隧道降级掉，绝不能连累插件本身
      tunnel.on = false
      tunnel.lastError = `起不来 cloudflared：${error?.message ?? error}`
      log.warn(`[dsh-an-shore] ${tunnel.lastError}；局域网那条照常可用`)
      return
    }
    tunnelChild = child
    tunnel.on = true
    tunnel.since = new Date().toISOString()

    const scan = (buf) => {
      const hit = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(String(buf))
      if (!hit || hit[0] === tunnel.url) return
      tunnel.url = hit[0]
      tunnel.restarts = 0
      tunnel.lastError = undefined
      noteTunnel()
      log.info(`[dsh-an-shore] 跨网地址：${tunnel.url}${base}`)
    }
    child.stdout?.on('data', scan)
    child.stderr?.on('data', scan)
    // 每次回调都先确认「我还是现在那个子进程」：stopTunnel 之后旧 child 的 exit 会迟到，
    // 迟到的那一下会清掉新隧道的状态、还会再排一次重连，把刚停掉的隧道又拉起来。
    child.on('error', (error) => {
      if (child !== tunnelChild) return
      tunnel.on = false
      tunnel.lastError = error?.message ?? String(error)
      log.warn(`[dsh-an-shore] cloudflared 起不来：${tunnel.lastError}`)
    })
    child.on('exit', (code) => {
      if (child !== tunnelChild) return
      tunnel.on = false
      tunnelChild = undefined
      if (disposed) return
      tunnel.restarts += 1
      const wait = Math.min(60_000, 3000 * 2 ** (tunnel.restarts - 1))
      tunnel.lastError = `隧道断了（exit ${code ?? '?'}），${Math.round(wait / 1000)} 秒后重连`
      log.warn(`[dsh-an-shore] ${tunnel.lastError}`)
      if (tunnelTimer) clearTimeout(tunnelTimer)
      tunnelTimer = setTimeout(() => {
        tunnelTimer = undefined
        startTunnel()
      }, wait)
      tunnelTimer.unref?.()
    })
  }

  function stopTunnel() {
    if (tunnelTimer) {
      clearTimeout(tunnelTimer)
      tunnelTimer = undefined
    }
    try {
      tunnelChild?.kill()
    } catch {
      /* 已经没了 */
    }
    tunnelChild = undefined
    tunnel.on = false
    tunnel.url = undefined
    tunnel.since = undefined
    tunnel.restarts = 0
  }

  ctx.effect(() => {
    startTunnel()
    return () => {
      disposed = true
      if (tunnelTimer) clearTimeout(tunnelTimer)
      stopTunnel()
    }
  }, 'dsh-an-shore 跨网隧道')

  // 她的回话靠这条事件流认领
  ctx.on('session/event', onSessionEvent)

  /**
   * 实时推理流：边想边看。
   *
   * session/event 是「提交之后」的整条消息，所以那条路只能等她说完才看得到过程。
   * agent/assistant-stream 是逐块吐的（chunk.type === 'reasoning-delta'），
   * 拼起来就是全过程，而且在「正在想」的时候就能往外送。
   *
   * 只认正在等回复的那个会话：agent.id 就是 sessionId，和 jobOfSession 对得上。
   */
  ctx.on('agent/assistant-stream', (payload) => {
    try {
      const {agent,frame}=payload||{}
      const sid=agent?.session?.id??agent?.id
      if(!sid||!frame)return
      const job=jobOfSession(sid)
      if(!job||job.tripId||job.gardenId)return
      if(Number.isSafeInteger(frame.revision)){
        if(frame.revision<=(job.streamRevision??-1))return
        job.streamRevision=frame.revision
      }
      if(frame.type==='start'){
        job.attempt=frame.attemptId
        job.liveThought=''
        job.thought=job.committedThought||''
        return
      }
      if(frame.attemptId && job.attempt && frame.attemptId!==job.attempt)return
      if(frame.type==='end'){
        if(frame.outcome?.kind==='abandoned'||frame.outcome?.eventType==='assistant/attempt'){
          job.liveThought=''
          job.thought=job.committedThought||''
        }
        return
      }
      const chunk=frame.chunk
      if(frame.type!=='chunk'||chunk?.type!=='reasoning-delta'||typeof chunk.text!=='string'||!chunk.text)return
      job.liveThought=capThought((job.liveThought||'')+chunk.text)
      job.thought=joinThought(job.committedThought,job.liveThought)
    } catch (error) {
      log.warn(`[dsh-an-shore] 收推理流失败：${error?.message ?? error}`)
    }
  })

  const cleanupTimer = setInterval(() => {
    const now = Date.now()
    // 只收终态的老结果；还挂着计时器的 job 有人管，别在这里删（删了计时器还在跑）
    for (const [id, job] of jobs) {
      if (job.status !== 'done' && job.status !== 'error') continue
      if (now - job.at > RESULT_KEEP_MS) jobs.delete(id)
    }
    for (const box of inboxes.values()) {
      while (box.items.length && now - box.items[0].at > RESULT_KEEP_MS) box.items.shift()
    }
    for (const [key, one] of unclaimed) if (now - one.at > UNCLAIMED_KEEP_MS) unclaimed.delete(key)
    let idempotencyChanged = false
    for (const [key, one] of idempotency) {
      if (now - Number(one.at || 0) > IDEMPOTENCY_KEEP_MS) {
        idempotency.delete(key)
        idempotencyChanged = true
      }
    }
    if (idempotencyChanged) saveIdempotency()
  }, 5 * 60_000)
  cleanupTimer.unref?.()

  log.info('[dsh-an-shore] 已装好；手机地址见 /diag 或启动日志')
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (one) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[one])
}

function headerValue(headers, name) {
  if (!headers) return undefined
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined
  const raw = headers[name] ?? headers[name.toLowerCase()]
  return Array.isArray(raw) ? (raw.length === 1 ? raw[0] : undefined) : raw
}

function sameSecret(supplied, expected) {
  if (typeof supplied !== 'string') return false
  const actual = Buffer.from(supplied)
  const wanted = Buffer.from(expected)
  return actual.length === wanted.length && timingSafeEqual(actual, wanted)
}
