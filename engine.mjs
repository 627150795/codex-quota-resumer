import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';

export const now = () => Math.floor(Date.now() / 1000);
export const continuation = '请继续完成上次因额度限制而中断的任务。先核对已有修改和执行结果，从未完成处继续，避免重复操作。遵守原任务范围和审批要求，完成后验证结果。';

const waiting = job => job.status === 'waiting';
const tracking = job => ['running', 'submitting'].includes(job.status) || (job.status === 'review' && job.sentAt && !job.final);
const isQuota = turn => ['failed', 'interrupted'].includes(turn?.status)
  && ['usageLimitExceeded', 'rateLimitExceeded'].includes(turn.error?.codexErrorInfo);
const busy = thread => thread.status?.type === 'active' || thread.canAcceptDirectInput === false;
const interactive = t => !t.parentThreadId && !t.attachedToThreadId && !t.ephemeral
  && !t.source?.subAgent && t.source !== 'exec';
const hasUser = turn => turn.items?.some(i => i.type === 'userMessage');
const titleOf = t => (t.name?.trim() || '会话 ' + t.id.slice(-8)).slice(0, 90);
const matchesSource = (job, turn) => turn?.id === job.sourceId
  && (job.manual ? turn.status === 'completed' : isQuota(turn));
const signature = t => {
  // Desktop's updatedAt may refer to the start of a long turn.
  let mtime = 0;
  if (t.path && !t.path.startsWith('\\\\')) {
    try { mtime = statSync(t.path).mtimeMs; } catch { /* Metadata-only history. */ }
  }
  return { key: [t.updatedAt, mtime, t.status?.type].join('/'), mtime: mtime / 1000 };
};

export function quotaSnapshot(data, checkedAt) {
  const bucket = data?.rateLimitsByLimitId?.codex ?? data?.rateLimits;
  const primary = bucket?.primary ?? null;
  const secondary = bucket?.secondary ?? null;
  const full = [primary, secondary].filter(w => w?.usedPercent >= 100);
  const blocked = full.length || bucket?.rateLimitReachedType || bucket?.spendControlReached;
  const allowed = blocked || data?.ordinaryUsageAllowed === false ? false
    : data?.ordinaryUsageAllowed === true && bucket ? true : null;
  const resets = full.map(w => w.resetsAt).filter(t => t > checkedAt);
  return { primary, secondary, checkedAt, allowed, reset: resets.length ? Math.max(...resets) : null };
}

const listParams = {
  limit: 100, archived: false, currentAccountOnly: true, modelProviders: [],
  sortKey: 'updated_at', sortDirection: 'desc',
};

export class Resumer {
  constructor({ state, save, reader, worker, clock = now }) {
    Object.assign(this, { state, save, reader, worker, clock });
    this.cache = new Map();
    this.threads = new Map();
    state.scopes ??= {};
    this.workers = new Map();
    this.threadCount = 0;
    this.nextQuota = 0;
    this.quitting = false;
    for (const job of state.jobs) {
      if (job.status === 'submitting') this.change(job, 'review', '发送时服务退出，核对原会话前不会重发');
    }
  }

  change(job, status, detail, extra = {}) {
    Object.assign(job, { status, detail, updatedAt: this.clock(), dueAt: null }, extra);
    this.save();
  }

  get jobs() { return this.state.jobs.filter(j => j.owner === this.owner); }
  get scope() { return this.state.scopes[this.owner]; }
  enabled(id) { return this.scope?.all || !!this.scope?.ids.includes(id); }

  threadRows() {
    const jobs = this.jobs;
    return Array.from(this.threads.values(), t => {
      const last = this.cache.get(t.id);
      const selected = this.enabled(t.id);
      const job = jobs.find(j => j.threadId === t.id && (waiting(j) || tracking(j) || j.canQueue));
      return {
        threadId: t.id, title: titleOf(t), project: t.cwd ? basename(t.cwd) : '',
        updatedAt: t.updatedAt, selected, turnId: last?.id,
        canReserve: selected && !job && !busy(t) && last?.completed === true,
        status: job?.status || (busy(t) ? 'running' : last?.status),
        reserved: !!job?.manual && waiting(job),
      };
    });
  }

