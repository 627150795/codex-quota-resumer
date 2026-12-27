import test from 'node:test';
import assert from 'node:assert/strict';
import { Resumer, continuation, quotaSnapshot } from '../engine.mjs';

function turn(id, status = 'failed', code = 'usageLimitExceeded', completedAt = 1000) {
  return { id, status, completedAt, error: code ? { codexErrorInfo: code } : null,
    items: [{ type: 'userMessage', content: [{ type: 'text', text: 'original' }] }] };
}
function thread(id) {
  return { id, name: '工作 ' + id, source: 'vscode', status: { type: 'notLoaded' }, updatedAt: 1000 };
}
function limits(allowed, primary = 10, secondary = 30) {
  return { ordinaryUsageAllowed: allowed, rateLimits: {
    primary: { usedPercent: primary, resetsAt: 1200 }, secondary: { usedPercent: secondary, resetsAt: 1600 },
  } };
}

function rig(all = true) {
  const r = {
    time: 1000, threads: [thread('a')], latest: { a: turn('failed') }, quota: limits(true),
    calls: [], sends: [], state: { jobs: [], since: 990, paused: false }, account: 'test',
    async request(method, p) {
      r.calls.push(method);
      if (method === 'account/read') return { account: { type: 'chatgpt' }, userId: r.account };
      if (method === 'thread/list') {
        assert.equal(p.currentAccountOnly, true);
        const data = r.threads.filter(t => !!t.archived === p.archived && (!p.includedThreadIds || p.includedThreadIds.includes(t.id)));
        const i = Number(p.cursor || 0);
        return { data: data.slice(i, i + 1), nextCursor: i + 1 < data.length ? String(i + 1) : null };
      }
      if (method === 'thread/turns/list') return { data: [r.latest[p.threadId]] };
      if (method === 'account/rateLimits/read') {
        if (r.quota instanceof Error) throw r.quota;
        return r.quota;
      }
      if (method === 'thread/read') return { thread: { status: { type: r.live || 'idle' } } };
      if (method === 'thread/resume') {
        r.beforeSend?.(p.threadId);
        return { thread: thread(p.threadId) };
      }
      if (method === 'turn/start') {
        assert.equal(r.saved.jobs.find(j => j.clientId === p.clientUserMessageId).status, 'submitting');
        r.sends.push(p);
        if (r.timeout) throw new Error('lost ACK');
        return { turn: { id: 'run' + r.sends.length, status: 'inProgress' } };
      }
      throw new Error(method);
    },
    close() {},
    restart() {
      r.state = structuredClone(r.saved || r.state);
      r.service = new Resumer({ reader: r, worker: () => r, clock: () => r.time, state: r.state,
        save: () => { r.saved = structuredClone(r.state); } });
    },
    async tick(n = 20) {
      r.time += n;
      if (all) r.state.scopes[await r.service.account()] ??= { all: true, ids: [] };
      await r.service.tick();
    },
    get job() { return r.state.jobs[0]; },
  };
  r.restart();
  return r;
}

test('both windows, spend restrictions, and unavailable usage permission block replay', () => {
  assert.equal(quotaSnapshot(limits(true, 100, 100), 1000).reset, 1600);
  assert.equal(quotaSnapshot(limits(true, 12, 100), 1000).allowed, false);
  assert.equal(quotaSnapshot(limits(false), 1000).allowed, false);
  assert.equal(quotaSnapshot(limits(null), 1000).allowed, null);
  const data = limits(true);
  data.rateLimitsByLimitId = { codex: { spendControlReached: true } };
  assert.equal(quotaSnapshot(data, 1000).allowed, false);
});

test('all pages, only last quota failure, no completed, stopped, archived, system or subagent work', async () => {
  const r = rig();
  for (const id of ['b','c','d','e','f','g','h','i']) r.threads.push(thread(id));
  r.threads[4].parentThreadId = 'a';
  r.threads[5].archived = true;
  Object.assign(r.latest, { b: turn('b','completed'), c: turn('c','interrupted',null),
    d: turn('d','failed','contextWindowExceeded'), e: turn('e'), f: turn('f'),
    g: { ...turn('g'), items: [] }, h: turn('h','failed','rateLimitExceeded'), i: turn('i','inProgress') });
  await r.tick();
  assert.deepEqual(r.state.jobs.map(j => j.threadId), ['a','h']);
  await r.tick();
  assert.equal(r.sends.length, 1);
  assert.deepEqual(r.sends[0].input, [{ type: 'text', text: continuation }]);
  assert.ok(!JSON.stringify(r.saved).includes('original'));
  r.latest.a = turn('run1', 'completed', null);
  await r.tick();
  assert.equal(r.job.status, 'completed');
  assert.equal(r.sends[1].threadId, 'h');
});

