import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request as httpRequest, Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../index.js';

const secret = 'fixture-an-secret';
const base = `/an/${secret}`;

/** 起一份岸（真实 HTTP 服务），返回请求用的 origin 与收尾用的 dispose。 */
async function boot(t, config = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-an-public-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  });

  // dsh-world 的桥：只需要一份 bridge.json + life.json，岸的 /health /settings /diag 不依赖真世界。
  const world = createServer((_req, res) => { res.writeHead(404); res.end(); });
  world.listen(0, '127.0.0.1');
  await once(world, 'listening');
  t.after(() => world.close());
  const worldDir = join(dir, 'worlds', 'default');
  await mkdir(worldDir, { recursive: true });
  await writeFile(join(worldDir, 'life.json'), JSON.stringify({ homeSessionId: 'default-home' }));
  await writeFile(join(worldDir, 'bridge.json'), JSON.stringify({
    origin: `http://127.0.0.1:${world.address().port}`,
    sayPath: '/dsh-world/worlds/default/bridge/say',
    token: 'fixture', name: '青鱼',
  }));

  const effects = [];
  const listen = Server.prototype.listen;
  let server;
  t.mock.method(Server.prototype, 'listen', function (_port, host, onListening) {
    server = this;
    return listen.call(this, 0, host, onListening);
  });
  const badLogs = [];
  apply({
    effect: start => effects.push(start()),
    on() {},
    logger: { info() {}, warn(message) { badLogs.push(String(message)); }, error(message) { assert.fail(message); } },
  }, { host: '127.0.0.1', port: 8899, secret, shoreHost: false, ...config });
  t.after(async () => {
    const closed = once(server, 'close');
    for (const dispose of effects.reverse()) dispose?.();
    await closed;
  });
  await once(server, 'listening');
  return { origin: `http://127.0.0.1:${server.address().port}`, port: server.address().port, badLogs };
}

test('an reports the address the request actually arrived on, not the local listen port', async t => {
  const app = await boot(t);
  const json = async (path, headers) => (await fetch(app.origin + base + path, { headers })).json();

  // 直连：Host 是真实的临时端口，不是配置里的 8899。
  const directHealth = await json('/health');
  assert.equal(directHealth.ok, true);
  assert.equal(directHealth.port, app.port);
  assert.equal(directHealth.origin, app.origin);
  const directSettings = await json('/settings');
  assert.equal(directSettings.urls[0], `${app.origin}${base}`);
  const directDiag = await json('/diag');
  assert.equal(directDiag.urls[0], `${app.origin}${base}`);
  assert.equal(directDiag.listen, `${app.origin}${base}`);
  assert.equal(directDiag.bind, '127.0.0.1:8899');

  // 反向代理 / 第三入口：请求从 3081 进来，X-Forwarded-* 给出对外地址。
  const viaProxy = { 'x-forwarded-host': '10.166.166.1:3081', 'x-forwarded-proto': 'http' };
  const proxyHealth = await json('/health', viaProxy);
  assert.equal(proxyHealth.port, 3081);
  assert.equal(proxyHealth.origin, 'http://10.166.166.1:3081');
  const proxySettings = await json('/settings', viaProxy);
  assert.equal(proxySettings.urls[0], `http://10.166.166.1:3081${base}`);
  const proxyDiag = await json('/diag', viaProxy);
  assert.equal(proxyDiag.urls[0], `http://10.166.166.1:3081${base}`);
  assert.equal(proxyDiag.listen, `http://10.166.166.1:3081${base}`);
  assert.equal(proxyDiag.bind, '127.0.0.1:8899');

  // 只改 Host 的代理（不设 X-Forwarded-*）也认。
  // （Node 的 fetch 会忽略调用方传的 Host，这里用 http.request 真发一个 Host 头。）
  const hostOnly = await new Promise((resolve, reject) => {
    const req = httpRequest(app.origin + base + '/health', { headers: { host: '10.166.166.1:3081' } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve(JSON.parse(body)));
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(hostOnly.origin, 'http://10.166.166.1:3081');
  // X-Forwarded-Host 只有主机名、端口在 X-Forwarded-Port 里。
  const splitPort = { 'x-forwarded-host': 'shore.example.com', 'x-forwarded-port': '3081', 'x-forwarded-proto': 'https' };
  assert.equal((await json('/health', splitPort)).origin, 'https://shore.example.com:3081');
});

test('an ignores a malformed forwarded host and falls back to the request Host', async t => {
  const app = await boot(t);
  const health = await (await fetch(app.origin + base + '/health', {
    headers: { 'x-forwarded-host': 'evil.example/path@x', 'x-forwarded-proto': 'javascript' },
  })).json();
  assert.equal(health.origin, app.origin);
  assert.equal(health.port, app.port);
  const settings = await (await fetch(app.origin + base + '/settings', {
    headers: { 'x-forwarded-host': 'has space' },
  })).json();
  assert.equal(settings.urls[0], `${app.origin}${base}`);
});

test('publicBase config wins over request headers for every self-reported address', async t => {
  const app = await boot(t, { publicBase: 'https://shore.example.com/prefix/' });
  const headers = { 'x-forwarded-host': 'ignored.example:1234', 'x-forwarded-proto': 'http' };
  const health = await (await fetch(app.origin + base + '/health', { headers })).json();
  assert.equal(health.origin, 'https://shore.example.com/prefix');
  assert.equal(health.port, 443);
  const settings = await (await fetch(app.origin + base + '/settings', { headers })).json();
  assert.equal(settings.urls[0], `https://shore.example.com/prefix${base}`);
  const diag = await (await fetch(app.origin + base + '/diag', { headers })).json();
  assert.equal(diag.listen, `https://shore.example.com/prefix${base}`);
  assert.equal(diag.urls[0], `https://shore.example.com/prefix${base}`);
});

test('an invalid publicBase is ignored with a warning and headers still work', async t => {
  const app = await boot(t, { publicBase: 'ftp://nope' });
  assert.ok(app.badLogs.some(line => line.includes('publicBase')));
  const health = await (await fetch(app.origin + base + '/health', {
    headers: { 'x-forwarded-host': '10.166.166.1:3081' },
  })).json();
  assert.equal(health.origin, 'http://10.166.166.1:3081');
});