  configure(action, target) {
    if (!this.scope || target?.owner !== this.owner) return;
    const { threadId, turnId } = target;
    const t = this.threads.get(threadId);
    if (action === 'all' || action === 'only') {
      this.scope.all = action === 'all';
      for (const entry of this.cache.values()) entry.until = 0;
    } else if (t && (action === 'select' || action === 'deselect')) {
      this.scope.all = false;
      this.scope.ids = this.scope.ids.filter(id => id !== threadId);
      if (action === 'select') {
        this.scope.ids.push(threadId);
        const cached = this.cache.get(threadId);
        if (cached) cached.until = 0;
        const old = this.jobs.find(j => j.threadId === threadId && j.canQueue && !j.misses && j.sourceId === turnId);
        if (old) this.change(old, 'waiting', '已选中，等待核对额度', { canQueue: false });
      }
    } else if (action === 'reserve' && t && turnId) {
      const row = this.threadRows().find(r => r.threadId === threadId);
      if (!row.canReserve || row.turnId !== turnId) return;
      const id = threadId + '/once/' + turnId;
      let job = this.jobs.find(j => j.id === id);
      if (job && (job.status !== 'cancelled' || job.sentAt)) return;
      if (!job) {
        job = { id, threadId, owner: this.owner, title: titleOf(t), sourceId: turnId, manual: true };
        this.state.jobs.push(job);
      }
      const blocked = this.quota?.allowed === false && this.clock() - this.quota.checkedAt < 65;
      this.change(job, 'waiting', blocked ? '已预约，额度恢复后发送「继续」' : '已预约，等待下次额度耗尽并恢复',
        { sawLimit: blocked, notBefore: this.clock() });
    }
    for (const job of this.jobs) {
      if (job.manual && waiting(job) && !this.enabled(job.threadId)) {
        this.change(job, 'cancelled', '已移出所选范围，取消本次预约');
      }
    }
    this.nextQuota = 0;
    this.save();
  }

  command(action, id) {
    if (['select', 'deselect', 'only', 'all', 'reserve'].includes(action)) return this.configure(action, id);
    const job = this.jobs.find(j => j.id === id);
    if (action === 'pause' || action === 'resume') this.state.paused = action === 'pause';
    if (action === 'quit') this.quitting = true;
    if (action === 'cancel' && job && ['waiting', 'review'].includes(job.status)) {
      this.change(job, 'cancelled', '已取消自动续跑', { canQueue: false });
    }
    if (action === 'queue' && job?.status === 'review' && job.canQueue && this.enabled(job.threadId)) {
      this.change(job, 'waiting', '已加入队列，等待核对', { canQueue: false });
    }
    if (['queue', 'refresh', 'resume'].includes(action)) this.nextQuota = 0;
    this.save();
  }

  async account(client = this.reader) {
    const { userId, account } = await client.request('account/read', { refreshToken: false });
    if (account?.type !== 'chatgpt' || !(userId || account.email)) throw new Error('请先使用 ChatGPT 账号登录 Codex 桌面版');
    return createHash('sha256').update(JSON.stringify([userId || account.email, account.workspaceName])).digest('hex');
  }

  async latest(threadId) {
    const result = await this.reader.request('thread/turns/list', {
      threadId, limit: 1, sortDirection: 'desc', itemsView: 'summary',
    });
    return result.data[0];
  }

  async readQuota() {
    this.quota = null;
    const data = await this.reader.request('account/rateLimits/read', { excludeResetCreditDetails: true }, 20000);
    this.quota = quotaSnapshot(data, this.clock());
    const delay = this.jobs.some(waiting) ? 60 : 300;
    this.nextQuota = Math.min(this.clock() + delay, (this.quota.reset || Infinity) + 3);
    for (const job of this.jobs.filter(waiting)) {
      if (this.quota.allowed !== true) {
        this.change(job, 'waiting', this.quota.allowed === false ? '额度未恢复，将定期复查' : '额度状态未知，暂不发送', {
          dueAt: this.quota.reset, sawLimit: job.sawLimit || this.quota.allowed === false,
        });
      }
    }
    return this.quota.allowed === true;
  }

