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
  db.drain((...args) => messages.push(args));
  db.drain((...args) => messages.push(args));
  assert.deepEqual(messages, [['cancel', 'task']]);
  db.close();
  const after = openStore(dir);
  assert.deepEqual(after.state, db.state);
  after.close();
});
