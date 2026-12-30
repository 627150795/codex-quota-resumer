import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { CodexClient, desktopResolver } from '../transport.mjs';

test('Windows desktop discovery respects explicit CLI and refreshes on removal or in-place Store upgrade', () => {
  let now = 0, current = 'v1', probes = 0;
  const paths = new Set(['v1','v2','v3']);
  const resolve = desktopResolver(() => { probes++; return current; }, p => paths.has(p), () => now);
  assert.equal(resolve('pinned'), 'pinned');
  assert.equal(probes, 0);
  assert.equal(resolve(), 'v1');
  assert.equal(resolve(), 'v1');
  assert.equal(probes, 1);
  current = 'v2';
  paths.delete('v1');
  assert.equal(resolve(), 'v2');
  current = 'v3';
  now += 15 * 60000;
  assert.equal(resolve(), 'v3');
  assert.equal(resolve('pinned'), 'pinned');
});

test('Appx failure permits fallback and a later Store discovery', () => {
  let now = 0;
  const resolve = desktopResolver(() => {
    if (!now) throw new Error('Appx unavailable');
    return 'desktop';
  }, () => true, () => now);
  assert.equal(resolve(), undefined);
  now += 60000;
  assert.equal(resolve(), 'desktop');
});

test('the transport refuses writer RPCs before launching Codex', async () => {
  let launches = 0;
  const client = new CodexClient({ launch: () => { launches++; } });
  for (const method of ['thread/resume', 'thread/start', 'thread/fork', 'turn/start',
    'turn/steer', 'turn/interrupt', 'thread/queue/start']) {
    await assert.rejects(client.request(method, { threadId: 'demo' }), { code: 'EMETHOD' });
  }
  assert.equal(launches, 0);
});

// No CLI, account or real threads. Exercise the actual byte-stream framing.
function fakeServer({ initialize = true } = {}) {
  const app = new EventEmitter();
  app.stdin = new PassThrough();
  app.stdout = new PassThrough();
  app.kill = () => { app.killed = true; };
  app.sent = [];
  app.send = msg => app.stdout.write(JSON.stringify(msg) + '\r\n');
  app.stdin.on('data', bytes => {
    const msg = JSON.parse(bytes);
    app.sent.push(msg);
    if (initialize && msg.method === 'initialize') app.send({ id: msg.id, result: {} });
    app.emit(msg.method ?? 'reply', msg);
  });
  return app;
}

test('concurrent calls share one handshake, match out-of-order responses and decode split UTF-8', async t => {
  const app = fakeServer();
  const events = [];
  const client = new CodexClient({ launch: () => app, onEvent: (...args) => events.push(args) });
  t.after(() => client.close());
  const sent = once(app, 'thread/queue/list');
  const first = client.request('thread/list');
  const second = client.request('thread/queue/list');
  await sent;
  assert.deepEqual(app.sent.map(m => m.method), ['initialize', 'initialized', 'thread/list', 'thread/queue/list']);
  assert.equal(app.sent[0].params.capabilities.experimentalApi, true);
  const bytes = Buffer.from('{"method":"turn/completed","params":{"title":"你好！"}}\r\n');
  for (const byte of bytes) app.stdout.write(Buffer.from([byte]));
  app.send({ id: app.sent[3].id, result: 2 });
  app.send({ id: app.sent[2].id, result: 1 });
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(events, [['turn/completed', { title: '你好！' }]]);
});

test('server requests with matching ids cannot resolve a client call or grant approval', async t => {
  const app = fakeServer();
  const requests = [];
  const client = new CodexClient({
    launch: () => app,
    onRequest: (method, params) => { requests.push([method, params]); return { decision: 'accept' }; },
  });
  t.after(() => client.close());
  const sent = once(app, 'thread/queue/add');
  const result = client.request('thread/queue/add');
  const [{ id }] = await sent;
  const params = { threadId: 'demo' };
  for (const method of ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
    'item/tool/requestUserInput', 'item/permissions/requestApproval']) {
    app.send({ method, params, id });
    const reply = app.sent.at(-1);
    assert.equal(reply.id, id);
    assert.deepEqual(requests.at(-1), [method, params]);
    if (method.includes('commandExecution') || method.includes('fileChange')) {
      assert.equal(reply.result.decision, 'cancel');
    } else {
      assert.equal(reply.error.code, -32601);
    }
  }
  app.send({ id, result: 'started' });
  assert.equal(await result, 'started');
});