test('wait for early recovery, re-check immediately before sending, retry on network recovery', async () => {
  const r = rig();
  r.quota = limits(true, 55, 100);
  await r.tick();
  assert.equal(r.job.dueAt, 1600);
  r.quota = new Error('offline');
  await assert.rejects(r.tick(61), /offline/);
  r.quota = limits(true);
  r.beforeSend = () => { r.quota = limits(false); };
  await r.tick();
  assert.equal(r.sends.length, 0);
  r.beforeSend = null;
  r.quota = limits(true);
  await r.tick(61);
  assert.equal(r.sends.length, 1);
  assert.ok(r.time < 1600);
});

test('completed turn without a visible client id never triggers retry after restart', async () => {
  const r = rig();
  await r.tick(); await r.tick();
  r.restart();
  r.latest.a = turn('run1','completed',null);
  await r.tick(700); await r.tick(800);
  assert.equal(r.job.status, 'completed');
  assert.equal(r.sends.length, 1);
});

test('live worker outranks stale interrupted history, only matching completion counts', async () => {
  const r = rig();
  await r.tick(); await r.tick();
  r.live = 'active';
  r.latest.a = turn('run1','interrupted',null);
  await r.tick(3600);
  r.service.event('turn/completed', {threadId:'a', turn:turn('other','completed')});
  assert.equal(r.job.status, 'running');
  r.service.event('turn/completed', {threadId:'a', turn:turn('run1','completed')});
  assert.equal(r.job.status, 'completed');
  assert.equal(r.sends.length, 1);
});

test('visible message is not success; non-quota failure requires attention', async () => {
  const r = rig();
  await r.tick(); await r.tick();
  r.latest.a = turn('run1','failed','internalServerError');
  r.latest.a.items[0].clientId = r.sends[0].clientUserMessageId;
  await r.tick(900);
  assert.equal(r.job.status, 'review');
  assert.equal(r.sends.length, 1);
});

test('lost acknowledgment stays uncertain across restart, late client id resolves without a resend', async () => {
  const r = rig();
  r.timeout = true;
  await r.tick(); await r.tick();
  assert.equal(r.job.status, 'review');
  r.saved.jobs[0].status = 'submitting';
  r.restart();
  await r.tick(800);
  assert.equal(r.job.status, 'review');
  r.latest.a = turn('late','completed',null);
  r.latest.a.items[0].clientId = r.sends[0].clientUserMessageId;
  await r.tick();
  assert.equal(r.job.status, 'completed');
  assert.equal(r.sends.length, 1);
});

test('manual continuation during preflight and archival prevent replay', async () => {
  for (const archive of [true,false]) {
    const r = rig();
    await r.tick();
    r.beforeSend = () => {
      if (archive) r.threads[0].archived = true;
      else r.latest.a = turn('manual', 'completed', null);
    };
    await r.tick(); await r.tick();
    assert.equal(r.sends.length, 0);
    assert.equal(r.job.status, 'superseded');
  }
});

test('pause and cancellation persist; a later failure while offline is discovered on restart', async () => {
  const r = rig();
  await r.tick();
  r.service.command('pause');
  r.restart();
  await r.tick(900);
  r.service.command('cancel', r.job.id);
  r.service.command('resume');
  r.restart();
  await r.tick();
  assert.equal(r.sends.length, 0);
  r.latest.a = turn('new-failure');
  r.restart(); await r.tick(); await r.tick();
  assert.equal(r.state.jobs.length, 2);
  assert.equal(r.sends.length, 1);
});

test('pre-install interruption requires explicit queue action, stale history is skipped', async () => {
  const r = rig();
  r.latest.a.completedAt = 989;
  r.threads.push(thread('b'));
  r.latest.b = turn('old', 'failed', 'usageLimitExceeded', -800000);
  await r.tick(); await r.tick();
  assert.equal(r.state.jobs.length, 1);
  assert.equal(r.job.canQueue, true);
  assert.equal(r.sends.length, 0);
  r.service.command('queue', r.job.id);
  await r.tick();
  assert.equal(r.sends.length, 1);
});

test('another quota failure schedules a new attempt only after a fresh delay and recheck', async () => {
  const r = rig();
  await r.tick(); await r.tick();
  r.service.event('turn/completed', {threadId:'a',turn:turn('run1')});
  await r.tick();
  r.latest.a = turn('run1');
  await r.tick();
  assert.equal(r.sends.length, 1);
  await r.tick(300);
  assert.equal(r.sends.length, 2);
  assert.notEqual(r.sends[0].clientUserMessageId, r.sends[1].clientUserMessageId);
  assert.equal(r.state.jobs.length, 1);
});

