import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import {
  buildPairingPayload, createPhoneLinkHost, normalizePeers, parsePeerStatus, validShorePath,
} from '../phoneLink.js';

const requireFromTests = createRequire(import.meta.url);

const CORE_NAME = process.platform === 'win32' ? 'easytier-core.exe' : 'easytier-core';
const BASE = {
  networkName: 'shore-test', networkSecret: 's3cret', phoneIpv4: '10.88.88.2', prefixLength: 24,
  lanIp: '192.168.1.20', shorePort: 8899, peers: ['tcp://1.2.3.4:11010'], shorePath: '/an/abcdef123456',
};

test('buildPairingPayload keeps the v1 phone pairing shape and refuses missing pieces', () => {
  const payload = JSON.parse(buildPairingPayload(BASE));
  assert.deepEqual(payload, {
    v: 1, n: 'shore-test', s: 's3cret', i: '10.88.88.2', p: 24, r: '192.168.1.20', rp: 8899,
    peers: ['tcp://1.2.3.4:11010'], e: '/an/abcdef123456',
  });
  assert.throws(() => buildPairingPayload({ ...BASE, shorePath: '' }), /入口路径/);
  assert.throws(() => buildPairingPayload({ ...BASE, lanIp: '' }), /局域网地址/);
  assert.equal(validShorePath('/an/abcdef'), true);
  assert.equal(validShorePath('/an/ab?x=1'), false);
  assert.equal(validShorePath('/an/../etc'), false);
});

test('normalizePeers trims, dedupes and rejects malformed lists', () => {
  assert.deepEqual(normalizePeers([' tcp://1.2.3.4:11010 ', '', 'tcp://1.2.3.4:11010', 'udp://example.com:11010']), ['tcp://1.2.3.4:11010', 'udp://example.com:11010']);
  assert.throws(() => normalizePeers(['not a peer']), /格式不对/);
  assert.throws(() => normalizePeers([]), /至少保留一个/);
  assert.throws(() => normalizePeers('tcp://1.2.3.4:11010'), /必须是数组/);
  assert.throws(() => normalizePeers(Array.from({ length: 9 }, (_, i) => `tcp://10.0.0.${i + 1}:11010`)), /最多 8 个/);
});

test('parsePeerStatus reads the easytier-cli peer table for the phone node', () => {
  const table = [
    '| ipv4 | hostname | cost | lat(ms) | loss | rx | tx | tunnel | NAT | version |',
    '|---|---|---|---|---|---|---|---|---|---|',
    '| 10.88.88.1/24 | shore-pc | Local | - | - | - | - | - | Symmetric | 2.7.2 |',
    '| 10.88.88.2/24 | shore-phone | p2p | 21.50 | 0.0% | 1.2 kB | 2.0 kB | udp6 | Symmetric | 2.7.2 |',
  ].join('\n');
  const p2p = parsePeerStatus(table, '10.88.88.2', 24);
  assert.equal(p2p.connected, true);
  assert.equal(p2p.p2p, true);
  assert.equal(p2p.tunnel, 'udp6');
  assert.match(p2p.status, /手机已直连 · udp6 · 21\.50 ms/);
  const relay = parsePeerStatus('| 10.88.88.2/24 | shore-phone | relay | 88 | 0.0% | 1 | 1 | tcp | Symmetric | 2.7.2 |', '10.88.88.2', 24);
  assert.equal(relay.connected, true);
  assert.equal(relay.p2p, false);
  assert.match(relay.status, /中继 relay/);
  const waiting = parsePeerStatus(table.split('\n').slice(0, 3).join('\n'), '10.88.88.2', 24);
  assert.equal(waiting.connected, false);
  assert.equal(waiting.status, '等待手机连接…');
});

test('host without EasyTier runtime reports unavailable and does no disk or process side effects', () => {
  const home = mkdtempSync(join(tmpdir(), 'an-phone-link-'));
  try {
    const host = createPhoneLinkHost({ dshHome: home, runtimeDir: join(home, 'no-runtime'), shorePath: '/an/abcdef123456', shorePort: 8899 });
    assert.equal(host.available(), false);
    host.boot();
    assert.equal(existsSync(join(home, 'an-shore-host', 'config.json')), false);
    assert.equal(host.state.child ?? null, null);
    assert.equal(host.state.statusServer ?? null, null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('host with runtime builds the pairing payload and a scannable GIF QR without booting or spawning', async () => {
  const home = mkdtempSync(join(tmpdir(), 'an-phone-link-'));
  const runtime = join(home, 'easytier');
  try {
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, CORE_NAME), '');
    const host = createPhoneLinkHost({ dshHome: home, runtimeDir: runtime, shorePath: '/an/abcdef123456', shorePort: 8899 });
    assert.equal(host.available(), true);
    const cfg = host.config();
    assert.equal(cfg.shorePath, '/an/abcdef123456');
    assert.equal(cfg.shorePort, 8899);
    assert.match(cfg.networkName, /^shore-[0-9a-f]{8}$/);
    const pairing = await host.pairing();
    assert.equal(pairing.ok, true);
    assert.equal(pairing.qrError, '');
    assert.match(pairing.qr, /^data:image\/gif;base64,/);
    const payload = JSON.parse(pairing.payload);
    assert.equal(payload.v, 1);
    assert.equal(payload.n, cfg.networkName);
    assert.equal(payload.s, cfg.networkSecret);
    assert.equal(payload.e, '/an/abcdef123456');
    assert.equal(payload.rp, 8899);
    assert.equal(host.state.child ?? null, null, 'pairing() must not spawn the core');
    assert.equal(host.state.statusServer ?? null, null, 'pairing() must not listen on the status port');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('bundled qrcode-generator asset produces a GIF data URL on its own (no node_modules needed)', () => {
  const qrcode = requireFromTests('../assets/qrcode-generator/qrcode.js');
  assert.equal(typeof qrcode, 'function');
  const qr = qrcode(0, 'M');
  qr.addData(buildPairingPayload(BASE), 'Byte');
  qr.make();
  assert.match(qr.createDataURL(8, 4), /^data:image\/gif;base64,/);
});
