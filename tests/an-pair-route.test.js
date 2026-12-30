import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../index.js';

test('pairing page works and write routes are guarded when no EasyTier runtime is installed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-an-pair-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, 'an-shore-settings.json'), JSON.stringify({ listen: false, pageTitle: '岸' }));
  const effects = [];
  const listen = Server.prototype.listen;
  let server;
  t.mock.method(Server.prototype, 'listen', function (_port, host, onListening) {
    server = this;
    return listen.call(this, 0, host, onListening);
  });
  const secret = 'fixture-an-secret';
  apply({
    effect: start => effects.push(start()),
    on: () => {},
    logger: { info() {}, warn() {}, error(message) { assert.fail(message); } },
  }, { host: '127.0.0.1', port: 8899, secret, shoreHost: false });
  t.after(async () => {
    const closed = server.listening ? once(server, 'close') : Promise.resolve();
    for (const dispose of effects.reverse()) dispose();
    await closed;
  });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = `/an/${secret}`;

  // 普通用户没放 EasyTier 核心：页面与状态接口给明确的可读结果，不是 404。
  const pair = await fetch(`${origin}${base}/pair`);
  assert.equal(pair.status, 200);
  assert.match(pair.headers.get('content-type'), /text\/html/);
  const html = await pair.text();
  assert.match(html, /岸桥 · 配对二维码/);
  assert.match(html, /x-dsh-world/);
  assert.match(html, /link\/status/);

  const status = await fetch(`${origin}${base}/link/status`);
  assert.equal(status.status, 200);
  const sj = await status.json();
  assert.deepEqual([sj.ok, sj.available, sj.core, sj.connected, sj.p2p], [true, false, false, false, false]);

  const pairing = await fetch(`${origin}${base}/link/pairing`);
  assert.equal(pairing.status, 200);
  const pj = await pairing.json();
  assert.deepEqual([pj.ok, pj.available], [false, false]);
  assert.match(pj.error, /easytier-core/);

  // 写接口：先查 content-type，再查 x-dsh-world；都不带时不会发生任何重启。
  const noType = await fetch(`${origin}${base}/link/reconnect`, { method: 'POST' });
  assert.equal(noType.status, 415);
  const wrongType = await fetch(`${origin}${base}/link/reconnect`, { method: 'POST', headers: { 'content-type': 'text/plain', 'x-dsh-world': '1' }, body: '{}' });
  assert.equal(wrongType.status, 415);
  const noHeader = await fetch(`${origin}${base}/link/reconnect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noHeader.status, 403);
  const crossSite = await fetch(`${origin}${base}/link/reconnect`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-world': '1', 'sec-fetch-site': 'cross-site' }, body: '{}' });
  assert.equal(crossSite.status, 403);
  const unavailable = await fetch(`${origin}${base}/link/reconnect`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-world': '1' }, body: '{}' });
  assert.equal(unavailable.status, 503);
  const getWrite = await fetch(`${origin}${base}/link/reconnect`);
  assert.equal(getWrite.status, 405);

  // 手机页面的设置抽屉里多了「配对二维码」入口。
  const page = await fetch(`${origin}${base}/chat`);
  assert.equal(page.status, 200);
  const chat = await page.text();
  assert.match(chat, /id="b-pair-pc"/);
  assert.match(chat, /location\.href = 'pair'/);
});
