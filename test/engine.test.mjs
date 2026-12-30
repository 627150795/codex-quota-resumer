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
          if (p.includedThreadIds) assert.equal(p.includedThreadIds.length, 1);
        } else if (r.onlyLocal) return { data: [] };
        const data = r.threads.filter(t => (!p.currentAccountOnly || !r.foreign?.has(t.id))
          && !!t.archived === p.archived && (!p.includedThreadIds || p.includedThreadIds.includes(t.id)))
          .sort((a, b) => b.updatedAt - a.updatedAt);
        const i = Number(p.cursor || 0);
        return { data: data.slice(i, i + 1), nextCursor: i + 1 < data.length ? String(i + 1) : null };
      }
      if (method === 'thread/turns/list') {
        const latest = r.latest[p.threadId];
        const delivered = /^run[0-9]+$/.test(latest?.id) && r.sends[Number(latest.id.slice(3)) - 1];
        const message = latest?.items[0];
        if (delivered?.threadId === p.threadId && message && !message.clientId) {
          message.clientId = delivered.clientUserMessageId;
        }
        return { data: [latest] };
      }
      if (method === 'thread/queue/list') {
        r.beforeSend?.(p.threadId);
        return { data: r.pending || [] };
      }
      if (method === 'thread/queue/add') {
        assert.equal(r.saved.jobs.find(j => j.clientId === p.clientUserMessageId).status, 'submitting');
        r.sends.push(p);
        if (r.timeout) throw new Error('lost ACK');
        return { queuedSubmission: { id: 'queued-' + r.sends.length, clientUserMessageId: p.clientUserMessageId } };
      }
      if (method === 'account/rateLimits/read') {
        if (r.quota instanceof Error) throw r.quota;
        return r.quota;
      }
      throw new Error(method);
    },
    close() {},
    restart() {
      r.state = structuredClone(r.saved || r.state);
      r.service = new Resumer({ reader: r, clock: () => r.time, state: r.state,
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
  r.latest.a = turn('run1');
  await r.tick();
  assert.equal(r.sends.length, 1);
  await r.tick(300);
  assert.equal(r.sends.length, 2);
  assert.notEqual(r.sends[0].clientUserMessageId, r.sends[1].clientUserMessageId);
  assert.equal(r.state.jobs.length, 1);
});

test('pause, account change or cancellation mid-flight never authorizes work', async () => {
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

function confirmSwitch(r, job = r.job) {
  assert.equal(job.status, 'waiting');
  assert.ok(job.switchToken);
  r.service.command('confirmSwitch', { owner: r.service.owner, id: job.id, token: job.switchToken });
  assert.ok(!job.switchToken);
}

test('follow transfers an automatic job across restart and requires explicit approval', async () => {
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
  assert.equal(r.sends.length, 0);
  confirmSwitch(r); await r.tick();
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
      confirmSwitch(r); await r.tick();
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
  confirmSwitch(r);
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
    assert.equal(r.sends.length, 0);
    confirmSwitch(r); await r.tick();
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
      confirmSwitch(r); await r.tick();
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
  r.beforeSend = () => { throw Object.assign(new Error('private text'), { stage: 'thread/queue/list', code: 'ETIMEDOUT' }); };
  await r.tick();
  assert.equal(r.job.dueAt, r.time + 10);
  assert.equal(r.service.nextRetry, r.job.dueAt);
  assert.match(r.job.failure, /thread\/queue\/list.*ETIMEDOUT/);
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

function desktopWriter(r, pending = []) {
  const request = r.request;
  r.added = [];
  r.request = async (method, params) => {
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
    assert.equal(r.added.length,0);
    confirmSwitch(r); await r.tick();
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

test('one unreachable or unfinished result never starves an unrelated due job', async () => {
  for (const mode of ['gone','unfinished','active','disconnect']) {
    const r = rig();
    r.threads.push(thread('b')); r.latest.b = turn('second');
    await r.tick(); await r.tick();
    if (mode === 'gone') r.threads.shift();
    if (mode === 'active') r.live = 'active';
    if (mode === 'disconnect') {
      const request = r.request;
      r.request = async (m,p) => {
        if (m === 'thread/read') throw Object.assign(new Error(),{code:'EPIPE'});
        return request(m,p);
      };
    }
    if (mode === 'unfinished') { r.restart(); r.latest.a = turn('run1','interrupted',null,null); }
    await r.tick(600);
    assert.deepEqual(r.sends.map(s => s.threadId),['a','b'],mode);
    if (mode === 'gone' || mode === 'unfinished') assert.equal(r.job.status,'review');
  }
});

test('a temporary interrupted history entry does not permanently cancel a confirmed quota failure', async () => {
  const r=rig();
  await r.tick();
  r.latest.a=turn('failed','interrupted',null,null);
  await r.tick();
  assert.equal(r.job.status,'waiting');
  r.latest.a=turn('failed');
  await r.tick();
  assert.equal(r.sends.length,1);
});

test('ignoring a lost acknowledgement cannot enable a new booking for that same source', async () => {
  const r=rig();
  r.timeout=true;
  await r.tick(); await r.tick();
  pick(r,'cancel');
  pick(r,'reserve');
  assert.equal(r.state.jobs.length,1);
  assert.equal(r.service.threadRows()[0].canReserve,false);
});

test('submission also protects a message already in the native queue', async () => {
  const r=rig();
  r.pending=[{clientUserMessageId:'user'}];
  await r.tick(); await r.tick();
  assert.equal(r.sends.length,0);
  assert.equal(r.job.status,'review');
  assert.ok(!r.calls.includes('thread/resume'));
});

test('rebooking after a preflight refusal clears final state', async () => {
  const r=rig(false);
  const pending=[{clientUserMessageId:'user'}];
  desktopWriter(r,pending); r.quota=limits(false);
  await r.tick(); pick(r,'reserve');
  r.quota=limits(true); await r.tick();
  pick(r,'cancel'); pending.length=0;
  r.quota=limits(false); await r.tick(61);pick(r,'reserve');
  r.quota=limits(true); await r.tick();
  r.latest.a=turn('done','completed',null,r.time);
  r.latest.a.items[0].clientId=r.added[0].clientUserMessageId;
  await r.tick();
  assert.equal(r.job.status,'completed');
});

test('account change while running carries acknowledgement tracking, not a second start', async () => {
  for(const queued of [false,true]) {
    const r=rig();
    if (queued) desktopWriter(r);
    await r.tick();pick(r,'followOn');await r.tick();
    r.account='B';r.onlyLocal=true;
    await r.tick();
    assert.equal(r.service.jobs.length,1);
    assert.equal(r.job.status,'queued');
    r.latest.a=turn('run1','failed','usageLimitExceeded',r.time);
    r.latest.a.items[0].clientId=r.job.clientId;
    await r.tick();
    assert.equal(r.job.status,'waiting');
    confirmSwitch(r);
    await r.tick(200);
    assert.equal((queued?r.added:r.sends).length,2);
  }
});

test('missing list and read during a running turn preserve observation until the account changes', async () => {
  const r=rig();
  r.latest.a=turn('active','inProgress',null,null);
  await r.tick();pick(r,'followOn');await r.tick();
  r.threads=[];await r.tick();
  r.account='B';r.onlyLocal=true;r.threads=[thread('a')];
  r.latest.a=turn('active','failed','usageLimitExceeded',r.time-1);
  await r.tick();confirmSwitch(r);await r.tick();
  assert.equal(r.sends.length,1);
});

test('automatic handoff does not replay unrelated failures from before arriving on B', async () => {
  const r=rig();r.latest.a=turn('done','completed',null);
  await r.tick();pick(r,'followOn');
  r.account='B';r.threads=[thread('b')];r.latest.b=turn('old');
  await r.tick();await r.tick();
  assert.equal(r.sends.length,0);
});

test('B being temporarily blocked does not bring an ordinary appointment forward',async()=>{
  const r=rig(false);r.latest.a=turn('done','completed',null);
  await r.tick();pick(r,'reserve');pick(r,'followOn');
  r.account='B';r.quota=limits(false);await r.tick();
  r.quota=limits(true);await r.tick(65);
  assert.equal(r.sends.length,0);
  await r.tick(120);
  assert.equal(r.sends.length,1);
});

test('a stale reset estimate cannot silently switch an appointment to the weekly window',async()=>{
  const r=rig(false);r.latest.a=turn('done','completed',null);
  await r.tick();r.time=1201;pick(r,'reserve');
  r.quota.rateLimits.primary.resetsAt=2000;
  await r.tick();
  assert.equal(r.job.resetAt,2000);
});

test('a quota error with no end timestamp uses a known post-enable start',async()=>{
  const r=rig();r.latest.a={...turn('work','failed','usageLimitExceeded',null),startedAt:1001};
  await r.tick();await r.tick();
  assert.equal(r.sends.length,1);
});

test('a broken thread read does not prevent a healthy thread from being discovered',async()=>{
  const r=rig(); r.threads.push(thread('b'));r.latest.b=turn('second');
  const request=r.request;
  r.request=async (m,p)=>{
    if(m==='thread/turns/list' && p.threadId==='a') throw Object.assign(new Error(),{code:'ETIMEDOUT'});
    return request(m,p);
  };
  await r.tick();await r.tick();
  assert.equal(r.sends[0].threadId,'b');
});

test('workspace routing separates accounts with the same display name and tolerates renaming',async()=>{
  const r=rig(false);let name='team',route='one';
  const request=r.request;
  r.request=async(m,p)=>m==='account/read'?{account:{type:'chatgpt',workspaceName:name},userId:'u',workspaceRouting:{chatgptAccountId:route}}:request(m,p);
  await r.tick();const a=r.service.owner;route='two';await r.tick();
  assert.notEqual(r.service.owner,a);
  route='one';name='renamed';await r.tick();
  assert.equal(r.service.owner,a);
});

test('cancel issued just after preflight is drained before the durable send record',async()=>{
  const r=rig();
  await r.tick();
  let cancel=false;
  r.beforeSend=()=>{cancel=true};
  r.service.controls=()=>{if(cancel) pick(r,'cancel')};
  await r.tick();
  assert.equal(r.sends.length,0);
  assert.equal(r.job.status,'cancelled');
});

test('switching off automatic after handoff leaves a normal manual booking alone',async()=>{
  const r=rig(false);
  r.latest.a=turn('work','completed',null,1000);
  await r.tick();pick(r,'reserve');pick(r,'followOn');pick(r,'autoOn');
  r.account='B';await r.tick(); pick(r,'autoOff');
  confirmSwitch(r);
  await r.tick(200);
  assert.equal(r.sends.length,1);
  assert.equal(r.sends[0].input[0].text,'继续');
});

test('a failed linked lookup does not prevent a different due task from running',async()=>{
  const r=rig();
  await r.tick();pick(r,'followOn');
  r.state.linked.bad='other';
  const request=r.request;
  r.request=async(m,p)=>{
    if(m==='thread/list'&&p.includedThreadIds?.includes('bad')) throw Object.assign(new Error(),{code:-32600});
    return request(m,p);
  };
  await r.tick();
  assert.equal(r.sends.length,1);
  assert.ok(r.service.notice);
});

test('a temporary empty page of turn history does not erase a watched thread',async()=>{
  const r=rig();
  r.latest.a=turn('work','inProgress',null,null);
  await r.tick();pick(r,'followOn');
  delete r.latest.a;
  await r.tick();
  assert.equal(r.state.watched.a?.turnId,'work');
});

test('a newly enabled automatic watch remembers existing activity on immediate switch',async()=>{
  const r=rig(false);
  r.latest.a=turn('work','inProgress',null,null);
  await r.tick();pick(r,'followOn');pick(r,'autoOn');
  r.account='B';r.onlyLocal=true;r.latest.a=turn('work','failed','usageLimitExceeded',r.time+1);
  await r.tick();confirmSwitch(r);await r.tick();
  assert.equal(r.sends.length,1);
});

test('expired cached quota 5 seconds after reset cannot pin an appointment to secondary',async()=>{
  const r=rig(false);r.time=1170;r.latest.a=turn('work','completed',null,1170);
  await r.tick();r.time=1205;pick(r,'reserve');
  r.quota.rateLimits.primary.resetsAt=2100;
  await r.tick();
  assert.equal(r.job.resetAt,2100);
});

test('ordinary account quota recheck cannot trigger an early appointment after an unrelated limit',async()=>{
  const r=rig(false);
  r.latest.a=turn('work','completed',null,1000);
  await r.tick();pick(r,'reserve');
  r.quota=limits(false);await r.tick();
  r.quota=limits(true);await r.tick(62);
  assert.equal(r.sends.length,0);
});

test('an activation command on cold start cannot race past a pending cancellation',async()=>{
  const r=rig();await r.tick();r.restart();
  r.service.controls=()=>pick(r,'cancel');
  await r.tick(90);
  assert.equal(r.job.status,'cancelled');
  assert.equal(r.sends.length,0);
});

test('legacy owner survives an upgrade but cannot be adopted by a second workspace',async()=>{
  const r=rig();await r.tick();const owner=r.service.owner;
  r.restart();let workspace='first';
  const request=r.request;
  r.request=async(m,p)=>m==='account/read'?{...await request(m,p),workspaceRouting:{chatgptAccountId:workspace}}:request(m,p);
  r.quota=limits(false);
  await r.tick();
  assert.equal(r.service.owner,owner);
  workspace='other';r.quota=limits(true);r.restart();await r.tick();
  assert.notEqual(r.service.owner,owner);
  assert.equal(r.sends.length,0);
  workspace='first';await r.tick();
  confirmSwitch(r);await r.tick();
  assert.equal(r.sends.length,1);
});

test('a native message queued during final preflight wins over the automatic request',async()=>{
  const r=rig();await r.tick();
  let reads = 0;
  r.beforeSend=()=> { if (++reads === 2) r.pending=[{clientUserMessageId:'user-continued'}]; };
  await r.tick();
  assert.equal(r.job.status,'review');
  assert.equal(r.sends.length,0);
});

test('switch to available quota pauses each job across refresh, restart and a second switch',async()=>{
  const r=rig();
  r.threads.push(thread('b')); r.latest.b=turn('other');
  r.quota=limits(false); await r.tick(); pick(r,'followOn');
  r.account='B';r.quota=limits(true);
  await r.tick(); const stale={owner:r.service.owner,id:r.job.id,token:r.job.switchToken};
  assert.ok(stale.token);assert.equal(r.sends.length,0);
  r.restart();await r.tick(3600);pick(r,'refresh');await r.tick();
  assert.equal(r.job.switchToken,stale.token);
  r.account='C';await r.tick();r.account='B';await r.tick();
  r.service.command('confirmSwitch',stale);await r.tick();
  assert.equal(r.sends.length,0);
  assert.ok(!r.calls.includes('thread/resume'));
  confirmSwitch(r);await r.tick();await r.tick();
  assert.equal(r.sends.length,1);
  assert.ok(r.state.jobs[1].switchToken);
});

test('switch with unknown quota holds through recovery and a new unfinished turn keeps the old job for review',async()=>{
  const r=rig();r.quota=limits(false);await r.tick();pick(r,'followOn');
  r.account='B';r.quota=limits(null);await r.tick();
  r.quota=limits(true);await r.tick(65);
  assert.ok(r.job.switchToken);assert.equal(r.sends.length,0);
  r.latest.a=turn('manual','inProgress',null,null);await r.tick();
  assert.equal(r.job.status,'review');assert.equal(r.sends.length,0);
  r.latest.a=turn('manual','completed',null,r.time);await r.tick();
  assert.equal(r.job.status,'superseded');assert.equal(r.sends.length,0);
});

test('isolated switch replay: a replacement turn that aborts retains the original job across restart', async () => {
  const r = rig();
  r.quota = limits(false);
  await r.tick();
  pick(r, 'followOn');
  const original = r.job.sourceId;
  r.account = 'B';
  r.onlyLocal = true;
  r.latest.a = turn('desktop-reopened', 'inProgress', null, null);
  await r.tick();
  assert.equal(r.job.status, 'review');
  assert.equal(r.job.sourceId, original);
  assert.equal(r.job.switchObservedTurn, 'desktop-reopened');
  r.restart();
  r.latest.a = turn('desktop-reopened', 'interrupted', null, r.time);
  r.quota = limits(true);
  await r.tick(90);
  assert.equal(r.job.status, 'review');
  assert.equal(r.job.sourceId, original);
  assert.equal(r.sends.length, 0);
  assert.ok(!r.calls.some(m => ['thread/resume', 'turn/start', 'turn/interrupt'].includes(m)));
});

test('an unresolved switch review does not hide later independent quota failures', async () => {
  const r = rig();
  r.quota = limits(false);
  await r.tick();
  pick(r, 'followOn');
  r.account = 'B';
  r.quota = limits(true);
  r.latest.a = turn('reopened', 'inProgress', null, null);
  await r.tick();
  assert.equal(r.job.status, 'review');
  r.restart();
  // The replacement completed between scans. Only the subsequent turn is visible.
  r.latest.a = turn('later', 'failed', 'usageLimitExceeded', r.time);
  await r.tick();
  assert.equal(r.state.jobs[1]?.sourceId, 'later');
  await r.tick();
  assert.deepEqual(r.sends.map(s => s.clientUserMessageId), ['resumer-v2-later']);
  r.latest.a = turn('run1', 'completed', null, r.time);
  await r.tick();
  assert.equal(r.job.status, 'review');
  assert.equal(r.job.switchObservedTurn, 'reopened');
  assert.equal(r.state.jobs[1].status, 'completed');
});

test('a switch during the final history read invalidates the dispatch and requires confirmation', async () => {
  const r = rig();
  await r.tick();
  pick(r, 'followOn');
  const request = r.request;
  let reads = 0;
  r.request = async (method, params) => {
    const result = await request(method, params);
    if (method === 'thread/turns/list' && ++reads === 2) r.account = 'B';
    return result;
  };
  await r.tick();
  assert.equal(r.sends.length, 0);
  assert.equal(r.job.status, 'waiting');
  await r.tick();
  assert.ok(r.job.switchToken);
  assert.equal(r.sends.length, 0);
});

test('a cached CLI login cannot authorize a dispatch after a desktop account change', async () => {
  const r = rig();
  let desktop = r.account;
  r.reconnect = () => { r.account = desktop; };
  await r.tick();
  pick(r, 'followOn');
  desktop = 'B';
  await r.tick();
  assert.equal(r.sends.length, 0);
  await r.tick();
  assert.ok(r.job.switchToken);
});

test('a genuinely exhausted destination still resumes on its natural recovery',async()=>{
  const r=rig();r.quota=limits(false,100);await r.tick();pick(r,'followOn');
  r.account='B';await r.tick();assert.equal(r.sends.length,0);
  r.quota=limits(true);await r.tick(65);
  assert.equal(r.sends.length,1);
});

test('an upgrade does not grant consent for an inherited waiting job',async()=>{
  const r=rig();r.quota=limits(false);await r.tick();pick(r,'followOn');
  r.account='B';await r.tick();delete r.saved.lastOwner;
  r.restart();r.quota=limits(true);await r.tick();
  assert.ok(r.job.switchToken);assert.equal(r.sends.length,0);
});
test('an unloaded session queues once without loading, starting, or interrupting a turn', async () => {
  const r = rig();
  await r.tick(); await r.tick();
  r.pending = [{ clientUserMessageId: r.sends[0].clientUserMessageId }];
  await r.tick(600);
  assert.equal(r.job.status, 'queued');
  assert.match(r.job.detail, /仍在 Codex 队列/);
  assert.equal(r.sends.length, 1);
  assert.ok(!r.calls.some(method => ['thread/resume', 'turn/start', 'thread/queue/start', 'turn/interrupt'].includes(method)));
});

test('unsupported native queue keeps the task for retry and never runs it locally', async () => {
  const r = rig();
  const request = r.request;
  r.request = (method, params) => {
    if (method === 'thread/queue/add') throw Object.assign(new Error(), { stage: method, code: -32601 });
    return request(method, params);
  };
  await r.tick(); await r.tick();
  assert.equal(r.job.status, 'waiting');
  assert.match(r.job.failure, /请更新 Codex/);
  assert.equal(r.sends.length, 0);
  assert.ok(!r.calls.includes('thread/resume'));
});

function reserveMessages(r, messages, threadId = 'a') {
  const row = r.service.threadRows().find(t => t.threadId === threadId);
  r.service.command('reserve', { owner: r.service.owner, threadId, turnId: row.turnId, messages });
}

test('manual messages are submitted one at a time, in order, across restart and append', async () => {
  const r = rig(false);
  const events = [];
  r.service.record = event => events.push(event);
  await r.tick();
  reserveMessages(r, ['第一项\n保留换行', '第二项']);
  await r.tick();
  assert.equal(r.sends.length, 0, 'the first booking keeps its existing quota window');
  r.quota.rateLimits.primary.resetsAt = 2400;
  await r.tick(180);
  assert.deepEqual(r.sends.map(p => p.input[0].text), ['第一项\n保留换行']);
  reserveMessages(r, ['第三项']);
  r.restart();
  r.latest.a = turn('run1', 'inProgress', null, null);
  await r.tick();
  assert.equal(r.sends.length, 1);
  r.latest.a = turn('run1', 'completed', null, r.time);
  await r.tick();
  assert.equal(r.sends.length, 2);
  r.latest.a = turn('run2', 'completed', null, r.time);
  await r.tick();
  assert.deepEqual(r.sends.map(p => p.input[0].text), ['第一项\n保留换行', '第二项', '第三项']);
  assert.equal(new Set(r.sends.map(p => p.clientUserMessageId)).size, 3);
  assert.ok(!events.some(event => 'message' in event));
  assert.ok(!r.calls.some(m => ['thread/resume','thread/queue/start','turn/start'].includes(m)));
});

test('manual queue tail stays unsent when the head fails, acknowledgement is lost, or the original turn changes', async () => {
  for (const mode of ['failed', 'lost', 'other']) {
    const r = rig(false);
    r.quota = limits(false);
    await r.tick();
    reserveMessages(r, ['第一项', '第二项', '第三项']);
    r.timeout = mode === 'lost';
    r.quota = limits(true);
    await r.tick();
    assert.equal(r.sends.length, 1);
    if (mode === 'failed') r.latest.a = turn('run1', 'failed', 'internalServerError', r.time);
    if (mode === 'other') r.latest.a = turn('manually-sent', 'completed', null, r.time);
    r.restart();
    await r.tick(1000);
    assert.equal(r.sends.length, 1, mode);
    assert.equal(r.state.jobs[1].sequenceBlocked, true, mode);
    assert.equal(r.state.jobs[2].sequenceBlocked, true, mode);
  }
});

test('cancelling an unsent middle task keeps its successor behind the same successful head', async () => {
  const r = rig(false);
  r.quota = limits(false);
  await r.tick();
  reserveMessages(r, ['头', '移除', '尾']);
  const middle = r.state.jobs[1];
  r.service.command('cancel', { owner: r.service.owner, id: middle.id });
  r.quota = limits(true);
  await r.tick();
  assert.equal(r.sends.length, 1);
  r.latest.a = turn('run1', 'completed', null, r.time);
  await r.tick();
  assert.deepEqual(r.sends.map(p => p.input[0].text), ['头', '尾']);
});

test('a completed first task cannot bypass account-switch confirmation on the next task', async () => {
  const r = rig(false);
  r.quota = limits(false);
  await r.tick();
  reserveMessages(r, ['A 上第一项', 'B 上第二项']);
  pick(r, 'followOn');
  r.quota = limits(true);
  await r.tick();
  r.latest.a = turn('run1', 'completed', null, r.time);
  r.account = 'B';
  await r.tick();
  const next = r.state.jobs[1];
  assert.equal(r.sends.length, 1);
  assert.ok(next.switchToken);
  confirmSwitch(r, next);
  await r.tick();
  assert.equal(r.sends[1]?.input[0].text, 'B 上第二项');
});

test('malformed or oversized manual batches do not create partial reservations', async () => {
  const r = rig(false);
  await r.tick();
  for (const messages of [[], ['valid', '  '], ['x'.repeat(16001)], Array(21).fill('x'), 'bad']) {
    reserveMessages(r, messages);
    assert.deepEqual(r.state.jobs, []);
  }
});

test('a recent quota failure outside the account list becomes visible and requires confirmation', async () => {
  const r = rig();
  await r.tick();
  pick(r, 'followOn');
  r.foreign = new Set(['foreign', 'old', 'normal']);
  for (const id of r.foreign) r.threads.push({ ...thread(id), updatedAt: r.time + 30 });
  r.latest.foreign = turn('foreign-quota', 'failed', 'usageLimitExceeded', r.time + 20);
  r.latest.old = turn('old-quota', 'failed', 'usageLimitExceeded', r.time - 1);
  r.latest.normal = turn('manual-stop', 'interrupted', null, r.time + 20);
  await r.tick(30);
  const job = r.state.jobs.find(j => j.threadId === 'foreign');
  assert.ok(job?.switchToken);
  assert.ok(r.service.threadRows().some(row => row.threadId === 'foreign'));
  assert.ok(!r.service.threadRows().some(row => ['old','normal'].includes(row.threadId)));
  assert.ok(!r.state.jobs.some(j => ['old','normal'].includes(j.threadId)));
  assert.ok(!r.sends.some(call => call.threadId === 'foreign'));
  r.restart();
  await r.tick(60);
  assert.ok(r.state.jobs.find(j => j.id === job.id)?.switchToken);
  assert.ok(!r.sends.some(call => call.threadId === 'foreign'));
  confirmSwitch(r, r.state.jobs.find(j => j.id === job.id));
  await r.tick();
  assert.equal(r.sends.filter(call => call.threadId === 'foreign').length, 1);
  assert.ok(!r.calls.some(m => ['thread/resume','turn/start','thread/queue/start'].includes(m)));
});

test('discovery respects opt-in and does not clear confirmation after a zero-quota account switch', async () => {
  const r = rig();
  await r.tick();
  r.foreign = new Set(['foreign']);
  const foreign = { ...thread('foreign'), updatedAt: r.time + 180 };
  r.threads.push(foreign);
  r.latest.foreign = turn('quota-unlinked', 'failed', 'usageLimitExceeded', r.time + 60);
  await r.tick();
  assert.ok(!r.state.jobs.some(j => j.threadId === foreign.id));
  pick(r, 'followOn');
  await r.tick(60);
  const job = r.state.jobs.find(j => j.threadId === foreign.id);
  assert.ok(job?.switchToken);
  r.account = 'B';
  r.quota = limits(false, 100);
  await r.tick();
  const switched = job.switchToken;
  assert.ok(switched);
  r.quota = limits(true);
  await r.tick(65);
  assert.equal(job.switchToken, switched);
  assert.ok(!r.sends.some(call => call.threadId === foreign.id));
  pick(r, 'followOff');
  assert.equal(job.status, 'cancelled');
});

test('an unverified cross-account scan candidate never appears in the command view', async () => {
  const r = rig();
  await r.tick();
  pick(r, 'followOn');
  r.foreign = new Set(['foreign']);
  r.threads.push({ ...thread('foreign'), updatedAt: r.time + 1 });
  r.latest.foreign = turn('ordinary', 'completed', null, r.time);
  r.service.cache.set('foreign', { user: true, id: 'ordinary', activity: r.time, status: 'completed' });
  const request = r.request;
  let queried = false;
  let failRead = false;
  r.request = async (method, params) => {
    if (method === 'thread/turns/list' && params.threadId === 'foreign') {
      queried = true;
      assert.ok(!r.service.threadRows().some(row => row.threadId === 'foreign'));
      if (failRead) throw Object.assign(new Error('fixture invalid thread'), { code: -32602 });
    }
    return request(method, params);
  };
  await r.tick();
  assert.ok(queried);
  assert.ok(!r.service.threadRows().some(row => row.threadId === 'foreign'));
  r.threads[1].updatedAt = r.time + 1;
  failRead = true;
  await r.tick();
  assert.ok(!r.service.threadRows().some(row => row.threadId === 'foreign'));
  assert.equal(r.sends.length, 1, 'one invalid thread must not block the healthy due job');
});
