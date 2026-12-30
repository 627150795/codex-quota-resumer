import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../store.mjs';

test('single writer, durable recovery, control messages and snapshot isolated from queue', t => {
  const dir = mkdtempSync(join(tmpdir(), 'resumer 中文 '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openStore(dir);
  assert.throws(() => openStore(dir), /locked/);
  db.state.jobs.push({ id: 'task', status: 'submitting' });
  db.save();
  db.publish({ threadCount: 2 });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'dashboard.json'))), { threadCount: 2 });
  const control = join(dir, 'commands');
  writeFileSync(join(control, 'writing.tmp'), '{');
  writeFileSync(join(control, 'ready.json'), '\uFEFF{"action":"cancel","id":"task"}');
  const messages = [];
  db.drain(() => false); // A cold start must not delete commands before the account is known.
  db.drain((...args) => messages.push(args));
  db.drain((...args) => messages.push(args));
  assert.deepEqual(messages, [['cancel', 'task']]);
  db.close();
  const after = openStore(dir);
  assert.deepEqual(after.state, db.state);
  after.close();
});

test('retry log records local time, stage and due date, excluding titles, prompts and account identifiers', t => {
  const dir = mkdtempSync(join(tmpdir(), 'resumer-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  store.record({ at: 1800000000, threadId: 'abc', status: 'waiting', detail: 'thread/resume ETIMEDOUT',
    title: 'secret', owner: 'secret', input: 'secret', dueAt: 1800000010, attempt: 2 });
  store.close();
  const log = readFileSync(join(dir, 'retry.log'), 'utf8');
  assert.match(log, /abc.*第2次.*thread\/resume ETIMEDOUT.*下次检查/);
  assert.doesNotMatch(log, /secret/);
});

test('command acknowledgment and queue mutation survive replay of the same request file', t => {
  const dir = mkdtempSync(join(tmpdir(), 'resumer-command-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const control = join(dir, 'commands', 'reserve.json');
  const requestId = 'e0749404-e1ec-43b1-99c3-073059ee0f82';
  const raw = JSON.stringify({ action: 'reserve', id: { messages: ['one', 'two'] }, requestId });
  const store = openStore(dir);
  writeFileSync(control, raw);
  store.drain((action, target, request) => {
    assert.equal(request, requestId);
    store.state.jobs.push(...target.messages);
    store.save();
    return { ok: true, message: '两项已加入队列' };
  });
  store.close();

  const restarted = openStore(dir);
  try {
    writeFileSync(control, raw);
    restarted.drain(() => assert.fail('committed command was replayed'));
    assert.deepEqual(restarted.state.jobs, ['one', 'two']);
    assert.deepEqual(restarted.commandResults[requestId], { ok: true, message: '两项已加入队列' });
  } finally { restarted.close(); }
});
