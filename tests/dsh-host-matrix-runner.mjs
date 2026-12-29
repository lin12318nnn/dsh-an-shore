/**
 * Per-version DSH host matrix runner. The orchestrator copies this file into
 * `.matrix/v-<dsh-version>/runner.mjs` so bare package imports resolve to the
 * real @deepseek-ai host packages installed for that version, and imports
 * `dsh-an-shore` from the freshly packed local tarball.
 *
 * Every fake World route below is registered with auth: 'required'. That is
 * stricter than dsh-world's real anonymous /bridge/say route: it proves that
 * the plugin's own Peer reaches every upstream path, not just default-auth
 * console routes.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createNetServer } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as ConnectionModule from '@deepseek-ai/dsh-client-connection';

const require = createRequire(import.meta.url);
const versionOf = name => require(`${name}/package.json`).version;
const hostVersion = versionOf('@deepseek-ai/dsh-host-webserver');
const connectionVersion = versionOf('@deepseek-ai/dsh-client-connection');
const cordisVersion = versionOf('@deepseek-ai/cordis');
const MATRIX_VERSIONS = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.4.0-rc.1'];
if (!MATRIX_VERSIONS.includes(hostVersion)) throw new Error(`unexpected host version ${hostVersion}`);
if (connectionVersion !== hostVersion) throw new Error(`connection ${connectionVersion} != host ${hostVersion}`);

let sharpResolved = false;
try { require.resolve('sharp'); sharpResolved = true; } catch { /* optional; matrix installs it by default */ }
if (process.env.DSH_MATRIX_REQUIRE_SHARP === '1') {
  assert.equal(sharpResolved, true, 'matrix expected optional sharp for /thumb coverage');
}

const An = await import('dsh-an-shore');
assert.ok(An.Config, 'packaged dsh-an-shore must expose its Config schema');

