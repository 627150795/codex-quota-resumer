import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';

// Keep the assistant's RPCs limited to reads and enqueueing. In particular,
// loading a thread or starting a turn would make this process its writer.
const allowedMethods = new Set([
  'account/read', 'account/rateLimits/read', 'thread/list', 'thread/read',
  'thread/loaded/list', 'thread/turns/list', 'thread/queue/list', 'thread/queue/add',
]);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function storeCli() {
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' +
    'Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation';
  const root = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    timeout: 5000, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  return root && join(root, 'app', 'resources', 'codex.exe');
}

// The Store may retain the old package directory for a while after an update.
export function desktopResolver(discover = storeCli, exists = existsSync, clock = Date.now) {
  let cached, refreshAt = 0;
  return override => {
    if (override) return override;
    const now = clock();
    if (cached && !exists(cached)) { cached = undefined; refreshAt = 0; }
    if (now >= refreshAt) {
      refreshAt = now + 60000;
      try {
        const cli = discover();
        if (cli && exists(cli)) {
          cached = cli;
          refreshAt = now + 15 * 60000;
        }
      } catch { /* Appx is optional. Retain a working package or try the local CLI. */ }
    }
    return cached;
  };
}

const resolveDesktop = desktopResolver();

function launchCodex() {
  const args = ['app-server', '--stdio'];
  // Never pass arguments through cmd.exe. Run the npm shim's JS entry directly.
  const options = { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] };
  const override = process.env.CODEX_RESUMER_CLI;
  if (process.platform !== 'win32') return spawn(override || 'codex', args, options);
  const selected = resolveDesktop(override);
  if (selected) return spawn(selected, args, options);
  const desktop = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin', 'codex.exe');
  if (desktop && existsSync(desktop)) return spawn(desktop, args, options);
  for (const entry of (process.env.PATH || '').split(delimiter)) {
    const dir = entry.replace(/^"|"$/g, '');
    if (!dir) continue;
    const exe = join(dir, 'codex.exe');
    if (existsSync(exe)) return spawn(exe, args, options);
    if (!existsSync(join(dir, 'codex.cmd'))) continue;
    for (const base of ['node_modules', '..']) {
      const script = join(dir, base, '@openai', 'codex', 'bin', 'codex.js');
      if (existsSync(script)) return spawn(process.execPath, [script, ...args], options);
    }
  }
  throw failure('ENOENT', '找不到 Codex CLI，请检查 PATH');
}

export class CodexClient {
  #session;
  #closed = false;

  constructor({ onEvent, onRequest, launch = launchCodex } = {}) {
    this.onEvent = onEvent;
    this.onRequest = onRequest;
    this.launch = launch;
  }

  async request(method, params, timeoutMs = 45000) {
    if (this.#closed) throw failure('ECLOSED', '客户端已关闭');
    if (!allowedMethods.has(method)) throw failure('EMETHOD', '续跑助手只允许读取状态或提交队列');
    let stage = 'initialize';
    try {
      const session = this.#session ?? this.#connect(timeoutMs);
      await session.ready;
      stage = method;
      return await session.call(method, params, timeoutMs);
    } catch (error) {
      throw Object.assign(new Error(error.message), { code: error.code, stage, reason: error.reason });
    }
  }

  reconnect() {
    this.#session?.stop(failure('ECLOSED', '重新读取登录状态'));
  }

  close() {
    this.#closed = true;
    this.#session?.stop(failure('ECLOSED', '客户端已关闭'));
  }

  #connect(timeoutMs) {
    let child;
    try {
      child = this.launch();
    } catch (error) {
      throw failure(error.code || 'EPIPE', '无法启动 Codex CLI，请检查安装和 PATH');
    }
    const pending = new Map();
    let nextId = 1;
    let stopped;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const stop = error => {
      if (stopped) return;
      stopped = error;
      this.#session = null;
      lines.close();
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(error);
      }
      pending.clear();
      child.stdin.end();
      if (child.exitCode == null) child.kill();
    };
    const disconnected = () => stop(failure('EPIPE', 'Codex 服务连接已断开'));

    function send(message) {
      if (!stopped) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    }

    function call(method, params, ms) {
      if (stopped) return Promise.reject(stopped);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(failure('ETIMEDOUT', `${method} 等待超时`));
        }, ms);
        pending.set(id, { resolve, reject, timer, method });
        send({ id, method, params });
      });
    }

    child.on('error', error => stop(failure(error.code || 'EPIPE', 'Codex 进程异常')));
    child.stdin.on('error', disconnected);
    lines.on('error', disconnected);
    child.once('close', disconnected);
    lines.once('close', disconnected);
    lines.on('line', line => {
      if (stopped || !line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return stop(failure('EPROTO', 'Codex 服务返回了无效数据'));
      }
      // Server requests and our own requests have independent ID spaces.
      if (msg?.method) {
        if (msg.id == null) return this.onEvent?.(msg.method, msg.params);
        this.onRequest?.(msg.method, msg.params);
        if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(msg.method)) {
          return send({ id: msg.id, result: { decision: 'cancel' } });
        }
        return send({ id: msg.id, error: { code: -32601, message: 'Human input required' } });
      }
      const item = pending.get(msg?.id);
      if (!item) return; // Late response after a timeout.
      clearTimeout(item.timer);
      pending.delete(msg.id);
      if (msg.error) {
        // RPC error messages, error data and stderr may contain prompts or secrets.
        const code = Number.isInteger(msg.error.code) ? msg.error.code : 'EPROTO';
        const err = failure(code, `${item.method} 请求失败 (${code})`);
        const reason = [
          [/already has an active writer/i, '原会话已有写入进程'],
          [/no rollout found|thread not found|not found for thread/i, '未找到原会话'],
          [/different account|another account|account mismatch|not authorized|forbidden/i, '当前账号无权恢复会话'],
          [/already running|already active|busy|locked/i, '会话仍被占用'],
          [/permission denied|access is denied/i, '访问被拒绝'],
          [/invalid params|invalid request/i, '接口参数不兼容'],
          [/timed out|timeout/i, '请求超时'],
        ].find(([pattern]) => pattern.test(msg.error.message));
        if (reason) err.reason = reason[1];
        item.reject(err);
      } else {
        item.resolve(msg.result);
      }
    });

    const session = this.#session = { stop, call };
    session.ready = call('initialize', {
      clientInfo: { name: 'codex-quota-resumer', title: 'Codex 自动续跑', version: '2.1.3' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    }, timeoutMs).then(() => send({ method: 'initialized' })).catch(error => {
      stop(error);
      throw error;
    });
    return session;
  }
}
