import { statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';

export const now = () => Math.floor(Date.now() / 1000);
export const continuation = '请继续完成上次因额度限制而中断的任务。先核对已有修改和执行结果，从未完成处继续，避免重复操作。遵守原任务范围和审批要求，完成后验证结果。';

const waiting = job => job.status === 'waiting';
const tracking = job => ['running', 'submitting', 'queued'].includes(job.status) || (job.status === 'review' && job.sentAt && !job.final);
const isQuota = turn => ['failed', 'interrupted'].includes(turn?.status)
  && ['usageLimitExceeded', 'rateLimitExceeded'].includes(turn.error?.codexErrorInfo);
const busy = thread => thread.status?.type === 'active' || thread.canAcceptDirectInput === false;
const interactive = t => !t.parentThreadId && !t.attachedToThreadId && !t.ephemeral
  && !t.source?.subAgent && t.source !== 'exec';
const hasUser = turn => turn.items?.some(i => i.type === 'userMessage');
const titleOf = t => (t.name?.trim() || '会话 ' + t.id.slice(-8)).slice(0, 90);
// An unloaded Desktop turn can appear interrupted until it writes its final event.
const unresolved = turn => turn.status === 'inProgress'
  || (turn.status === 'interrupted' && !turn.completedAt && !isQuota(turn));
const matchesSource = (job, turn) => turn?.id === job.sourceId
  && (job.predecessorId ? turn.status === 'completed'
    : job.manual ? turn.status === 'completed' || unresolved(turn) || isQuota(turn) : isQuota(turn));
const activeJob = j => waiting(j) || tracking(j) || j.status === 'review';
const outstanding = j => waiting(j) || tracking(j);
const checkingSwitchTurn = j => j.status === 'review' && !!j.switchObservedTurn;
const crossAccount = j => j.origin || j.localOnly;
const threadFailure = error => [-32603, -32602, -32600, 'EPIPE', 'ETIMEDOUT', 'EPROTO'].includes(error.code);
const DAY = 86400;
const MAX_MANUAL_TASKS = 20;
const MAX_MESSAGE_LENGTH = 16000;
const accept = message => ({ ok: true, message });
const reject = message => ({ ok: false, message });

export function describeFailure(error) {
  const code = Number.isInteger(error.code) || /^E[A-Z_]{2,24}$/.test(error.code) ? error.code : 'UNKNOWN';
  const reason = error.reason || ({ ETIMEDOUT: '超时', EPIPE: '连接断开', ENOENT: '找不到 Codex CLI',
    EPROTO: '响应异常', EACCES: '访问被拒绝' })[code] || '请求失败';
  return `${error.stage || '服务检查'} ${reason} (${code})`;
}

function nextReset(quota, time) {
  if (quota?.reset > time) return quota.reset;
  return [quota?.primary, quota?.secondary].find(w => w?.resetsAt > time)?.resetsAt ?? null;
}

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
  constructor({ state, save, reader, clock = now, record = () => {}, controls = () => {} }) {
    Object.assign(this, { state, save, reader, clock, record, controls });
    this.cache = new Map();
    this.threads = new Map();
    state.autoSince ??= {};
    // Recover the threads lost after a 2.0.1 handoff, including a manual takeover.
    if (state.follow && !state.linked) {
      state.linked = Object.fromEntries(state.jobs
        .filter(j => j.origin && !j.manual && j.status !== 'cancelled' && j.owner === state.follow)
        .map(j => [j.threadId, j.origin]));
      this.save();
    }
    // V2 listed unsent historical suggestions as queue items. They carry no consent.
    if (state.scopes || state.since) {
      state.jobs = state.jobs.filter(j => !(j.canQueue && !j.sentAt && !j.misses && !j.manual));
      for (const job of state.jobs.filter(waiting)) {
        if (!job.manual || state.paused) this.change(job, 'cancelled', '旧版待办未启用，请按需重新预约');
      }
      delete state.scopes;
      delete state.since;
      delete state.paused;
      this.save();
    }
    this.nextQuota = 0;
    this.quitting = false;
    for (const job of state.jobs) {
      if (job.status === 'submitting') this.change(job, 'review', '发送时服务退出，核对原会话前不会重发');
    }
  }

  change(job, status, detail, extra = {}) {
    if (!['waiting','running','submitting','queued','review'].includes(status)) delete job.switchToken;
    const changed = status !== job.status || detail !== job.detail || (extra.dueAt ?? null) !== job.dueAt;
    if (status !== 'waiting') delete job.failure;
    Object.assign(job, { status, detail, updatedAt: this.clock(), dueAt: null }, extra);
    this.save();
    if (changed) {
      const { message, ...event } = job;
      this.record({ ...event, at: job.updatedAt });
    }
  }

  retry(job, error) {
    const attempt = (job.attempt || 0) + 1;
    const dueAt = this.clock() + Math.min(300, 10 * 2 ** Math.min(5, attempt - 1));
    const failure = describeFailure(error);
    this.change(job, 'waiting', '续跑失败 · ' + failure, { failure, attempt, notBefore: dueAt, dueAt });
    this.nextQuota = Math.min(this.nextQuota, dueAt);
  }

  get nextRetry() {
    return Math.min(...this.jobs.filter(j => waiting(j) && j.failure && j.notBefore > this.clock()).map(j => j.notBefore));
  }

  get jobs() { return this.state.jobs.filter(j => j.owner === this.owner); }
  get automatic() { return !!this.state.autoSince[this.owner]; }

  manualQueue(threadId) {
    return this.jobs.filter(j => j.threadId === threadId && j.manual && activeJob(j));
  }

  threadRows() {
    const rows = [];
    for (const t of this.threads.values()) {
      const last = this.cache.get(t.id);
      if (!last?.id || !last.user || !last.activity || last.activity < this.clock() - DAY) continue;
      const job = this.state.jobs.find(j => j.threadId === t.id && activeJob(j));
      const queue = this.manualQueue(t.id);
      const canAppend = queue.length > 0 && queue.length < MAX_MANUAL_TASKS
        && !this.state.jobs.some(j => j.threadId === t.id && j.owner !== this.owner && activeJob(j))
        && !queue.some(j => j.status === 'review' || j.sequenceBlocked);
      rows.push({
        threadId: t.id, title: titleOf(t), project: t.cwd ? basename(t.cwd) : '',
        updatedAt: last.activity, turnId: last.id, status: last.status,
        canReserve: !this.skipped?.has(t.id) && (canAppend || (!job && ['completed', 'quota', 'inProgress'].includes(last.status)
          && !this.state.jobs.some(j => j.threadId === t.id && j.sourceId === last.id && j.sentAt))),
        pendingCount: queue.length,
        pending: job ? (job.manual ? '已预约' : '全自动处理中') : null,
      });
    }
    return rows.sort((a,b) => b.updatedAt - a.updatedAt);
  }

  reserve({threadId, turnId, messages}) {
    if (messages !== undefined && (!Array.isArray(messages) || !messages.length || messages.length > MAX_MANUAL_TASKS
        || messages.some(text => typeof text !== 'string' || !text.trim() || text.length > MAX_MESSAGE_LENGTH))) {
      return reject('任务内容为空或超出长度限制，请检查后重试');
    }
    const row = this.threadRows().find(t => t.threadId === threadId);
    if (!row || row.turnId !== turnId) return reject('这条会话已有新进展或暂不可见，请重新选择会话');
    const queue = this.manualQueue(threadId);
    if (queue.length + (messages?.length ?? 1) > MAX_MANUAL_TASKS) return reject('该会话最多可同时预约 20 项，请减少本次任务数');
    if (!row.canReserve || (queue.length && !messages)) return reject('该会话目前无法预约，请先处理已有任务');
    const id = threadId + '/once/' + turnId;
    const old = this.jobs.find(j => j.id === id);
    const time = this.clock();
    if (!queue.length && old && (old.status !== 'cancelled' || old.sentAt)) return reject('这一轮已有预约或发送记录');
    const origin = queue.at(-1)?.origin || (this.state.follow ? this.state.linked?.[threadId] : undefined);
    let predecessor = queue.at(-1);
    if (predecessor) predecessor.sequence ??= 1;
    const tasks = (messages ?? ['继续']).map(message => {
      const task = {
        id: predecessor ? randomUUID() : id, threadId, owner: this.owner, title: row.title,
        manual: true, message: messages ? message.trim() : undefined, origin,
        status: 'waiting', updatedAt: time, notBefore: time, sequence: (predecessor?.sequence ?? 0) + 1,
      };
      if (predecessor) Object.assign(task, { predecessorId: predecessor.id, detail: '等待上一项完成' });
      else task.sourceId = turnId;
      predecessor = task;
      return task;
    });
    if (queue.length) {
      this.state.jobs.push(...tasks);
      this.save();
      return accept(`已追加 ${tasks.length} 项任务`);
    }
    const [job, ...following] = tasks;
    if (old) this.state.jobs.splice(this.state.jobs.indexOf(old), 1, job);
    else this.state.jobs.push(job);
    this.state.jobs.push(...following);
    const fresh = this.quota && time - this.quota.checkedAt < 65 &&
      ![this.quota.primary, this.quota.secondary].some(w => w?.resetsAt && w.resetsAt <= time);
    const resetAt = fresh ? nextReset(this.quota, time) : null;
    this.change(job, 'waiting', messages ? '下次额度刷新后提交这项任务' : '下次额度刷新后发送「继续」', {
      resetAt, dueAt: resetAt, notBefore: time,
      window: this.quota?.primary?.resetsAt === resetAt ? 'primary' : 'secondary',
      sawLimit: !!fresh && this.quota.allowed === false, bookedWhileRunning: row.status === 'inProgress',
    });
    this.nextQuota = 0;
    return accept(`已预约 ${tasks.length} 项任务，等待额度恢复`);
  }

  command(action, target) {
    if (action === 'quit') { this.quitting = true; return; }
    if (action === 'refresh') {
      this.nextQuota = this.reconnectAt = 0;
      for (const j of this.jobs.filter(j => waiting(j) && j.failure)) j.notBefore = this.clock();
      return;
    }
    if (!this.owner || target?.owner !== this.owner) return reject('当前账号已变更，请刷新后重新操作');
    if (action === 'reserve') return this.reserve(target);
    if (action === 'confirmSwitch') {
      const job = this.jobs.find(j => j.id === target.id && waiting(j));
      if (!job?.switchToken || job.switchToken !== target.token || (job.localOnly && !this.state.follow)) {
        return reject('任务状态已变更，请刷新后查看');
      }
      if (this.quota?.allowed !== true) return reject('当前账号额度尚不可用，请等额度恢复');
      delete job.switchToken;
      this.change(job, 'waiting', '已确认使用当前账号，等待复查原会话');
      this.nextQuota = 0;
      return accept('已确认使用当前账号，助手将复查后提交');
    }
    if (action === 'followOn') {
      if (!this.state.follow) this.state.followSince = this.clock();
      this.state.follow = this.owner;
      this.state.linked ??= {};
    } else if (action === 'followOff') {
      delete this.state.follow;
      delete this.state.followSince;
      delete this.state.switchTurns;
      delete this.state.linked;
      delete this.state.watched;
      for (const j of this.jobs.filter(j => waiting(j) && j.localOnly)) {
        this.change(j, 'cancelled', '已关闭跨账号续跑');
      }
      for (const j of this.jobs.filter(j => outstanding(j) && j.origin)) {
        if (!j.manual && this.automatic) this.state.autoSince[j.origin] ??= this.clock();
        j.owner = j.origin;
        if (waiting(j)) j.detail = '已关闭跨账号续跑，等待原账号复查';
        delete j.switchToken;
        delete j.origin;
      }
      this.threads.clear();
      this.cache.clear();
    } else if (action === 'autoOn' && !this.automatic) {
      this.state.autoSince[this.owner] = this.clock();
      this.cache.forEach(row => { row.until = 0; });
    } else if (action === 'autoOff') {
      delete this.state.watched;
      delete this.state.autoSince[this.owner];
      for (const job of this.jobs.filter(j => !j.manual && waiting(j))) {
        this.change(job, 'cancelled', '已关闭全自动');
      }
    } else if (action === 'cancel') {
      const job = this.jobs.find(j => j.id === target.id);
      if (!job || !['waiting', 'review'].includes(job.status)) {
        return reject('任务状态已变更。已提交的消息可在 Codex 原会话中管理');
      }
      const wasReview = job.status === 'review';
      if (job.predecessorId && waiting(job) && !job.sentAt) {
        const next = this.jobs.find(j => waiting(j) && j.predecessorId === job.id);
        if (next) next.predecessorId = job.predecessorId;
      }
      this.change(job, 'cancelled', '已取消续跑');
      return accept(wasReview ? '已移除待核对项，已提交的消息请在 Codex 中查看' : '已取消这项预约');
    } else if (action !== 'autoOn') {
      return reject('助手不支持此操作');
    }
    if (['autoOn','followOn'].includes(action) && this.automatic && this.state.follow) {
      this.state.watched ??= {};
      for (const row of this.threadRows().filter(t => t.status === 'inProgress')) {
        this.state.watched[row.threadId] = { owner: this.owner, turnId: row.turnId };
      }
    }
    this.save();
    return {
      followOn: accept('已开启跨账号续跑'), followOff: accept('已关闭跨账号续跑'),
      autoOn: accept('已开启全自动续跑'), autoOff: accept('已关闭全自动续跑'),
    }[action];
  }

  async account(client = this.reader) {
    const { userId, account, workspaceRouting } = await client.request('account/read', { refreshToken: false });
    if (account?.type !== 'chatgpt' || !(userId || account.email)) throw new Error('请先使用 ChatGPT 账号登录 Codex 桌面版');
    const hash = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const legacy = hash([userId || account.email, account.workspaceName]);
    if (!workspaceRouting?.chatgptAccountId) {
      if (Object.values(this.state.routes || {}).includes(legacy)) throw new Error('无法核对工作区，暂停续跑');
      return legacy;
    }
    const route = hash(['route', userId || account.email, workspaceRouting.chatgptAccountId]);
    // Bind an existing installation's owner once. New workspaces use stable IDs.
    if (this.state.routes?.[route]) return this.state.routes[route];
    if (client === this.reader && !Object.values(this.state.routes || {}).includes(legacy)
        && (this.state.follow === legacy || this.state.autoSince[legacy] || this.state.jobs.some(j => j.owner === legacy || j.origin === legacy))) {
      this.state.routes ??= {};
      this.state.routes[route] = legacy;
      this.save();
      return legacy;
    }
    return route;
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
    // Only a confirmed block on the first reading permits unattended recovery.
    if (this.state.checkSwitch === this.owner) {
      if (this.quota.allowed === false) {
        for (const j of this.jobs) {
          if (!j.localOnly) delete j.switchToken;
        }
        delete this.state.switchTurns;
      }
      delete this.state.checkSwitch;
      this.save();
    }
    const time = this.clock();
    const delay = this.jobs.some(waiting) ? 60 : 300;
    this.nextQuota = Math.min(time + delay, (this.quota.reset || Infinity) + 3);
    for (const job of this.jobs.filter(waiting)) {
      if (job.predecessorId && !job.sourceId) continue;
      const awaitsReset = job.manual && !job.predecessorId;
      const firstReading = awaitsReset && !job.resetAt;
      if (awaitsReset && !job.resetAt) {
        job.resetAt = nextReset(this.quota, time);
        if (job.resetAt) this.change(job, 'waiting', job.detail, {
          dueAt: job.resetAt, window: this.quota.primary?.resetsAt === job.resetAt ? 'primary' : 'secondary',
        });
      }
      if (job.manual && job.resetAt > time) this.nextQuota = Math.min(this.nextQuota, job.resetAt + 1);
      if (job.switchToken) {
        this.change(job, 'waiting', job.localOnly ? '会话不在当前账号列表，请确认用当前账号续跑' : '切换账号后暂停，需手动确认');
        continue;
      }
      if (this.quota.allowed !== true) {
        const dueAt = this.quota.reset || (job.manual && job.resetAt > time ? job.resetAt : null);
        this.change(job, 'waiting', this.quota.allowed === false ? '等待额度恢复' : '额度未知，稍后复查', {
          dueAt, sawLimit: job.sawLimit || ((!job.manual || firstReading) && this.quota.allowed === false),
        });
      }
    }
    return this.quota.allowed === true;
  }

  // Each failed source turn owns exactly one entry, including after cancellation.
  observe(thread, turn, allowNew = true, localOnly = false) {
    if (!turn?.id) return;
    const active = this.jobs.filter(j => j.threadId === thread.id && (!j.predecessorId || j.sourceId));
    for (const job of active) {
      if (checkingSwitchTurn(job)) {
        // Keep the evidence for this replacement, without masking unrelated later turns.
        if (turn.id !== job.switchObservedTurn) continue;
        if (turn.status === 'completed') {
          this.change(job, 'superseded', '换号后出现的新轮次已完成，未补发旧指令');
        }
        return;
      }
      if (tracking(job)) {
        const mine = turn.id === job.resultId || (job.clientId && turn.items?.some(i => i.clientId === job.clientId));
        if (mine) {
          if (turn.status === 'interrupted' && unresolved(turn) && this.clock() - job.sentAt > 120) {
            if (job.status !== 'review') this.change(job, 'review', '轮次缺少结束记录，等待核对，不重复发送');
            return;
          }
          this.result(job, turn);
          return;
        }
        if (turn.id === job.sourceId) {
          if (this.clock() - job.sentAt > 120 && ['running','queued'].includes(job.status)) {
            this.change(job, 'review', '尚未读到已提交的轮次，将继续核对，不重复发送');
          }
          return;
        }
        this.change(job, 'superseded', '会话有其他后续操作，请在 Codex 核对原生队列');
      }
      if (waiting(job)) {
        if (job.sourceId === turn.id && unresolved(turn)) return;
        if (job.previousId === turn.id) return; // The new source may appear after the previous one in history.
        if (!matchesSource(job, turn)) {
          if (job.switchedWhileWaiting && turn.id !== job.sourceId && turn.status !== 'completed') {
            this.change(job, 'review', '换号后出现未确认完成的新轮次，保留旧任务待核对', {
              final: true, switchObservedTurn: turn.id, resultId: turn.id, switchToken: undefined,
            });
            return;
          }
          this.change(job, 'superseded', '原会话已更新，无需续跑');
        }
      }
    }
    if (!allowNew || !isQuota(turn) || !hasUser(turn)) return;
    if (this.state.jobs.some(j => j.threadId === thread.id && (j.sourceId === turn.id || j.previousId === turn.id || j.resultId === turn.id
        || turn.items.some(i => j.clientId && i.clientId === j.clientId)))) return;

    const ended = turn.completedAt || turn.startedAt;
    const since = localOnly ? Math.max(this.state.autoSince[this.owner] || 0, this.state.followSince || 0)
      : this.state.linked?.[thread.id] ? this.state.autoSince[this.owner]
      : Math.max(this.state.autoSince[this.owner], this.state.joinedAt?.[this.owner] || 0);
    if (!this.automatic || !ended || ended <= since || ended < this.clock() - DAY) return;
    const job = {
      id: thread.id + '/' + turn.id, threadId: thread.id, sourceId: turn.id,
      owner: this.owner, title: titleOf(thread), manual: false, notBefore: this.clock() + 15,
    };
    if (this.state.follow && this.state.linked[thread.id]) job.origin = this.state.linked[thread.id];
    if (localOnly) {
      job.localOnly = true;
      job.switchToken = randomUUID();
    }
    if (this.state.switchTurns?.[thread.id] === turn.id) job.switchToken = randomUUID();
    this.state.jobs.push(job);
    this.change(job, 'waiting', localOnly ? '会话不在当前账号列表，请确认用当前账号续跑' : '额度中断，等待复查');
    this.nextQuota = 0;
  }

  advanceManualQueue(threadId, turn) {
    for (const job of this.manualQueue(threadId)) {
      if (!job.predecessorId || !waiting(job) || job.sourceId) continue;
      const parent = this.state.jobs.find(j => j.id === job.predecessorId);
      if (parent?.status === 'completed' && parent.resultId === turn?.id && turn?.status === 'completed') {
        this.change(job, 'waiting', '上一项已完成，等待提交到 Codex', { sourceId: turn.id, sequenceBlocked: false });
        continue;
      }
      const blocked = !parent || parent.sequenceBlocked || ['review', 'cancelled', 'superseded', 'completed'].includes(parent.status);
      if (!!job.sequenceBlocked !== blocked) {
        this.change(job, 'waiting', blocked ? '队列暂停，上一项未确认完成或会话已有新操作' : '等待上一项完成',
          { sequenceBlocked: blocked });
      }
    }
  }

  result(job, turn) {
    if (job.final || !tracking(job)) return;
    job.resultId = turn.id;
    if (unresolved(turn)) {
      if (job.status !== 'running') this.change(job, 'running', '正在原会话中继续');
      return;
    }
    if (isQuota(turn) && !job.manual && this.state.autoSince[job.owner]) {
      // Only a confirmed new quota failure may create another automatic attempt.
      const misses = job.sawLimit ? 0 : (job.misses || 0) + 1;
      const hold = misses >= 3;
      const wait = this.clock() + 60 * 2 ** Math.min(misses, 3);
      this.change(job, hold ? 'review' : 'waiting',
        hold ? '额度读数与执行结果持续冲突，请人工确认' : '续跑再次遇到额度限制，将稍后复查',
        { previousId: job.sourceId, sourceId: turn.id, resultId: null, sentAt: null, clientId: null, sawLimit: false, manual: false,
          misses, notBefore: wait, dueAt: hold ? null : wait });
      this.nextQuota = 0;
    } else if (turn.status === 'completed') {
      this.change(job, 'completed', '续跑轮次已完成', { final: true });
    } else if (turn.status === 'interrupted') {
      this.change(job, 'cancelled', '续跑已中断，不再自动发送', { final: true });
    } else {
      this.change(job, 'review', '执行失败，请打开原会话检查', { final: true });
    }
  }

  async listThreads(currentAccountOnly, updatedSince = 0) {
    const listed = new Map();
    const seen = new Set();
    let cursor;
    do {
      const page = await this.reader.request('thread/list', { ...listParams, currentAccountOnly, cursor });
      for (const thread of page.data) {
        if (interactive(thread) && thread.updatedAt >= updatedSince) listed.set(thread.id, thread);
      }
      if (page.data.some(thread => thread.updatedAt < updatedSince)) break;
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('会话列表分页异常，下次重试');
      seen.add(cursor);
    } while (cursor);
    return listed;
  }

  async scan() {
    // A long-lived app-server may keep the previous desktop login in memory.
    if (!this.reconnectAt || this.clock() >= this.reconnectAt) {
      this.reader.reconnect?.();
      this.reconnectAt = this.clock() + 60;
    }
    const owner = await this.account();
    if (owner !== this.owner) {
      const previous = this.state.follow;
      const last = this.state.lastOwner || previous;
      // Upgrading while a transfer is pending must not implicitly approve it.
      if (!this.state.lastOwner && owner === previous) {
        for (const job of this.state.jobs.filter(j => j.owner === owner && j.origin && outstanding(j))) {
          job.switchToken ??= randomUUID();
        }
      }
      if (last && last !== owner) {
        this.state.checkSwitch = owner;
        this.state.switchTurns = Object.fromEntries(Object.entries(this.state.watched || {}).map(([id,w]) => [id,w.turnId]));
        for (const j of this.state.jobs.filter(j => outstanding(j) && (j.owner === owner || j.owner === previous))) {
          j.switchToken = randomUUID();
          if (waiting(j) && j.sourceId) j.switchedWhileWaiting = true;
        }
        this.record({ at: this.clock(), status: '检测到账号切换', detail: '暂停旧任务，核对新账号额度' });
      }
      this.state.lastOwner = owner;
      if (previous && previous !== owner) {
        for (const [id, watched] of Object.entries(this.state.watched || {})) {
          this.state.linked[id] ??= watched.owner;
        }
        for (const j of this.state.jobs.filter(j => j.owner === previous && outstanding(j))) {
          j.origin ??= previous;
          if (!j.manual) this.state.linked[j.threadId] ??= j.origin;
          j.owner = owner;
          if (waiting(j)) {
            j.dueAt = null;
            j.detail = '账号已切换，正在核对会话与额度';
          }
        }
        if (this.state.autoSince[previous]) {
          this.state.joinedAt ??= {};
          this.state.joinedAt[owner] = this.state.autoSince[owner] || this.clock();
          this.state.autoSince[owner] = this.state.autoSince[previous];
          delete this.state.autoSince[previous];
        }
        this.state.follow = owner;
        this.save();
      }
      this.owner = owner;
      this.save();
      this.threads.clear();
      this.cache.clear();
      this.quota = null;
      this.nextQuota = 0;
    }
    const listed = await this.listThreads(true);
    const pending = new Set(this.jobs.filter(j => outstanding(j) || checkingSwitchTurn(j)).map(j => j.threadId));
    // Only look up specific opted-in queue entries outside the account's normal list.
    const watched = this.state.watched || {};
    const localOnly = new Set();
    const skipped = new Set();
    const lookup = async (id, archived, currentAccountOnly) => {
      try {
        const { data } = await this.reader.request('thread/list', {
          ...listParams, archived, currentAccountOnly, includedThreadIds: [id],
        });
        return data.find(t => t.id === id);
      } catch (error) {
        if (!threadFailure(error)) throw error;
        skipped.add(id);
      }
    };
    const linked = this.state.follow && this.automatic ? this.state.linked : {};
    const extra = new Set([...Object.keys(linked), ...Object.keys(watched), ...this.jobs.filter(j => crossAccount(j) && (outstanding(j) || checkingSwitchTurn(j))).map(j => j.threadId)]);
    for (const threadId of extra) {
      if (!this.state.follow || listed.has(threadId)) continue;
      const local = await lookup(threadId, false, false);
      if (local && interactive(local) && this.state.follow) {
        listed.set(local.id, local);
        localOnly.add(local.id);
      }
    }
    const discovered = new Set();
    let discoveryFailed = false;
    if (this.state.follow === owner && this.automatic) {
      try {
        const since = Math.max(this.clock() - DAY, this.state.autoSince[owner], this.state.followSince || 0);
        for (const [id, thread] of await this.listThreads(false, since)) {
          if (listed.has(id)) continue;
          discovered.add(id);
          localOnly.add(id);
          listed.set(id, thread);
        }
      } catch (error) {
        if (!threadFailure(error)) throw error;
        discoveryFailed = true;
      }
    }
    for (const thread of listed.values()) {
      const stamp = signature(thread);
      const cached = this.cache.get(thread.id);
      if (!pending.has(thread.id) && !watched[thread.id] && cached?.status !== 'inProgress'
          && cached?.discovered === discovered.has(thread.id)
          && cached?.key === stamp.key && cached.until > this.clock()) {
        if (discovered.has(thread.id)) listed.delete(thread.id);
        continue;
      }
      try {
        const turn = await this.latest(thread.id);
        if (!turn?.id && (pending.has(thread.id) || watched[thread.id])) {
          skipped.add(thread.id);
          continue;
        }
        if (isQuota(turn)) {
          for (const j of this.jobs.filter(j => (j.origin || j.bookedWhileRunning) && j.manual && waiting(j) && j.threadId === thread.id && j.sourceId === turn.id)) {
            if (!j.sawLimit) this.change(j, 'waiting', '原任务因额度中断，等待当前账号额度', { sawLimit: true });
          }
        }
        const prior = watched[thread.id];
        if (!linked[thread.id] && prior && prior.owner !== owner && prior.turnId !== turn?.id && !pending.has(thread.id)) {
          listed.delete(thread.id);
          continue;
        }
        if (localOnly.has(thread.id) && !this.state.follow) continue;
        const queued = this.jobs.find(j => j.threadId === thread.id && j.status === 'queued'
          && j.clientId && (turn?.id !== j.sourceId || this.clock() - j.sentAt > 120)
          && !turn?.items?.some(i => i.clientId === j.clientId));
        let stillQueued = false;
        if (queued) {
          const { data } = await this.reader.request('thread/queue/list', { threadId: thread.id, limit: 100 });
          stillQueued = data.some(item => item.clientUserMessageId === queued.clientId);
          if (stillQueued && turn?.id !== queued.sourceId) {
            this.change(queued, 'queued', '会话已有新轮次，请在 Codex 核对已排队的指令');
          } else if (stillQueued && queued.detail !== '消息仍在 Codex 队列，打开原会话查看待发送消息') {
            this.change(queued, 'queued', '消息仍在 Codex 队列，打开原会话查看待发送消息');
          }
        }
        if (!stillQueued) this.observe(thread, turn,
          discovered.has(thread.id) || !localOnly.has(thread.id) || !!linked[thread.id] || prior?.turnId === turn?.id,
          discovered.has(thread.id));
        this.advanceManualQueue(thread.id, turn);
        const recent = Math.max(thread.updatedAt, stamp.mtime) > this.clock() - 3600;
        this.cache.set(thread.id, {
          key: stamp.key, until: this.clock() + (recent ? 90 : 3600), discovered: discovered.has(thread.id),
          id: turn?.id, user: !!turn && hasUser(turn),
          activity: turn?.completedAt || turn?.startedAt || thread.updatedAt,
          status: isQuota(turn) ? 'quota' : busy(thread) || (turn && unresolved(turn)) ? 'inProgress' : turn?.status,
        });
      } catch (error) {
        if (!threadFailure(error)) throw error;
        for (const job of this.jobs.filter(j => j.threadId === thread.id && waiting(j) && j.sourceId && j.notBefore <= this.clock())) {
          this.retry(job, error);
        }
        skipped.add(thread.id);
      }
    }
    for (const id of pending) {
      if (listed.has(id)) continue;
      const cross = this.state.follow && this.jobs.some(j => j.threadId === id && crossAccount(j));
      if (await lookup(id, true, !cross)) {
        for (const j of this.jobs.filter(j => j.threadId === id && (waiting(j) || tracking(j)))) {
          this.change(j, 'superseded', '会话已归档');
        }
      } else {
        for (const j of this.jobs.filter(j => j.threadId === id && tracking(j) && j.status !== 'review' && this.clock() - j.sentAt > 120)) {
          this.change(j, 'review', '已提交的会话暂不可见，将继续核对，不重复发送');
        }
        for (const j of this.jobs.filter(j => waiting(j) && j.threadId === id && j.sourceId && j.notBefore <= this.clock())) {
          this.retry(j, { stage: 'thread/list', code: 'ENOSESSION', reason: '未找到原会话，请核对登录账号' });
        }
      }
    }
    if (this.state.follow && this.automatic) {
      const next = {};
      for (const [id, prior] of Object.entries(watched)) {
        if ((!listed.has(id) || skipped.has(id)) && this.clock() - (prior.seenAt || this.clock()) < DAY) {
          next[id] = { ...prior, seenAt: prior.seenAt || this.clock() };
        }
      }
      for (const id of listed.keys()) {
        if (skipped.has(id)) continue;
        const row = this.cache.get(id);
        if (localOnly.has(id) && !linked[id] && watched[id]?.turnId !== row?.id) continue;
        if (row?.user && row.status === 'inProgress' && row.activity >= this.clock() - DAY) {
          next[id] = watched[id]?.turnId === row.id ? watched[id] : { owner, turnId: row.id };
        }
      }
      if (JSON.stringify(next) !== JSON.stringify(watched)) { this.state.watched = next; this.save(); }
    }
    // Publish only after cross-account candidates have been checked and filtered.
    // The tray can read threadRows() while the RPC calls above are pending.
    for (const id of discovered) {
      if (!this.jobs.some(j => j.threadId === id && activeJob(j))) listed.delete(id);
    }
    if (!this.state.follow) for (const id of localOnly) listed.delete(id);
    this.threads = listed;
    this.lastScanAt = this.clock();
    const notice = [
      discoveryFailed ? '跨账号近期会话暂时无法查找，将重试' : '',
      skipped.size ? skipped.size + ' 个会话暂时无法读取，将重试' : '',
    ].filter(Boolean).join('。');
    if (notice && notice !== this.notice) {
      this.record({ at: this.clock(), status: '部分扫描失败', detail: notice });
    }
    this.notice = notice;
    this.skipped = skipped;
    return listed;
  }

  async queueClear(job, clientId, ready) {
    const pending = await this.reader.request('thread/queue/list', { threadId: job.threadId, limit: 100 });
    if (!ready()) return false;
    if (pending.data.some(item => item.clientUserMessageId === clientId)) {
      this.change(job, 'queued', 'Codex 已有这条指令，等待原进程接收', { sentAt: this.clock(), clientId });
      return false;
    }
    if (pending.data.length || pending.nextCursor) {
      this.change(job, 'review', '原会话已有排队消息，未追加续跑指令', { final: true });
      return false;
    }
    return true;
  }

  async submit(job) {
    const threadId = job.threadId;
    const ready = () => waiting(job) && job.sourceId && !job.switchToken && job.owner === this.owner && (!crossAccount(job) || this.state.follow) && !this.quitting && (job.manual
      ? job.predecessorId || job.sawLimit || (job.resetAt && this.clock() >= job.resetAt)
      : this.automatic);
    if (!ready() || this.clock() < job.notBefore) return;
    const clientId = 'resumer-v2-' + job.sourceId;
    // Desktop can switch logins before the periodic reader reconnect. Preflight
    // and submission must use a fresh session and agree on the same owner.
    const sameOwner = async () => {
      if (await this.account() === job.owner) return true;
      this.quota = null;
      this.nextQuota = 0;
      return false;
    };
    this.reader.reconnect?.();
    if (!await sameOwner() || !ready()) return;
    if (!await this.queueClear(job, clientId, ready)) return;
    if (!await this.readQuota() || !await sameOwner() || !ready()) return;
    if (job.manual && !job.predecessorId && !job.sawLimit && !job.origin) {
      const window = this.quota[job.window];
      if (!(window?.resetsAt > job.resetAt || window?.usedPercent === 0)) return;
    }
    const { data } = await this.reader.request('thread/list', { ...listParams, currentAccountOnly: !crossAccount(job), includedThreadIds: [threadId] });
    const current = data.find(t => t.id === threadId);
    if (!current) throw Object.assign(new Error(), { stage: 'thread/list', code: 'ENOSESSION', reason: '无法核对原会话' });
    if (!interactive(current) || busy(current)) return;
    if (!await this.queueClear(job, clientId, ready)) return;
    const last = await this.latest(threadId);
    if (!await sameOwner()) return;
    this.controls();
    if (!ready() || !matchesSource(job, last) || unresolved(last) || !hasUser(last)) return;

    // Persist intent before sending. Only the Codex process hosting the thread executes it.
    this.change(job, 'submitting', '正在提交到 Codex 原生队列', { sentAt: this.clock(), clientId });
    let response;
    try {
      response = await this.reader.request('thread/queue/add', {
        threadId, clientUserMessageId: clientId, input: [{ type: 'text', text: job.manual ? job.message ?? '继续' : continuation }],
      });
    } catch (error) {
      if (job.status !== 'submitting') return;
      if ([-32601, -32602].includes(error.code)) {
        job.sentAt = null;
        job.clientId = null;
        this.retry(job, { stage: 'thread/queue/add', code: error.code, reason: '当前 Codex 不支持此队列接口，请更新 Codex' });
      } else {
        this.change(job, 'review', describeFailure(error) + '，未确认送达，不重复发送');
      }
      return;
    }
    if (job.status !== 'submitting') return;
    if (response?.queuedSubmission?.id && response.queuedSubmission.clientUserMessageId === clientId) {
      this.change(job, 'queued', '已提交到 Codex，等待原会话执行');
    } else {
      this.change(job, 'review', '未确认原生队列回执，不重复发送');
    }
  }

  async tick() {
    const listed = await this.scan();
    this.controls();
    if (this.clock() >= this.nextQuota) await this.readQuota();
    if (this.quitting || !this.quota?.allowed) return;
    const due = this.jobs.filter(j => waiting(j) && j.sourceId && !j.switchToken && !this.skipped.has(j.threadId) && (j.manual || this.automatic) && this.cache.get(j.threadId)?.status !== 'inProgress' && j.notBefore <= this.clock() && listed.has(j.threadId)
      && !busy(listed.get(j.threadId))).sort((a, b) => a.notBefore - b.notBefore);
    for (const job of due) {
      try {
        await this.submit(job);
      } catch (error) {
        if (!waiting(job) || error.code?.toString().startsWith('ERR_SQLITE')) throw error;
        if (job.owner === this.owner) this.retry(job, error);
      }
      if (!waiting(job) || !this.quota?.allowed) break;
    }
  }
}
