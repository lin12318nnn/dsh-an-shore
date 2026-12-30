// 岸桥（岸·潮生 的电脑端 P2P 连接层）：由 dsh-an-shore 插件进程自己托管 EasyTier 核心与配对二维码。
// 运行时（EasyTier v2.7.2，LGPL-3.0）不随包分发：放在 $DSH_HOME/an-shore-host/easytier/
// （或用 AN_SHORE_RUNTIME 指定目录），按平台放 easytier-core 与 easytier-cli。
// 配置与日志在 $DSH_HOME/an-shore-host/；接口由 index.js 挂在 /an/<secret>/ 下（走手机口令）。
import { spawn, execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const requireHere = createRequire(import.meta.url);
const DEFAULT_PEERS = ['tcp://225284.xyz:11010', 'tcp://183.230.36.171:11010'];
const CORE_NAME = process.platform === 'win32' ? 'easytier-core.exe' : 'easytier-core';
const CLI_NAME = process.platform === 'win32' ? 'easytier-cli.exe' : 'easytier-cli';
const MAX_LOG = 512 * 1024;

function errorText(error) {
  return error && error.message ? error.message : String(error);
}

function hhmmss() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function portOpen(port, host = '127.0.0.1') {
  return new Promise((done) => {
    const socket = connect({ host, port });
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; try { socket.destroy(); } catch { /* ignore */ } done(value); };
    socket.setTimeout(350, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export function lanCandidates() {
  const out = [];
  const ifs = networkInterfaces();
  for (const [name, list] of Object.entries(ifs)) {
    if (/^(easytier|tailscale|radmin|zerotier|wintun|tun\d|utun|vEthernet|docker|vmware|virtual|loopback|zt|br-|virbr)/i.test(name)) continue;
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      out.push(a.address);
    }
  }
  const rank = (ip) => ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
  return out.sort((a, b) => rank(a) - rank(b));
}

export function validShorePath(p) {
  return typeof p === 'string' && p.startsWith('/an/') && !p.includes('?') && !p.includes('#') && !p.includes('..') && p.length > 4;
}

/** 共享节点列表：去空、去重、限 1–8 个，只接受 tcp/udp/ws/wss/tcp6/udp6://host:port。 */
export function normalizePeers(peers) {
  if (!Array.isArray(peers)) throw new Error('peers 必须是数组');
  const clean = [];
  for (const item of peers) {
    const value = String(item || '').trim();
    if (!value) continue;
    if (!/^(tcp|udp|ws|wss|tcp6|udp6):\/\/[^\s/]+:\d{1,5}$/.test(value)) throw new Error('共享节点格式不对：' + value);
    if (!clean.includes(value)) clean.push(value);
  }
  if (clean.length > 8) throw new Error('共享节点最多 8 个');
  if (!clean.length) throw new Error('至少保留一个共享节点');
  return clean;
}

export function buildPairingPayload(c) {
  if (!validShorePath(c.shorePath)) throw new Error('配对入口路径无效（需要 /an/<secret>）');
  if (!c.lanIp) throw new Error('没找到这台电脑的局域网地址（请确认电脑已连上网络）');
  return JSON.stringify({
    v: 1, n: c.networkName, s: c.networkSecret, i: c.phoneIpv4, p: c.prefixLength,
    r: c.lanIp, rp: c.shorePort, peers: c.peers, e: c.shorePath,
  });
}

export function parsePeerStatus(table, phoneIpv4, prefixLength) {
  const wanted = phoneIpv4 + '/' + prefixLength;
  for (const raw of String(table || '').replace(/\r/g, '').split('\n')) {
    if (!raw.includes('|')) continue;
    const cells = raw.split('|').map((c) => c.trim());
    if (!cells.some((c) => c === wanted || c.startsWith(wanted + ' '))) continue;
    if (cells.length < 11) continue;
    const cost = cells[3], latency = cells[4], loss = cells[5], tunnel = cells[8];
    if (/^p2p/i.test(cost)) return { connected: true, p2p: true, tunnel, latency, loss, status: '手机已直连 · ' + tunnel + ' · ' + latency + ' ms · 丢包 ' + loss };
    if (cost) return { connected: true, p2p: false, tunnel: '', latency, loss, status: '手机已连接（中继 ' + cost + '） · ' + latency + ' ms' };
  }
  return { connected: false, p2p: false, status: '等待手机连接…' };
}

/**
 * 创建一个岸桥宿主。不自动 boot：调用方先看 available()，有运行时文件才 boot()。
 * 同一个进程里只应该有一个宿主（dsh-an-shore 的 index.js 在 setup 里建一份，多世界共用）。
 */
export function createPhoneLinkHost(options = {}) {
  const dshHome = options.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh');
  const root = options.root || join(dshHome, 'an-shore-host');
  const configPath = join(root, 'config.json');
  const logPath = join(root, 'shore-host.log');
  const pluginDir = options.pluginDir || MODULE_DIR;
  const onLog = typeof options.log === 'function' ? options.log : null;
  const state = {
    booted: false, attached: false, starting: false, child: null, startedAt: 0,
    statusServer: null, statusPort: 0, portAttempted: false, lastError: '',
    statusCache: null, statusCacheAt: 0, qrCache: null, disposed: false,
  };

  function runtimeDir() {
    // 显式指定运行时目录时就用它，不再回退到内置/用户目录（测试与自定义部署都靠这个语义）
    if (options.runtimeDir) return options.runtimeDir;
    const list = [];
    if (process.env.AN_SHORE_RUNTIME) list.push(process.env.AN_SHORE_RUNTIME);
    list.push(join(root, 'easytier'));
    list.push(join(pluginDir, 'assets', 'shore', 'easytier'));
    for (const dir of list) if (existsSync(join(dir, CORE_NAME))) return dir;
    return list[0];
  }
  function coreExe() { return join(runtimeDir(), CORE_NAME); }
  function cliExe() { return join(runtimeDir(), CLI_NAME); }
  function available() { return existsSync(coreExe()); }

  function log(line) {
    try {
      if (!existsSync(root)) mkdirSync(root, { recursive: true });
      if (existsSync(logPath) && statSync(logPath).size > MAX_LOG) renameSync(logPath, logPath + '.1');
      appendFileSync(logPath, hhmmss() + ' ' + line + '\n');
    } catch { /* ignore */ }
    try { onLog?.(line); } catch { /* ignore */ }
  }

  let cfg = null;
  function currentConfig() {
    if (cfg) return cfg;
    try { mkdirSync(root, { recursive: true }); } catch { /* ignore */ }
    let loaded;
    if (existsSync(configPath)) {
      try { loaded = JSON.parse(readFileSync(configPath, 'utf8')); } catch (error) { log('[config] 读取失败，按默认重建：' + errorText(error)); }
    }
    if (!loaded || typeof loaded !== 'object') {
      loaded = {
        version: 1,
        networkName: 'shore-' + randomBytes(4).toString('hex'),
        networkSecret: randomBytes(6).toString('hex'),
        virtualIpv4: '10.88.88.1', prefixLength: 24, phoneIpv4: '10.88.88.2',
        lanIp: '', lanCidr: '', hostname: 'shore-pc', instanceName: 'shore-link',
        rpcPort: 15888, statusPort: 18890, peers: DEFAULT_PEERS.slice(),
        shorePort: 8899, shorePath: '',
      };
    }
    let changed = !existsSync(configPath);
    const defaults = { virtualIpv4: '10.88.88.1', phoneIpv4: '10.88.88.2', prefixLength: 24, hostname: 'shore-pc', instanceName: 'shore-link', rpcPort: 15888, statusPort: 18890 };
    for (const [k, v] of Object.entries(defaults)) if (loaded[k] === undefined || loaded[k] === null || loaded[k] === '') { loaded[k] = v; changed = true; }
    if (!Number.isInteger(loaded.rpcPort) || loaded.rpcPort < 1) { loaded.rpcPort = 15888; changed = true; }
    if (!Number.isInteger(loaded.statusPort) || loaded.statusPort < 1) { loaded.statusPort = 18890; changed = true; }
    if (!Number.isInteger(loaded.prefixLength)) { loaded.prefixLength = 24; changed = true; }
    if (!Array.isArray(loaded.peers) || !loaded.peers.length) { loaded.peers = DEFAULT_PEERS.slice(); changed = true; }
    if (!Number.isInteger(loaded.shorePort)) { loaded.shorePort = options.shorePort || 8899; changed = true; }
    const cand = lanCandidates();
    if (cand.length && (!loaded.lanIp || !cand.includes(loaded.lanIp))) { loaded.lanIp = cand[0]; changed = true; }
    if (loaded.lanIp && loaded.lanCidr !== loaded.lanIp + '/32') { loaded.lanCidr = loaded.lanIp + '/32'; changed = true; }
    // 入口路径只认本插件当前的 /an/<secret>（不读/不手写 cordis.patch.yml）。
    const shorePath = validShorePath(options.shorePath) ? options.shorePath : loaded.shorePath;
    if (validShorePath(shorePath) && loaded.shorePath !== shorePath) { loaded.shorePath = shorePath; changed = true; }
    if (options.shorePort && loaded.shorePort !== options.shorePort) { loaded.shorePort = options.shorePort; changed = true; }
    cfg = loaded;
    if (changed) {
      try { writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8'); } catch (error) { log('[config] save failed: ' + errorText(error)); }
    }
    return cfg;
  }

  function persist(next) {
    cfg = next;
    writeFileSync(configPath, JSON.stringify(next, null, 2), 'utf8');
  }

  function buildArgs(c) {
    const args = [
      '--no-tun', 'true', '-i', c.virtualIpv4 + '/' + c.prefixLength, '-n', c.lanCidr,
      '--network-name', c.networkName, '--network-secret', c.networkSecret,
      '--hostname', c.hostname, '--instance-name', c.instanceName, '--rpc-portal', String(c.rpcPort),
    ];
    if (Array.isArray(c.listeners) && c.listeners.length) args.push('-l', ...c.listeners);
    for (const peer of c.peers) args.push('-p', peer);
    return args;
  }

  function coreAlive() { return !!(state.child && state.child.exitCode === null); }

  async function startCore() {
    if (state.disposed || coreAlive() || state.starting) return;
    state.starting = true;
    try {
      const c = currentConfig();
      const exe = coreExe();
      if (!existsSync(exe)) { state.lastError = '未找到连接核心：' + exe; return; }
      if (await portOpen(c.rpcPort)) {
        state.attached = true;
        log('[host] rpc ' + c.rpcPort + ' 已被占用（可能已有旧的岸桥主机或核心在运行），先附着到它');
        return;
      }
      state.attached = false;
      log('[host] 启动核心 ' + exe + ' (rpc ' + c.rpcPort + ')');
      const child = spawn(exe, buildArgs(c), { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      state.child = child;
      state.startedAt = Date.now();
      state.lastError = '';
      state.statusCache = null;
      child.stdout.on('data', (d) => log('[core] ' + String(d).trimEnd()));
      child.stderr.on('data', (d) => log('[core:err] ' + String(d).trimEnd()));
      child.on('error', (error) => { state.lastError = '连接核心启动失败：' + errorText(error); log('[host] ' + state.lastError); });
      child.on('exit', (code) => { if (state.child === child) state.child = null; state.statusCache = null; log('[core] exited code=' + code); });
    } catch (error) {
      state.lastError = '连接核心启动失败：' + errorText(error);
      log('[host] ' + state.lastError);
    } finally { state.starting = false; }
  }

  async function stopCore() {
    const child = state.child;
    if (!child) return;
    state.child = null;
    try { child.kill(); } catch { /* ignore */ }
    for (let i = 0; i < 25; i++) {
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* ignore */ }
  }

  function runCli(args) {
    return new Promise((done) => {
      execFile(cliExe(), args, { encoding: 'utf8', timeout: 4000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => { done(error ? '' : String(stdout || '')); });
    });
  }

  async function status(force) {
    const now = Date.now();
    if (!force && state.statusCache && now - state.statusCacheAt < 600) return state.statusCache;
    const c = currentConfig();
    const exe = coreExe();
    const cliOk = existsSync(cliExe());
    const base = { ok: true, available: existsSync(exe), core: false, connected: false, p2p: false, attached: false, status: '', time: hhmmss() };
    let result;
    if (!base.available && !state.attached && !(await portOpen(c.rpcPort))) {
      result = { ...base, status: state.lastError || '未找到连接核心（easytier-core）' };
    } else {
      const rpcUp = await portOpen(c.rpcPort);
      const alive = coreAlive();
      base.core = rpcUp || alive;
      base.attached = state.attached;
      if (!rpcUp) result = { ...base, status: alive ? '正在启动连接核心…' : (state.lastError || '连接核心未运行') };
      else if (!cliOk) result = { ...base, status: '连接核心在运行（缺少 easytier-cli，读不到手机连接状态）' };
      else {
        const out = await runCli(['-p', '127.0.0.1:' + c.rpcPort, 'peer']);
        if (!out.trim()) result = { ...base, status: '正在连接共享节点…' };
        else result = { ...base, ...parsePeerStatus(out, c.phoneIpv4, c.prefixLength) };
      }
    }
    state.statusCache = result;
    state.statusCacheAt = now;
    return result;
  }

  function loadQrCode() {
    // 优先用随包内置的那份（qrcode-generator 2.0.4，与 npm 包里的 dist/qrcode.js 字节一致）：
    // 一键安装包/手工解包没有 node_modules 时也能出二维码；内置副本不在时再退回 npm 依赖。
    try {
      const bundled = requireHere('./assets/qrcode-generator/qrcode.js');
      if (typeof bundled === 'function' || typeof bundled?.default === 'function') return bundled.default || bundled;
    } catch { /* 继续尝试 npm 依赖 */ }
    const loaded = requireHere('qrcode-generator');
    return loaded.default || loaded;
  }

  function qrDataUrl(payload) {
    if (state.qrCache && state.qrCache.payload === payload) return state.qrCache.url;
    const qrcode = loadQrCode();
    const qr = qrcode(0, 'M');
    qr.addData(payload, 'Byte');
    qr.make();
    const url = qr.createDataURL(8, 4);
    state.qrCache = { payload, url };
    return url;
  }

  async function pairing() {
    if (!available()) throw new Error('还没装连接核心（把 easytier-core 与 easytier-cli 放到 $DSH_HOME/an-shore-host/easytier/ 后重启 DSH）');
    const c = currentConfig();
    const payload = buildPairingPayload(c);
    let qr = null, qrError = '';
    try { qr = qrDataUrl(payload); } catch (error) { qrError = errorText(error); log('[qr] ' + qrError); }
    const st = await status();
    return { ok: true, payload, qr, qrError, peers: c.peers.slice(), networkName: c.networkName, host: c.lanIp, port: c.shorePort, phoneIp: c.phoneIpv4 + '/' + c.prefixLength, status: st };
  }

  async function reconnect() {
    const c = currentConfig();
    if (state.attached && !coreAlive()) {
      if (await portOpen(c.rpcPort)) throw new Error('连接核心不是由 dsh-an-shore 启动的（可能还在运行旧的岸桥主机），请先退出它再重启 DSH');
      state.attached = false;
    }
    if (state.attached && await portOpen(c.rpcPort)) throw new Error('连接核心不是由 dsh-an-shore 启动的，无法重启它');
    state.qrCache = null;
    await stopCore();
    for (let i = 0; i < 25 && await portOpen(c.rpcPort); i++) await new Promise((r) => setTimeout(r, 80));
    await startCore();
    return status(true);
  }

  async function regenerate() {
    if (state.attached && !coreAlive()) throw new Error('连接核心不是由 dsh-an-shore 启动的（可能还在运行旧的岸桥主机），请先退出它再重启 DSH');
    await persist({ ...currentConfig(), networkSecret: randomBytes(9).toString('base64url') });
    await reconnect();
    return pairing();
  }

  async function setPeers(peers) {
    const clean = normalizePeers(peers);
    await persist({ ...currentConfig(), peers: clean });
    await reconnect();
    return pairing();
  }

  // 状态口只读：给手机页面做连接体检用，不含任何口令，也**不提供能重启核心的写接口**。
  function listenStatus() {
    if (state.statusServer || state.portAttempted || state.disposed) return;
    state.portAttempted = true;
    const port = currentConfig().statusPort || 18890;
    const server = createServer((req, res) => {
      const sendJson = (code, body, extra = {}) => {
        res.writeHead(code, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', ...extra });
        res.end(JSON.stringify(body));
      };
      try {
        const pathname = new URL(req.url || '/', 'http://localhost').pathname;
        if (pathname === '/status' && req.method === 'GET') {
          void status().then((s) => sendJson(200, { ok: true, status: s.status, p2p: s.p2p, connected: s.connected, core: s.core, time: s.time }, { 'access-control-allow-origin': '*' }))
            .catch((error) => sendJson(500, { ok: false, error: errorText(error) }));
          return;
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'content-type', 'cache-control': 'no-store' });
          return res.end();
        }
        sendJson(405, { ok: false, error: '状态口只提供只读的 GET /status' }, { allow: 'GET, OPTIONS' });
      } catch (error) { sendJson(400, { ok: false, error: errorText(error) }); }
    });
    server.on('error', (error) => {
      state.statusServer = null;
      log('[status] :' + port + ' 监听失败（' + (error.code || 'error') + '）：' + errorText(error));
    });
    server.listen(port, '0.0.0.0', () => { state.statusServer = server; state.statusPort = port; log('[status] 连接体检接口已开在 0.0.0.0:' + port); });
  }

  function onExit() {
    try { state.statusServer?.close(); } catch { /* ignore */ }
    try { state.child?.kill(); } catch { /* ignore */ }
  }

  function boot() {
    if (state.booted || state.disposed) return;
    state.booted = true;
    if (!available()) { state.lastError = '未找到连接核心：' + coreExe(); return; }
    listenStatus();
    process.once('exit', onExit);
    void startCore();
  }

  async function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    process.off('exit', onExit);
    try { state.statusServer?.close(); } catch { /* ignore */ }
    state.statusServer = null;
    await stopCore();
  }

  return {
    available, boot, status, pairing, reconnect, regenerate, setPeers, dispose,
    config: () => ({ ...currentConfig() }),
    state, root,
  };
}
