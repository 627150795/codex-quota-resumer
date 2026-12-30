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
  const service = new Resumer({ ...store, reader, controls });

  let nextScan = 0;
  let failures = 0;
  let online = false;
  function publish() {
    const threads = service.threadRows();
    const visible = service.jobs.filter(j => ['waiting', 'submitting', 'queued', 'running', 'review'].includes(j.status));
    const groups = new Map();
    for (const job of visible.filter(j => j.manual)) {
      if (!groups.has(job.threadId)) groups.set(job.threadId, []);
      groups.get(job.threadId).push(job);
    }
    const jobs = [...visible.filter(j => !j.manual).reverse(), ...Array.from(groups.values()).flat()]
      .map(({ id, threadId, title, status, detail, updatedAt, dueAt, manual, failure, attempt, switchToken, message, sequence, predecessorId, sequenceBlocked }) =>
        ({ id, threadId, title, status, detail, updatedAt, dueAt, manual: !!manual, failure, attempt,
          message, sequence, predecessorId, sequenceBlocked,
          switchToken: status === 'waiting' && !service.state.checkSwitch ? switchToken : undefined }));
    try {
      store.publish({ pid: process.pid, updatedAt: now(), online, automatic: service.automatic, quitting: service.quitting, version: '2.1.2',
        threadCount: threads.length, lastScanAt: service.lastScanAt,
        owner: service.owner, follow: !!service.state.follow, threads,
        notice: service.quitting ? '正在退出续跑助手' : service.notice,
        quota: service.quota, jobs });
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
    while (!service.quitting) {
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
    reader.close();
    store.close();
  }
}
