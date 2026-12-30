import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../index.js';

test('an authenticates its own upstream requests with a plugin-scoped host Peer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-an-host-auth-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  });

  const providers = [];
  const peers = [];
  let capturedHeader;
  const world = createServer((req, res) => {
    const admitted = providers.some(provider => provider.authenticate({ headers: req.headers }) !== undefined);
    if (req.url.endsWith('/console/snapshot')) {
      const value = req.headers['x-dsh-an-shore-host-peer'];
      capturedHeader = typeof value === 'string' ? value : undefined;
      if (!admitted) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ worldId: 'default', name: '鲸鲸', budget: { today: { yuan: 0 } }, cfc: { private: true } }));
      return;
    }
    res.writeHead(admitted ? 404 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: admitted ? 'not found' : 'unauthorized' }));
  });
  world.listen(0, '127.0.0.1');
  await once(world, 'listening');
  t.after(() => world.close());

  const worldDir = join(dir, 'worlds', 'default');
  await mkdir(worldDir, { recursive: true });
  await writeFile(join(worldDir, 'life.json'), JSON.stringify({ homeSessionId: 'default-home' }));
  await writeFile(join(worldDir, 'bridge.json'), JSON.stringify({
    origin: `http://127.0.0.1:${world.address().port}`,
    sayPath: '/dsh-world/worlds/default/bridge/say',
    token: 'fixture',
    name: '鲸鲸',
  }));

  const connection = {
    createPeer(options) {
      const abort = new AbortController();
      const peer = {
        principal: options.principal,
        interactions: options.interactions,
        signal: abort.signal,
        disposed: false,
        async dispose() {
          if (peer.disposed) return;
          peer.disposed = true;
          abort.abort();
        },
      };
      peers.push(peer);
      return peer;
    },
    authentication: {
      register(provider) {
        providers.push(provider);
        return async () => {
          const index = providers.indexOf(provider);
          if (index >= 0) providers.splice(index, 1);
        };
      },
    },
  };

  const effects = [];
  const handlers = new Map();
  const ctx = {
    effect(start) { effects.push(start()); },
    on(name, handler) { handlers.set(name, handler); },
    inject(dependencies, callback) {
      assert.deepEqual(dependencies, ['connection', 'connection.authentication']);
      const scopeDisposers = [];
      const scope = {
        connection,
        effect(start) { const dispose = start(); scopeDisposers.push(dispose); return dispose; },
      };
      callback(scope);
      ctx.effect(() => async () => {
        for (const dispose of scopeDisposers.splice(0).reverse()) await dispose();
      });
    },
    logger: { info() {}, warn() {}, error(message) { assert.fail(message); } },
  };

  const listen = Server.prototype.listen;
  let server;
  t.mock.method(Server.prototype, 'listen', function (_port, host, onListening) {
    server = this;
    return listen.call(this, 0, host, onListening);
  });
  const secret = 'fixture-an-secret';
  apply(ctx, { host: '127.0.0.1', port: 8899, secret, shoreHost: false });
  await once(server, 'listening');
  t.after(async () => {
    if (server.listening) {
      const closed = once(server, 'close');
      for (const dispose of effects.splice(0).reverse()) await dispose?.();
      await closed;
    }
  });

  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = `/an/${secret}`;

  assert.equal(providers.length, 1, 'one internal authentication provider');
  assert.equal(peers.length, 1, 'one plugin-owned Peer');
  assert.deepEqual(peers[0].principal, { kind: 'owner' });
  assert.equal(peers[0].interactions, 'none');

  const snapshot = await fetch(`${origin}${base}/w/console/snapshot`, {
    headers: { 'x-dsh-an-shore-host-peer': 'phone-supplied-value-must-not-win' },
  });
  assert.equal(snapshot.status, 200);
  const snapshotBody = await snapshot.json();
  assert.equal(snapshotBody.name, '鲸鲸');
  assert.equal('cfc' in snapshotBody, false, 'private CfC state must not reach the phone');
  assert.ok(capturedHeader, 'plugin sent its own host-auth header upstream');
  assert.notEqual(capturedHeader, 'phone-supplied-value-must-not-win');
  assert.equal(providers[0].authenticate({ headers: {} }), undefined);
  assert.equal(providers[0].authenticate({ headers: { 'x-dsh-an-shore-host-peer': 'wrong' } }), undefined);
  assert.equal(providers[0].authenticate({ headers: { 'x-dsh-an-shore-host-peer': capturedHeader } }), peers[0]);

  const direct = await fetch(`http://127.0.0.1:${world.address().port}/dsh-world/worlds/default/console/snapshot`);
  assert.equal(direct.status, 401);
  await direct.arrayBuffer();

  const diag = await (await fetch(`${origin}${base}/diag`)).json();
  assert.equal(diag.hostAuth, 'peer');

  for (const dispose of effects.splice(0).reverse()) await dispose?.();
  assert.equal(providers.length, 0, 'authentication provider withdrawn on unload');
  assert.equal(peers[0].disposed, true, 'Peer disposed on unload');
  assert.equal(peers[0].signal.aborted, true);
});