const PREFIX = '/dsh-world/worlds/default';
const SECRET = 'matrix-an-secret';
const WORLD_TOKEN = 'world-token-fixture';
const PHONE_FORGED_PEER = 'phone-forged-host-peer-must-not-leak';
const PHONE_FORGED_WORLD_TOKEN = 'phone-forged-world-token-must-not-leak';
const PHONE_HEADERS = {
  'x-dsh-an-shore-host-peer': PHONE_FORGED_PEER,
  'x-dsh-world-token': PHONE_FORGED_WORLD_TOKEN,
  'x-phone-only': 'phone-only-must-not-leak',
  cookie: 'phone-cookie=must-not-leak',
  authorization: 'Bearer phone-auth-must-not-leak',
};
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const STAGE_SOURCE = [
  'const renderer = { shadowMap: { enabled: true } };',
  'renderer.shadowMap.enabled = true;',
  'key.shadow.mapSize.set(4096, 4096);',
  'beam.shadow.mapSize.set(2048, 2048);',
  'const quality = { samples: 4 };',
].join('\n') + '\n';
const SNAPSHOT = {
  worldId: 'default',
  name: '鲸鲸',
  timeZone: 'Asia/Shanghai',
  now: new Date().toISOString(),
  running: true,
  life: { status: 'idle', homeSessionId: 'default-home' },
  budget: { daily: null, today: { day: '2026-12-19', yuan: 1.25 } },
  cfc: { private: true, innerVoice: 'must-not-reach-phone' },
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, label, timeout = 4000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timeout waiting for ${label}`);
    await sleep(20);
  }
}
async function freePort() {
  const probe = createNetServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

const previousHome = process.env.DSH_HOME;
const home = await mkdtemp(join(tmpdir(), 'dsh-an-matrix-'));
process.env.DSH_HOME = home;
let ctx;
let connectionProto;
let originalCreatePeer;
let ownPeer;
const createdPeers = [];
const captures = [];
const checks = [];
let phoneOrigin = '';
let base = '';
const pass = label => { checks.push(label); console.log('  ok  ' + label); };

try {
  ctx = new Context();
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  await ctx.plugin(ConnectionModule, {});
  const worldOrigin = ctx.webServer.getOrigin();

  const worldDir = join(home, 'worlds', 'default');
  await mkdir(join(worldDir, 'conversations'), { recursive: true });
  await mkdir(join(worldDir, 'room'), { recursive: true });
  await writeFile(join(worldDir, 'life.json'), JSON.stringify({
    homeSessionId: 'default-home',
    dayPlan: { day: '2026-12-19', items: [] },
  }));
  await writeFile(join(worldDir, 'bridge.json'), JSON.stringify({
    origin: worldOrigin,
    sayPath: `${PREFIX}/bridge/say`,
    token: WORLD_TOKEN,
    name: '鲸鲸',
  }));
  await writeFile(join(worldDir, 'conversations', '2026-12-19.jsonl'), JSON.stringify({
    role: 'user', content: 'matrix fixture', occurredAt: '2026-12-19T01:00:00.000Z',
  }) + '\n');
  await writeFile(join(worldDir, 'room', '作息.md'), '# 作息\n');
  await writeFile(join(worldDir, 'room', '我是谁.md'), '# 我是谁\n');

  // Capture the real host Peer returned by connection.createPeer, without
  // replacing any auth logic. The prototype patch only observes the object.
  const service = ctx.connection;
  connectionProto = ConnectionModule.HostConnectionService?.prototype ?? Object.getPrototypeOf(service);
  originalCreatePeer = connectionProto.createPeer;
  assert.equal(typeof originalCreatePeer, 'function', 'real Connection exposes createPeer');
  connectionProto.createPeer = function (...args) {
    const peer = originalCreatePeer.apply(this, args);
    createdPeers.push(peer);
    return peer;
  };

  // Fake dsh-world. One required-auth prefix route mirrors World's console
  // routes; every upstream request is recorded with the Peer WebServer handed
  // to the route and with the headers Node actually sent.
  ctx.webServer.register({
    kind: 'prefix',
    path: PREFIX,
    auth: 'required',
    async handler(req, res, peer) {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const rest = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : url.pathname;
      let body = '';
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = Buffer.concat(chunks).toString('utf8');
      }
      captures.push({
        method: req.method,
        path: rest,
        query: Object.fromEntries(url.searchParams),
        headers: { ...req.headers },
        body,
        peer,
      });
      const json = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (req.method === 'GET' && rest === '/console/snapshot') return json(200, SNAPSHOT);
      if (req.method === 'GET' && rest === '/console/photo') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length });
        return res.end(PNG);
      }
      if (req.method === 'GET' && rest === '/room/js/stage.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        return res.end(STAGE_SOURCE);
      }
      if (req.method === 'POST' && rest === '/bridge/say') {
        if (req.headers['x-dsh-world-token'] !== WORLD_TOKEN) return json(403, { error: 'bad bridge token' });
        return json(202, { id: 'world-message-1' });
      }
      if (req.method === 'POST' && rest === '/console/modules') {
        return json(200, { ok: true });
      }
      return json(404, { error: 'not found' });
    },
  });

  // Every upstream endpoint is actually gated by the real host auth layer:
  // without plugin credentials, even a forged internal header gets 401.
  for (const [method, path] of [
    ['GET', '/console/snapshot'],
    ['GET', '/console/photo?id=photo-1'],
    ['GET', '/room/js/stage.js'],
    ['POST', '/bridge/say'],
  ]) {
    const response = await fetch(worldOrigin + PREFIX + path, {
      method,
      headers: { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
      body: method === 'POST' ? JSON.stringify({ text: 'unauthenticated' }) : undefined,
    });
    assert.equal(response.status, 401, `${method} ${path} must require auth`);
    await response.arrayBuffer();
  }
  for (const path of ['/console/snapshot', '/console/photo?id=photo-1', '/room/js/stage.js']) {
    const response = await fetch(worldOrigin + PREFIX + path, {
      headers: { 'x-dsh-an-shore-host-peer': PHONE_FORGED_PEER },
    });
    assert.equal(response.status, 401, `forged header must not authorize ${path}`);
    await response.arrayBuffer();
  }
  assert.equal(captures.length, 0, 'rejected requests must not reach the fake World handler');
  pass('upstream routes required-auth baseline (raw/forged header => 401)');

  const anPort = await freePort();
  An.apply(ctx, {
    host: '127.0.0.1',
    port: anPort,
    secret: SECRET,
    allowRemoteManagement: true,
  });
  phoneOrigin = `http://127.0.0.1:${anPort}`;
  base = `/an/${SECRET}`;

  for (let i = 0; i < 120; i++) {
    try {
      const response = await fetch(`${phoneOrigin}${base}/health`);
      if (response.ok) { await response.arrayBuffer(); break; }
      await response.arrayBuffer();
    } catch { /* listener still binding */ }
    if (i === 119) throw new Error('an listener did not become ready');
    await sleep(25);
  }
  ownPeer = await waitFor(
    () => createdPeers.find(peer => peer.principal?.kind === 'owner' && peer.interactions === 'none'),
    'plugin-owned Peer from real connection.createPeer',
  );
  assert.equal(createdPeers.length, 1, 'plugin should create exactly one Peer');
  pass(`plugin registered own Peer via real host (${hostVersion}, cordis ${cordisVersion})`);

  const phoneFetch = (path, init = {}) => {
    const headers = new Headers(init.headers);
    for (const [key, value] of Object.entries(PHONE_HEADERS)) headers.set(key, value);
    return fetch(phoneOrigin + base + path, { ...init, headers });
  };
  const clearCaptures = () => { captures.length = 0; };
  const waitCapture = (path, method = 'GET') => waitFor(
    () => captures.find(item => item.path === path && item.method === method),
    `${method} ${path} upstream request`,
  );
  const assertNoPhoneHeaders = (capture, label) => {
    const headers = capture.headers;
    assert.ok(headers['x-dsh-an-shore-host-peer'], `${label}: plugin's own auth header present`);
    assert.notEqual(headers['x-dsh-an-shore-host-peer'], PHONE_FORGED_PEER, `${label}: phone host-peer header not forwarded`);
    for (const key of ['x-phone-only', 'cookie', 'authorization']) {
      assert.equal(headers[key], undefined, `${label}: phone ${key} header not forwarded`);
    }
  };
  const assertOwnPeer = (capture, label) => {
    assert.ok(capture, `${label}: upstream request captured`);
    assert.equal(capture.peer, ownPeer, `${label}: route received the plugin-owned Peer`);
    assert.equal(capture.peer.principal.kind, 'owner', `${label}: owner principal`);
    assert.equal(capture.peer.interactions, 'none', `${label}: no browser interactions`);
    assertNoPhoneHeaders(capture, label);
  };

  // 1. proxyWorld: console snapshot
  clearCaptures();
  {
    const response = await phoneFetch('/w/console/snapshot');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.name, '鲸鲸');
    assert.equal(body.budget?.today?.yuan, 1.25);
    assert.equal('cfc' in body, false);
    const capture = await waitCapture('/console/snapshot');
    assertOwnPeer(capture, 'proxyWorld console/snapshot');
    assert.equal(capture.headers['x-dsh-world-token'], undefined, 'snapshot: phone x-dsh-world-token not forwarded');
    pass('proxyWorld: /w/console/snapshot');
  }

  // 2. proxyWorld: console photo bytes
  clearCaptures();
  {
    const response = await phoneFetch('/w/console/photo?id=photo-1', { headers: { accept: 'image/png' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), PNG);
    const capture = await waitCapture('/console/photo');
    assertOwnPeer(capture, 'proxyWorld console/photo');
    assert.equal(capture.query.id, 'photo-1');
    assert.equal(capture.headers['x-dsh-world-token'], undefined, 'photo: phone x-dsh-world-token not forwarded');
    pass('proxyWorld: /w/console/photo');
  }

  // 3. proxyWorld: room-lite stage script (physically upstream /room/js/stage.js)
  clearCaptures();
  {
    const response = await phoneFetch('/w/room-lite/js/stage.js');
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /renderer\.shadowMap\.enabled = false;/);
    assert.match(text, /key\.shadow\.mapSize\.set\(1024, 1024\);/);
    assert.match(text, /beam\.shadow\.mapSize\.set\(1024, 1024\);/);
    assert.match(text, /samples: 0/);
    const capture = await waitCapture('/room/js/stage.js');
    assertOwnPeer(capture, 'proxyWorld room-lite stage');
    assert.equal(capture.headers['x-dsh-world-token'], undefined, 'stage: phone x-dsh-world-token not forwarded');
    pass('proxyWorld: /w/room-lite/js/stage.js');
  }

  // 4. diag -> probeRoomPatch -> upstream stage.js
  clearCaptures();
  {
    const response = await phoneFetch('/diag');
    assert.equal(response.status, 200);
    const diag = await response.json();
    assert.equal(diag.hostAuth, 'peer');
    const roomCheck = diag.checks?.find(check => check.name === '小屋低画质补丁');
    assert.equal(roomCheck?.ok, true, `diag room patch probe: ${JSON.stringify(roomCheck)}`);
    const capture = await waitCapture('/room/js/stage.js');
    assertOwnPeer(capture, 'diag probeRoomPatch stage.js');
    assert.equal(capture.headers['x-dsh-world-token'], undefined, 'diag probe: no phone world token');
    pass('diag: probeRoomPatch stage.js');
  }

  // 5. phone /say -> enqueue/pump -> hand -> upstream bridge/say
  clearCaptures();
  {
    const response = await phoneFetch('/say', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '矩阵递话' }),
    });
    assert.equal(response.status, 202);
    const body = await response.json();
    assert.equal(body.status, 'pending');
    assert.ok(body.id);
    const capture = await waitCapture('/bridge/say', 'POST');
    assertOwnPeer(capture, 'hand bridge/say');
    assert.equal(capture.headers['x-dsh-world-token'], WORLD_TOKEN, 'hand uses bridge.json token, not phone header');
    assert.notEqual(capture.headers['x-dsh-world-token'], PHONE_FORGED_WORLD_TOKEN);
    assert.equal(capture.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(capture.body), { text: '矩阵递话' });
    pass('hand: POST /say -> upstream /bridge/say');
  }

  // 6. optional sharp thumbnail route -> console/photo
  if (sharpResolved) {
    clearCaptures();
    {
      const response = await phoneFetch('/thumb?id=photo-1&w=320');
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'image/jpeg');
      const image = Buffer.from(await response.arrayBuffer());
      assert.ok(image.length > 2 && image[0] === 0xff && image[1] === 0xd8, 'thumbnail is JPEG');
      const capture = await waitCapture('/console/photo');
      assertOwnPeer(capture, '/thumb console/photo');
      assert.equal(capture.query.id, 'photo-1');
      assert.equal(capture.headers['x-dsh-world-token'], undefined, 'thumb: phone world token not forwarded');
      pass('/thumb: console/photo');
    }
  } else {
    pass('/thumb: skipped (optional sharp not resolvable)');
  }

  // 7. proxyWorld: management POST (x-dsh-world + JSON body must be preserved)
  clearCaptures();
  {
    const response = await phoneFetch('/w/console/modules', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-world': '1' },
      body: JSON.stringify({ qq: false }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    const capture = await waitCapture('/console/modules', 'POST');
    assertOwnPeer(capture, 'proxyWorld console/modules');
    assert.equal(capture.headers['x-dsh-world'], '1');
    assert.equal(capture.headers['x-dsh-world-token'], undefined, 'modules: phone token not forwarded');
    assert.deepEqual(JSON.parse(capture.body), { qq: false });
    pass('proxyWorld: POST /w/console/modules');
  }

  // 8. bridge/say is not exposed as a phone proxy path; only hand reaches it.
  clearCaptures();
  {
    const response = await phoneFetch('/w/bridge/say', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'should not pass' }),
    });
    assert.equal(response.status, 403);
    await response.arrayBuffer();
    assert.equal(captures.length, 0, 'blocked /w/bridge/say must not hit upstream');
    pass('proxyWorld rejects direct /w/bridge/say');
  }

  console.log('DSH_MATRIX_RESULT ' + JSON.stringify({
    version: hostVersion,
    cordis: cordisVersion,
    checks,
    thumb: sharpResolved ? 'covered' : 'skipped',
  }));
} catch (error) {
  console.error('DSH_MATRIX_FAIL ' + (error?.stack || error));
  process.exitCode = 1;
} finally {
  try { if (ctx) await ctx.fiber.dispose(); } catch { /* report only original failure */ }
  try { if (connectionProto && originalCreatePeer) connectionProto.createPeer = originalCreatePeer; } catch { /* ignore */ }
  try { await rm(home, { recursive: true, force: true }); } catch { /* ignore */ }
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
}
