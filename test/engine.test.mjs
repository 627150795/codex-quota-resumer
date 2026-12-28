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
        if (!p.currentAccountOnly) {
          assert.ok(r.state.follow);
          assert.equal(p.includedThreadIds.length, 1);
        } else if (r.onlyLocal) return { data: [] };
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
      if (all) { r.state.autoSince[await r.service.account()] = 990; all = false; }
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
  pick(r,'autoOff');
  r.restart();
  await r.tick(900);
  pick(r,'cancel');
  pick(r,'autoOn');
  r.restart();
  await r.tick();
  assert.equal(r.sends.length, 0);
  r.latest.a = turn('new-failure','failed','usageLimitExceeded',r.time+1);
  r.restart(); await r.tick(); await r.tick();
  assert.equal(r.state.jobs.length, 2);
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
  for (const action of ['autoOff','cancel','account']) {
    const r = rig();
    await r.tick();
    r.beforeSend = () => {
      if (action === 'account') r.account = 'other';
      else pick(r,action);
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
  r.service.command(action, { owner: r.service.owner, threadId, turnId: r.latest[threadId]?.id, id: r.job?.id });
}

test('only actual turns from rolling 24h are listed, not recently renamed old threads', async () => {
  const r = rig(false);
  r.time = 100000;
  r.threads.push(thread('b'),thread('c'),thread('d'));
  r.threads[0].updatedAt = r.time;
  r.latest.a = turn('ancient','completed',null,r.time-86401);
  r.latest.b = turn('edge','completed',null,r.time-86400);
  r.latest.c = { ...turn('running','inProgress',null,null), startedAt:r.time-30 };
  r.latest.d = { ...turn('system','completed',null,r.time), items:[] };
  await r.tick(0);
  assert.deepEqual(r.service.threadRows().map(t=>t.threadId),['c','b']);
  await r.tick(1);
  assert.deepEqual(r.service.threadRows().map(t=>t.threadId),['c']);
  pick(r,'reserve','a');
  assert.equal(r.service.jobs.length,0);
});

test('V2 historical suggestions are not bookings, and moving to automatic never replays old failures', async () => {
  const r = rig(false);
  r.saved = { jobs:[{status:'review',canQueue:true}], scopes:{}, paused:true };
  r.restart();
  await r.tick();
  assert.equal(r.state.jobs.length,0);
  pick(r,'autoOn');
  r.restart();
  await r.tick();
  assert.equal(r.state.jobs.length,0);
  assert.equal(r.service.automatic,true);
  r.latest.a = turn('new','failed','usageLimitExceeded',r.time+1);
  r.threads[0].updatedAt++;
  await r.tick();await r.tick();
  assert.equal(r.sends.length,1);
  assert.equal(r.job.manual,false);
});

test('booking on a completed task runs once after a fresh window, even without exhaustion', async () => {
  const r = rig(false);
  r.latest.a = turn('finished','completed',null);
  await r.tick();
  assert.equal(r.service.threadRows()[0].canReserve,true);
  pick(r,'reserve'); pick(r,'reserve');
  await r.tick(50);
  assert.equal(r.sends.length,0);
  assert.equal(r.state.jobs.length,1);
  assert.equal(r.job.dueAt,1200);
  r.restart();
  r.quota.rateLimits.primary.resetsAt = 19200;
  await r.tick(131);
  assert.equal(r.sends[0].input[0].text,'继续');
  assert.equal(r.service.automatic,false);
  r.latest.a=turn('run1','completed',null);
  await r.tick();await r.tick();
  assert.equal(r.job.status,'completed');
  assert.equal(r.sends.length,1);
});

test('manual appointment survives auto switch, secondary exhaustion and unknown quota', async () => {
  const r=rig(false);
  r.quota=limits(false,100,100);
  await r.tick();
  pick(r,'reserve');
  pick(r,'autoOn');pick(r,'autoOff');
  await r.tick();
  assert.equal(r.job.dueAt,1600);
  r.quota=limits(true,10,100);
  await r.tick(200);
  r.quota=limits(null);
  await r.tick(420);
  assert.equal(r.sends.length,0);
  r.quota=limits(true);
  await r.tick(70);
  assert.equal(r.sends.length,1);
  assert.equal(r.job.manual,true);
});

test('a running turn does not get steered; a manual booking and automatic failure cannot double send', async () => {
  const r=rig();
  r.latest.a=turn('work','inProgress',null,null);
  r.quota=limits(false);
  await r.tick();
  pick(r,'reserve');
  await r.tick();
  r.quota=limits(true);
  await r.tick(65);
  assert.equal(r.sends.length,0);
  r.latest.a=turn('work','failed','usageLimitExceeded',r.time);
  await r.tick();
  assert.equal(r.state.jobs.length,1);
  assert.equal(r.sends.length,1);
  assert.equal(r.sends[0].input[0].text,'继续');
});

test('new turn, archive, explicit stop and cancelling during preflight prevent manual continuation', async () => {
  for (const action of ['new','archived','stopped','cancel']) {
    const r=rig(false);
    r.latest.a=turn('work','completed',null);
    r.quota=limits(false);
    await r.tick();pick(r,'reserve');await r.tick();
    if (action==='new') r.latest.a=turn('later','completed',null);
    if (action==='archived') r.threads[0].archived=true;
    if (action==='stopped') r.latest.a=turn('work','interrupted',null);
    if (action==='cancel') r.beforeSend=()=>pick(r,'cancel');
    r.quota=limits(true);
    await r.tick(120);
    assert.equal(r.sends.length,0);
    assert.ok(['superseded','cancelled'].includes(r.job.status));
  }
});

test('an outdated booking and an auto toggle from a different account are rejected', async () => {
  const r=rig(false);
  await r.tick();
  const owner=r.service.owner;
  r.service.command('reserve',{owner,threadId:'a',turnId:'wrong'});
  assert.equal(r.state.jobs.length,0);
  r.account='different';
  await r.tick();
  r.service.command('autoOn',{owner});
  assert.equal(r.service.automatic,false);
});

test('manual booking refuses stale percentages after the scheduled time and retries on confirmed reset', async () => {
  const r = rig(false);
  await r.tick();
  pick(r,'reserve');
  await r.tick(200);
  assert.equal(r.sends.length,0);
  r.quota.rateLimits.primary.resetsAt = 19200;
  await r.tick(65);
  assert.equal(r.sends.length,1);
});

test('an unloaded Desktop turn without an end timestamp is held until it has a result', async () => {
  const r = rig(false);
  r.latest.a = turn('work','interrupted',null,null);
  await r.tick();
  pick(r,'reserve');
  r.quota.rateLimits.primary.resetsAt = 19200;
  await r.tick(200);
  assert.equal(r.sends.length,0);
  r.latest.a = turn('work','completed',null,r.time);
  await r.tick();
  assert.equal(r.sends.length,1);
});

test('follow transfers an automatic job across restart and rechecks local history once', async () => {
  const r = rig();
  r.quota = limits(false);
  await r.tick();
  pick(r, 'followOn');
  pick(r, 'reserve');
  assert.equal(r.state.jobs.length, 1);
  assert.equal(r.job.manual, false);
  r.restart();
  r.account = 'B';
  r.onlyLocal = true;
  r.quota = limits(true);
  await r.tick();
  assert.equal(r.job.owner, r.service.owner);
  assert.equal(r.sends[0].input[0].text, continuation);
  r.account = 'test';
  await r.tick();
  assert.equal(r.sends.length, 1);
});

for (const previous of ['completed', 'superseded']) {
  test('follow keeps the next quota failure after an earlier ' + previous + ' transfer and restart', async () => {
    const r = rig();
    r.quota = limits(false);
    await r.tick();
    pick(r,'followOn');
    r.account = 'B';
    r.onlyLocal = true;
    r.quota = limits(true);
    if (previous === 'superseded') r.latest.a = turn('manual','completed',null,r.time);
    await r.tick();
    if (previous === 'completed') {
      r.latest.a = turn('run1','completed',null,r.time);
      await r.tick();
    }
    assert.equal(r.job.status,previous);
    const before = r.sends.length;
    delete r.saved.linked; // Upgrade a 2.0.1 queue with no active job or watched turn.
    r.restart();
    await r.tick();
    assert.equal(r.service.threadRows().length,1);
    r.threads[0].updatedAt = r.time;
    r.latest.a = turn('overnight','failed','usageLimitExceeded',r.time);
    r.quota = limits(false);
    await r.tick();
    assert.equal(r.state.jobs[1].status,'waiting');
    assert.equal(r.sends.length,before);
    r.restart();
    r.quota = limits(true);
    await r.tick(8 * 3600);
    await r.tick();
    assert.equal(r.sends.length,before+1);
    assert.equal(r.sends.at(-1).clientUserMessageId,'resumer-v2-overnight');
    assert.equal(r.state.jobs[1].origin,r.job.origin);
  });
}

test('a watched turn hits its limit between account scans', async () => {
  const r = rig();
  r.latest.a = turn('initial','inProgress',null,null);
  await r.tick();
  pick(r,'followOn');
  await r.tick();
  r.account = 'B';
  r.onlyLocal = true;
  r.latest.a = turn('initial');
  await r.tick();
  await r.tick();
  assert.equal(r.sends.length, 1);
});

test('manual cross-account booking respects original schedule unless quota interrupted', async () => {
  for (const limited of [false,true]) {
    const r = rig(false);
    if (!limited) r.latest.a = turn('done','completed',null);
    await r.tick();
    pick(r,'followOn');
    pick(r,'reserve');
    r.account = 'B';
    r.quota = limits(true);
    r.quota.rateLimits.primary.resetsAt = 1900;
    await r.tick();
    assert.equal(r.sends.length, limited ? 1 : 0);
    await r.tick(200);
    assert.equal(r.sends.length, 1);
    assert.equal(r.sends[0].input[0].text, '继续');
  }
});

test('no transfer by default, after opt-out, on changed history or an inaccessible thread', async () => {
  for (const mode of ['default','off','missing','different','blocked']) {
    const r = rig();
    r.quota = limits(false);
    await r.tick();
    if (mode !== 'default') pick(r,'followOn');
    r.account = 'B';
    await r.tick();
    if (mode === 'off') pick(r,'followOff');
    if (mode === 'missing') r.threads = [];
    if (mode === 'different') r.latest.a = turn('new','completed',null);
    if (mode !== 'blocked') r.quota = limits(true);
    await r.tick(80);
    assert.equal(r.sends.length, 0, mode);
    if (mode === 'off') {
      r.account = 'test';
      await r.tick();
      assert.equal(r.sends.length, 1);
    }
  }
});

test('a missing acknowledgement never transfers, even if the same turn appears on B', async () => {
  const r = rig();
  await r.tick();
  pick(r,'followOn');
  r.timeout = true;
  await r.tick();
  assert.equal(r.job.status,'review');
  r.account = 'B';
  await r.tick();
  pick(r,'reserve');
  await r.tick(100);
  assert.equal(r.state.jobs.length, 1);
  assert.equal(r.sends.length, 1);
});

test('pre-send retry survives restart, backs off, logs the stage and never records the raw error', async () => {
  const r = rig(), events = [];
  await r.tick();
  r.service.record = e => events.push(e);
  r.beforeSend = () => { throw Object.assign(new Error('private text'), { stage: 'thread/resume', code: 'ETIMEDOUT' }); };
  await r.tick();
  assert.equal(r.job.dueAt, r.time + 10);
  assert.equal(r.service.nextRetry, r.job.dueAt);
  assert.match(r.job.failure, /thread\/resume.*ETIMEDOUT/);
  assert.equal(events.at(-1).attempt, 1);
  assert.doesNotMatch(JSON.stringify(events), /private text/);
  r.restart();
  await r.tick(9);
  assert.equal(r.job.attempt, 1);
  await r.tick(1);
  assert.equal(r.job.dueAt, r.time + 20);
  r.beforeSend = null;
  await r.tick(20);
  assert.equal(r.job.failure, undefined);
  assert.equal(r.sends.length, 1);
});

test('manual takeover between retries supersedes the source instead of sending', async () => {
  const r = rig();
  await r.tick();
  r.beforeSend = () => { throw new Error('offline'); };
  await r.tick();
  r.latest.a = turn('manual','inProgress',null,null);
  await r.tick(10);
  assert.equal(r.job.status, 'superseded');
  assert.equal(r.sends.length, 0);
});

test('only a missing indexed rollout retries by matching local path, never a denied account', async () => {
  for (const reason of ['未找到原会话','当前账号无权恢复会话']) {
    const r = rig();
    r.threads[0].path = '/local/rollout-2026-a.jsonl';
    const original = r.request;
    r.request = async (method, params) => {
      if (method === 'thread/resume' && !params.path) {
        throw Object.assign(new Error(), { stage: method, reason, code: -32600 });
      }
      if (method === 'thread/resume') assert.equal(params.path,r.threads[0].path);
      return original(method,params);
    };
    await r.tick(); await r.tick();
    assert.equal(r.sends.length, reason === '未找到原会话' ? 1 : 0);
  }
});

function desktopWriter(r, pending = []) {
  const request = r.request;
  r.added = [];
  r.request = async (method, params) => {
    if (method === 'thread/resume') {
      throw Object.assign(new Error(), { code: -32600, stage: method, reason: '原会话已有写入进程' });
    }
    if (method === 'thread/queue/list') return { data: pending };
    if (method === 'thread/queue/add') {
      assert.equal(r.saved.jobs[0].status, 'submitting');
      r.added.push(params);
      if (r.timeout) throw Object.assign(new Error(), { stage: method, code: 'ETIMEDOUT' });
      return { queuedSubmission: { ...params, id: 'queued-one' } };
    }
    return request(method, params);
  };
}

test('active writer hands off exactly once and confirms the matching client id after restart', async () => {
  const r = rig();
  desktopWriter(r);
  await r.tick(); await r.tick();
  assert.equal(r.job.status,'queued');
  assert.equal(r.added[0].input[0].text, continuation);
  r.restart();
  await r.tick();
  const next = turn('desktop','interrupted',null,null);
  next.items[0].clientId = r.added[0].clientUserMessageId;
  r.latest.a = next;
  await r.tick();
  assert.equal(r.job.status,'running');
  r.latest.a = turn('desktop','completed',null);
  await r.tick();
  assert.equal(r.job.status,'completed');
  assert.equal(r.added.length,1);
  assert.equal(r.sends.length,0);
});

test('manual handoff on account switch, lost queue ack and existing desktop messages never double send', async () => {
  for (const mode of ['timeout','already','user']) {
    const r = rig(false);
    desktopWriter(r, mode === 'timeout' ? [] : [{clientUserMessageId: mode === 'user' ? 'user' : 'resumer-v2-failed'}]);
    r.quota = limits(false);
    await r.tick();
    pick(r,'reserve'); pick(r,'followOn');
    r.account = 'B';
    r.timeout = true;
    r.quota = limits(true);
    await r.tick();
    assert.equal(r.job.status,mode === 'already' ? 'queued' : 'review');
    r.restart();
    await r.tick(200);
    assert.equal(r.added.length,mode === 'timeout' ? 1 : 0);
    if (r.added.length) assert.equal(r.added[0].input[0].text,'继续');
    assert.equal(r.sends.length,0);
  }
});

test('turning follow off clears transferred thread links and does not replay on re-enable', async () => {
  const r = rig();
  await r.tick();
  pick(r,'followOn');
  r.account = 'B';
  r.onlyLocal = true;
  r.latest.a = turn('manual','completed',null,r.time);
  await r.tick();
  assert.ok(r.state.linked.a);
  pick(r,'followOff');
  await r.tick();
  assert.equal(r.service.threadRows().length,0);
  pick(r,'followOn');
  r.latest.a = turn('different','failed','usageLimitExceeded',r.time);
  r.restart();
  await r.tick(); await r.tick();
  assert.equal(r.service.threadRows().length,0);
  assert.equal(r.sends.length,0);
});