test('approval, account change or cancellation mid-flight never authorizes work', async () => {
  for (const action of ['pause','cancel','account']) {
    const r = rig();
    await r.tick();
    r.beforeSend = () => {
      if (action === 'account') r.account = 'other';
      else r.service.command(action, r.job.id);
    };
    await r.tick();
    assert.equal(r.sends.length, 0);
  }
  const r = rig();
  await r.tick(); await r.tick();
  r.service.event('approval', {threadId:'a'});
  await r.tick();
  assert.equal(r.job.status, 'review');
  assert.equal(r.sends.length, 1);
});

function pick(r, action, threadId = 'a') {
  r.service.command(action, {owner:r.service.owner, threadId, turnId:r.latest[threadId]?.id});
}

test('all pages are visible, only picked threads can submit, selection persists per account', async () => {
  const r = rig(false);
  r.threads.push(thread('b'),thread('c'));
  r.latest.b = turn('other-failure');
  r.latest.c = turn('task','completed',null);
  await r.tick();
  assert.equal(r.service.threadRows().length,3);
  assert.equal(r.service.jobs.length,0);
  pick(r,'select','b');
  pick(r,'select','c');
  await r.tick();
  r.restart();
  await r.tick();
  assert.deepEqual(r.sends.map(p => p.threadId),['b']);
  assert.deepEqual(r.service.threadRows().map(t=>t.selected),[false,true,true]);
  const prev = r.service.owner;
  r.account = 'different';
  await r.tick();
  r.service.command('all',{owner:prev});
  assert.ok(!r.service.threadRows().some(t=>t.selected));
});

test('historical failure becomes eligible only after explicit selection, deselection blocks preflight', async () => {
  const r = rig(false);
  r.latest.a.completedAt = 900;
  await r.tick();
  assert.equal(r.job.status,'review');
  pick(r,'select');
  assert.equal(r.job.status,'waiting');
  r.beforeSend = () => pick(r,'deselect');
  await r.tick();await r.tick();
  assert.equal(r.sends.length,0);
  assert.equal(r.service.enabled('a'),false);
});

test('returning to selected-only mode blocks pending global jobs', async () => {
  const r = rig(false);
  await r.tick();
  pick(r,'all');
  await r.tick();
  assert.equal(r.job.status,'waiting');
  pick(r,'only');
  await r.tick();
  assert.equal(r.sends.length,0);
  pick(r,'select');
  await r.tick();
  assert.equal(r.sends.length,1);
});

test('one-time appointment waits for a confirmed outage and recovery, and sends just once', async () => {
  const r = rig(false);
  r.latest.a = turn('finished','completed',null);
  await r.tick();
  pick(r,'select');
  await r.tick();
  assert.equal(r.service.threadRows()[0].canReserve,true);
  pick(r,'reserve');pick(r,'reserve');
  await r.tick(400);
  assert.equal(r.sends.length,0);
  assert.equal(r.state.jobs.length,1);
  r.quota=limits(false);
  await r.tick(100);
  r.restart();
  r.quota=limits(true);
  await r.tick();
  assert.equal(r.sends[0].input[0].text,'继续');
  r.latest.a=turn('run1','completed',null);
  await r.tick();await r.tick();
  assert.equal(r.job.status,'completed');
  assert.equal(r.sends.length,1);
});

test('reservation is invalidated by new input, stopped turns and stale requests cannot be booked', async () => {
  const r=rig(false);
  r.latest.a=turn('old','completed',null);
  r.quota=limits(false);
  await r.tick();
  pick(r,'select');
  await r.tick();
  r.service.command('reserve',{owner:r.service.owner,threadId:'a',turnId:'other'});
  assert.equal(r.state.jobs.length,0);
  pick(r,'reserve');
  r.latest.a=turn('manual','interrupted',null);
  r.quota=limits(true);
  await r.tick(100);
  pick(r,'reserve');
  assert.equal(r.job.status,'superseded');
  assert.equal(r.state.jobs.length,1);
  assert.equal(r.sends.length,0);
});

test('unchecking a booked thread revokes the reservation, even after choosing all later', async () => {
  const r = rig(false);
  r.latest.a = turn('idle','completed',null);
  r.quota = limits(false);
  await r.tick();
  pick(r,'select');
  await r.tick();
  pick(r,'reserve');
  pick(r,'deselect');
  assert.equal(r.job.status,'cancelled');
  pick(r,'all');
  r.quota = limits(true);
  await r.tick();
  assert.equal(r.sends.length,0);
});
