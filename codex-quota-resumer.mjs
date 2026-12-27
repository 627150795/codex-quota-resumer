#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CodexClient } from './transport.mjs';
import { Resumer, now } from './engine.mjs';
import { openStore } from './store.mjs';

const { values } = parseArgs({ options: { 'data-dir': { type: 'string' }, check: { type: 'boolean' } } });
const reader = new CodexClient();

if (values.check) {
  // Diagnostic mode has neither a writable queue nor a client allowed to submit.
  const test = new Resumer({ reader, state: { jobs: [] }, save() {} });
  try {
    await test.tick();
    console.log(JSON.stringify({ threads: test.threadRows().length, quotaKnown: test.quota.allowed !== null,
      recentInterruptions: test.threadRows().filter(t => t.status === 'quota').length, notice: test.notice }));
  } finally { reader.close(); }
} else {
  const dir = resolve(values['data-dir'] || join(process.env.LOCALAPPDATA, 'CodexQuotaResumer', 'v2'));
  const store = openStore(dir);
  const service = new Resumer({
    ...store, reader, worker: () => new CodexClient({
      onEvent: (method, params) => service.event(method, params),
      onRequest: (_, params) => service.event('approval', params),
    }),
  });

  let nextScan = 0;
  let failures = 0;
  let online = false;
  function publish() {
    const threads = service.threadRows();
    const jobs = service.jobs.filter(j => ['waiting', 'submitting', 'running', 'review'].includes(j.status))
      .map(({ id, threadId, title, status, detail, updatedAt, dueAt, manual }) =>
        ({ id, threadId, title, status, detail, updatedAt, dueAt, manual: !!manual }));
    try {
      store.publish({ pid: process.pid, updatedAt: now(), online, automatic: service.automatic,
        threadCount: threads.length, lastScanAt: service.lastScanAt,
        owner: service.owner, follow: !!service.state.follow, threads,
        notice: service.quitting ? '正在退出，等待当前续跑结束' : service.notice,
        quota: service.quota, jobs: jobs.reverse() });
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
    }
  }
  const heartbeat = setInterval(publish, 3000);
  const control = setInterval(() => store.drain((action, id) => {
    service.command(action, id);
    nextScan = 0;
    publish();
  }), 500);
  const quit = () => service.command('quit');
  process.once('SIGINT', quit);
  process.once('SIGTERM', quit);
  publish();
  try {
    while (!service.quitting || service.jobs.some(j => ['running', 'submitting'].includes(j.status))) {
      if (nextScan > now()) {
        await sleep(500);
        continue;
      }
      nextScan = now() + 20;
      try {
        await service.tick();
        online = true;
        failures = 0;
        nextScan = Math.min(nextScan, service.nextQuota);
      } catch (error) {
        if (error.code?.toString().startsWith('ERR_SQLITE')) throw error;
        online = false;
        service.quota = null;
        service.nextQuota = 0;
        const delay = Math.min(300, 10 * 2 ** Math.min(5, failures++));
        nextScan = now() + delay;
        service.notice = error.message + '，' + delay + ' 秒后重试';
      }
      publish();
    }
  } finally {
    clearInterval(heartbeat);
    clearInterval(control);
    for (const worker of service.workers.values()) worker.close();
    reader.close();
    store.close();
  }
}