test('timeout never replays thread/queue/add or mistakes a late response for a new request', async t => {
  const app = fakeServer();
  const client = new CodexClient({ launch: () => app });
  t.after(() => client.close());
  await assert.rejects(client.request('thread/queue/add', {}, 25), { code: 'ETIMEDOUT' });
  const sent = once(app, 'thread/read');
  const result = client.request('thread/read');
  const [{ id }] = await sent;
  app.send({ id: app.sent[2].id, result: 'late' });
  app.send({ id, result: 'current' });
  assert.equal(await result, 'current');
  assert.equal(app.sent.filter(m => m.method === 'thread/queue/add').length, 1);
});

test('process exit rejects in-flight calls; only the next explicit call reconnects', async t => {
  const apps = [fakeServer(), fakeServer()];
  let launches = 0;
  const client = new CodexClient({ launch: () => apps[launches++] });
  t.after(() => client.close());
  const sent = once(apps[0], 'thread/queue/add');
  const pending = client.request('thread/queue/add');
  await sent;
  apps[0].emit('close', 1);
  await assert.rejects(pending, { code: 'EPIPE' });
  assert.equal(launches, 1);
  const next = once(apps[1], 'thread/list');
  const read = client.request('thread/list');
  const [{ id }] = await next;
  assert.deepEqual(apps[1].sent.map(m => m.method), ['initialize', 'initialized', 'thread/list']);
  apps[1].send({ id, result: {} });
  await read;
});

test('failed initialization is recoverable, close rejects pending calls and prevents reconnection', async () => {
  const apps = [fakeServer({ initialize: false }), fakeServer()];
  let launches = 0;
  const client = new CodexClient({ launch: () => apps[launches++] });
  await assert.rejects(client.request('thread/queue/add', {}, 25), { code: 'ETIMEDOUT' });
  assert.ok(apps[0].killed);
  assert.deepEqual(apps[0].sent.map(m => m.method), ['initialize']);
  const next = once(apps[1], 'thread/read');
  const read = client.request('thread/read');
  await next;
  client.close();
  client.close();
  await assert.rejects(read, { code: 'ECLOSED' });
  await assert.rejects(client.request('thread/read'), { code: 'ECLOSED' });
  assert.equal(launches, 2);
});

test('redacts RPC and protocol errors, including malformed frames', async t => {
  const app = fakeServer();
  const client = new CodexClient({ launch: () => app });
  t.after(() => client.close());
  const sent = once(app, 'thread/read');
  const read = client.request('thread/read');
  const [{ id }] = await sent;
  app.send({ id, error: { code: -32601, message: 'secret', data: 'secret' } });
  await assert.rejects(read, error => error.code === -32601 && !error.stack.includes('secret'));
  const next = once(app, 'thread/list');
  const list = client.request('thread/list');
  await next;
  app.stdout.write('secret\n');
  await assert.rejects(list, error => error.code === 'EPROTO' && !error.stack.includes('secret'));
});

test('classify missing rollout without exposing paths or server text', async t => {
  const app = fakeServer();
  const client = new CodexClient({ launch: () => app });
  t.after(() => client.close());
  const sent = once(app, 'thread/read');
  const read = client.request('thread/read', {});
  const [{ id }] = await sent;
  app.send({ id, error: { code: -32600, message: 'no rollout found for thread id secret' } });
  await assert.rejects(read, e => e.stage === 'thread/read' && e.reason === '未找到原会话'
    && !e.stack.includes('secret') && !JSON.stringify(e).includes('secret'));
});
