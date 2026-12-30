import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';

test('panel gets rejection reasons and refresh waits for the actual scan', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'resumer-service-'));
  const gate = join(dir, 'allow-quota-reply');
  const started = join(dir, 'quota-requested');
  const fake = new URL('../transport.mjs', import.meta.url).href;
  const preload = `
    import { CodexClient } from ${JSON.stringify(fake)};
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    let reads = 0;
    CodexClient.prototype.request = async function(method) {
      if (method === 'account/read') return { account: { type: 'chatgpt' }, userId: 'fixture' };
      if (method === 'thread/list') return { data: [] };
      if (method === 'account/rateLimits/read') {
        if (++reads > 1) {
          writeFileSync(${JSON.stringify(started)}, '');
          while (!existsSync(${JSON.stringify(gate)})) await sleep(25);
        }
        return { ordinaryUsageAllowed: true, rateLimits: {} };
      }
      throw new Error(method);
    };
  `;
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    fileURLToPath(new URL('../codex-quota-resumer.mjs', import.meta.url)), '--data-dir', dir],
  { stdio: 'ignore', windowsHide: true });
  const closed = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) child.kill();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  const read = () => readFile(join(dir, 'dashboard.json'), 'utf8').then(JSON.parse);
  async function until(check) {
    for (let i = 0; i < 120; i++) {
      try {
        const result = await check();
        if (result) return result;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await sleep(50);
    }
    assert.fail('service did not reach the expected state');
  }
  async function command(action, id) {
    const requestId = randomUUID();
    const path = join(dir, 'commands', requestId);
    await writeFile(path + '.tmp', JSON.stringify({ action, id, requestId }));
    await rename(path + '.tmp', path + '.json');
    return requestId;
  }
  const initial = await until(async () => {
    const current = await read();
    return current.online && current;
  });
  const wrongAccount = await command('reserve', { owner: 'stale', messages: ['测试'] });
  const expiredQuit = await command('quit', { instanceId: 'old-service' });
  const refresh = await command('refresh');
  await until(() => readFile(started).then(() => true));
  const during = await read();
  assert.equal(during.instanceId, initial.instanceId);
  assert.equal(during.quitting, false);
  assert.match(during.commandResults[wrongAccount].message, /账号已变更/);
  assert.equal(during.commandResults[wrongAccount].ok, false);
  assert.equal(during.commandResults[expiredQuit].ok, false);
  assert.equal(during.commandResults[refresh], undefined);
  await writeFile(gate, '');
  const receipt = await until(async () => (await read()).commandResults[refresh]);
  assert.deepEqual(receipt, { ok: true, message: '已刷新额度与会话状态' });
});
