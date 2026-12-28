#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CodexClient } from './transport.mjs';
import { Resumer, now, describeFailure } from './engine.mjs';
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
    ...store, reader, controls, worker: () => new CodexClient({
      onEvent: (method, params) => service.event(method, params),
      onRequest: (_, params) => service.event('approval', params),
    }),
  });

  let nextScan = 0;
  let failures = 0;
  let online = false;
  function publish() {
    const threads = service.threadRows();
    const jobs = service.jobs.filter(j => ['waiting', 'submitting', 'queued', 'running', 'review'].includes(j.status))
      .map(({ id, threadId, title, status, detail, updatedAt, dueAt, manual, failure, attempt, switchToken }) =>
        ({ id, threadId, title, status, detail, updatedAt, dueAt, manual: !!manual, failure, attempt,
          switchToken: status === 'waiting' && !service.state.checkSwitch ? switchToken : undefined }));
    try {
      store.publish({ pid: process.pid, updatedAt: now(), online, automatic: service.automatic, quitting: service.quitting, version: '2.0.4',
        threadCount: threads.length, lastScanAt: service.lastScanAt,
        owner: service.owner, follow: !!service.state.follow, threads,
        notice: service.quitting ? '正在退出，等待当前续跑结束' : service.notice,
        quota: service.quota, jobs: jobs.reverse() });
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
    }
  }
  const heartbeat = setInterval(publish, 3000);
  function controls() {
    store.drain((action, id) => {
      // Retain owner-scoped commands until the startup scan can validate them.
      if (!service.lastScanAt && !['quit', 'refresh'].includes(action)) return false;
      service.command(action, id);
      nextScan = 0;
      publish();
    });
  }
  const control = setInterval(controls, 500);
  const quit = () => service.command('quit');
  process.once('SIGINT', quit);
  process.once('SIGTERM', quit);
  publish();
  try {
    while (!service.quitting || service.workers.size) {
      if (nextScan > now()) {
        await sleep(500);
        continue;
      }
      nextScan = now() + 20;
      try {
        await service.tick();
        online = true;
        failures = 0;
        nextScan = Math.min(nextScan, service.nextQuota, service.nextRetry);
      } catch (error) {
        if (error.code?.toString().startsWith('ERR_SQLITE')) throw error;
        online = false;
        service.quota = null;
        service.nextQuota = 0;
        const delay = Math.min(300, 10 * 2 ** Math.min(5, failures++));
        nextScan = now() + delay;
        service.notice = (error.stage ? describeFailure(error) : '后台检查失败，请检查 Codex 登录与连接') + '，' + delay + ' 秒后重试';
        store.record({ at: now(), status: '后台检查失败', detail: service.notice, attempt: failures, dueAt: nextScan });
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