  // Each failed source turn owns exactly one entry, including after cancellation.
  observe(thread, turn, stamp) {
    if (!turn?.id) return;
    const active = this.jobs.filter(j => j.threadId === thread.id);
    for (const job of active) {
      if (tracking(job)) {
        const mine = turn.id === job.resultId || turn.items?.some(i => i.clientId === job.clientId);
        if (mine) {
          this.result(job, turn);
          return;
        }
        if (turn.id === job.sourceId) {
          if (this.clock() - job.sentAt > 120 && job.status === 'running') {
            this.change(job, 'review', '尚未读到已提交的轮次，将继续核对，不重复发送');
          }
          return;
        }
        this.change(job, 'superseded', '会话已有后续操作，停止接管');
      }
      if (waiting(job) || job.canQueue) {
        if (job.previousId === turn.id) return; // Worker event arrived before the history write.
        if (!matchesSource(job, turn)) {
          this.change(job, 'superseded', '原会话已更新，无需续跑', { canQueue: false });
        }
      }
    }
    if (!isQuota(turn) || !hasUser(turn)) return;
    if (active.some(j => j.sourceId === turn.id || j.previousId === turn.id || j.resultId === turn.id
        || turn.items.some(i => j.clientId && i.clientId === j.clientId))) return;

    const detectedAt = turn.completedAt || stamp.mtime || turn.startedAt || thread.updatedAt;
    const historical = !turn.completedAt || turn.completedAt < this.state.since;
    if (!historical && !this.enabled(thread.id)) return;
    if (historical && detectedAt < this.state.since - 7 * 86400 && !this.scope.ids.includes(thread.id)) return;
    const job = {
      id: thread.id + '/' + turn.id, threadId: thread.id, sourceId: turn.id,
      owner: this.owner, title: titleOf(thread),
      notBefore: this.clock() + 15, canQueue: historical,
    };
    this.state.jobs.push(job);
    this.change(job, historical ? 'review' : 'waiting',
      historical ? '启用前或时间不明的额度中断，可手动加入队列' : '已识别额度中断，等待复查');
    this.nextQuota = 0;
  }

  result(job, turn) {
    if (job.final || !tracking(job)) return;
    job.resultId = turn.id;
    if (turn.status === 'inProgress') {
      if (job.status !== 'running') this.change(job, 'running', '正在原会话中继续');
      return;
    }
    if (isQuota(turn)) {
      // Only a confirmed new quota failure may create another automatic attempt.
      const misses = job.sawLimit ? 0 : (job.misses || 0) + 1;
      const hold = misses >= 3;
      const wait = this.clock() + 60 * 2 ** Math.min(misses, 3);
      this.change(job, hold ? 'review' : 'waiting',
        hold ? '额度读数与执行结果持续冲突，请人工确认' : '续跑再次遇到额度限制，将稍后复查',
        { previousId: job.sourceId, sourceId: turn.id, resultId: null, sentAt: null, clientId: null, sawLimit: false, manual: false,
          misses, notBefore: wait, dueAt: wait, canQueue: hold });
      this.nextQuota = 0;
    } else if (turn.status === 'completed') {
      this.change(job, 'completed', '续跑轮次已完成', { final: true });
    } else if (turn.status === 'interrupted') {
      this.change(job, 'cancelled', '续跑已中断，不再自动发送', { final: true });
    } else {
      this.change(job, 'review', '执行失败，请打开原会话检查', { final: true });
    }
  }

  event(method, params) {
    const job = this.jobs.find(j => j.threadId === params?.threadId && tracking(j));
    if (!job) return;
    if (method === 'turn/completed' && params.turn?.id && params.turn.id === job.resultId) this.result(job, params.turn);
    if (method === 'approval') this.change(job, 'review', '需要你在原会话中处理审批或补充信息', { final: true });
  }

  async scan() {
    const owner = await this.account();
    if (owner !== this.owner) {
      this.owner = owner;
      this.state.scopes[owner] ??= { all: false, ids: [] };
      this.threads.clear();
      this.cache.clear();
      this.quota = null;
      this.nextQuota = 0;
    }
    const listed = new Map();
    let cursor;
    const seen = new Set();
    do {
      const page = await this.reader.request('thread/list', { ...listParams, cursor });
      for (const t of page.data) if (interactive(t)) listed.set(t.id, t);
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('会话列表分页异常，下次重试');
      seen.add(cursor);
    } while (cursor);
    this.threadCount = listed.size;
    this.threads = listed;
    const pending = new Set(this.jobs.filter(j => waiting(j) || tracking(j) || j.canQueue).map(j => j.threadId));
    let skipped = 0;
    for (const thread of listed.values()) {
      const stamp = signature(thread);
      const cached = this.cache.get(thread.id);
      if (!pending.has(thread.id) && cached?.key === stamp.key && cached.until > this.clock()) continue;
      try {
        const live = this.workers.get(thread.id);
        if (live) {
          const { thread: current } = await live.request('thread/read', { threadId: thread.id });
          if (current.status?.type === 'active') continue;
          // The worker is idle. A missing ack still needs reconciliation,
          // but keeping the worker alive would retain the entire session.
          live.close();
          this.workers.delete(thread.id);
        }
        const turn = await this.latest(thread.id);
        this.observe(thread, turn, stamp);
        const recent = Math.max(thread.updatedAt, stamp.mtime) > this.clock() - 3600;
        this.cache.set(thread.id, {
          key: stamp.key, until: this.clock() + (recent ? 90 : 3600),
          id: turn?.id, completed: turn?.status === 'completed' && hasUser(turn),
          status: isQuota(turn) ? 'quota' : turn?.status,
        });
      } catch (error) {
        if (error.code !== -32603 && error.code !== -32600) throw error;
        skipped++;
      }
    }
    for (const id of pending) {
      if (listed.has(id)) continue;
      const { data } = await this.reader.request('thread/list', { ...listParams, archived: true, includedThreadIds: [id] });
      if (data.some(t => t.id === id)) {
        for (const j of this.jobs.filter(j => j.threadId === id && (waiting(j) || j.canQueue || tracking(j)))) {
          this.change(j, 'superseded', '会话已归档', { canQueue: false });
        }
      }
    }
    this.lastScanAt = this.clock();
    this.notice = skipped ? skipped + ' 个会话暂时无法读取，将重试' : '';
    return listed;
  }

  async submit(job) {
    const threadId = job.threadId;
    const ready = () => waiting(job) && !this.state.paused && !this.quitting
      && this.enabled(threadId) && (!job.manual || job.sawLimit);
    if (!ready() || this.clock() < job.notBefore) return;
    const worker = this.worker();
    try {
      if (await this.account(worker) !== job.owner) throw new Error('执行账号已切换，暂缓续跑');
      const { thread } = await worker.request('thread/resume', { threadId, excludeTurns: true });
      if (thread?.id !== threadId || busy(thread) || !ready()) return;
      // Re-check independently of the worker's in-memory copy, as Desktop may
      // have started another turn while we were waiting or resuming.
      if (!await this.readQuota() || await this.account() !== job.owner) return;
      const { data } = await this.reader.request('thread/list', { ...listParams, includedThreadIds: [threadId] });
      const current = data.find(t => t.id === threadId);
      if (!current || !interactive(current) || busy(current)) return;
      const last = await this.latest(threadId);
      if (!ready() || !matchesSource(job, last) || !hasUser(last)) return;
      const clientId = 'resumer-v2-' + job.sourceId;
      // Persist intent BEFORE writing to the pipe. A missing ack is ambiguous.
      this.change(job, 'submitting', '正在发送续跑指令', { sentAt: this.clock(), clientId });
      let response;
      try {
        response = await worker.request('turn/start', {
          threadId, clientUserMessageId: clientId, input: [{ type: 'text', text: job.manual ? '继续' : continuation }],
        });
      } catch {
        if (job.status === 'submitting') this.change(job, 'review', '未确认是否送达，将核对原会话，不重复发送');
        return;
      }
      if (job.status !== 'submitting') return;
      if (!response?.turn?.id) {
        this.change(job, 'review', '未返回轮次编号，等待核对');
        return;
      }
      this.result(job, response.turn);
    } finally {
      if (!tracking(job)) worker.close();
      else this.workers.set(job.threadId, worker);
    }
  }

  async tick() {
    const listed = await this.scan();
    for (const [threadId, worker] of this.workers) {
      if (!this.state.jobs.some(j => j.threadId === threadId && tracking(j))) {
        worker.close();
        this.workers.delete(threadId);
      }
    }
    if (this.clock() >= this.nextQuota) await this.readQuota();
    if (this.state.paused || this.quitting || !this.quota?.allowed) return;
    if (this.jobs.some(j => j.status === 'running')) return;
    const due = this.jobs.filter(j => waiting(j) && this.enabled(j.threadId) && j.notBefore <= this.clock() && listed.has(j.threadId)
      && !busy(listed.get(j.threadId))).sort((a, b) => a.notBefore - b.notBefore);
    for (const job of due) {
      try {
        await this.submit(job);
      } catch (error) {
        if (!waiting(job) || !this.quota) throw error;
        this.change(job, 'waiting', '暂时无法恢复会话，稍后重试', { notBefore: this.clock() + 120 });
      }
      if (!waiting(job) || !this.quota?.allowed) break;
    }
  }
}
