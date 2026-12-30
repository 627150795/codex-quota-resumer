import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openStore(dir) {
  const commands = join(dir, 'commands');
  mkdirSync(commands, { recursive: true });
  const db = new DatabaseSync(join(dir, 'queue.sqlite'));
  // One OS-backed writer lock survives commits and is released on crash.
  try {
    db.exec(`PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS queue (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS command_receipts (request_id TEXT PRIMARY KEY, value TEXT NOT NULL);
      COMMIT;`);
  } catch (error) {
    db.close();
    throw error;
  }
  const row = db.prepare('SELECT value FROM queue WHERE id=1').get();
  const state = row ? JSON.parse(row.value) : { jobs: [], autoSince: {} };
  const update = db.prepare('INSERT OR REPLACE INTO queue VALUES (1, ?)');
  const save = () => update.run(JSON.stringify(state));
  const findReceipt = db.prepare('SELECT 1 FROM command_receipts WHERE request_id = ?');
  const insertReceipt = db.prepare('INSERT INTO command_receipts VALUES (?, ?)');
  const recentReceipts = db.prepare('SELECT request_id, value FROM command_receipts ORDER BY rowid DESC LIMIT 40');
  const log = join(dir, 'retry.log');
  let logError = '';
  if (!row) save();
  return {
    state, save,
    get commandResults() {
      return Object.fromEntries(recentReceipts.all().map(row => [row.request_id, JSON.parse(row.value)]));
    },
    record({ at, threadId, sourceId, status, detail, attempt, dueAt }) {
      try {
        if (statSync(log, { throwIfNoEntry: false })?.size >= 2 * 1024 * 1024) renameSync(log, log + '.1');
        const time = t => new Date(t * 1000).toLocaleString('sv-SE', { hour12: false });
        const line = [time(at), status, threadId, sourceId, attempt && '第' + attempt + '次',
          detail, dueAt && '下次检查 ' + time(dueAt)].filter(Boolean).join(' | ');
        appendFileSync(log, line.replace(/[\r\n]/g, ' ') + '\r\n');
        logError = '';
      } catch { logError = '重试日志写入失败，请检查磁盘空间与目录权限'; }
    },
    close: () => db.close(),
    publish(snapshot) {
      const path = join(dir, 'dashboard.json');
      writeFileSync(path + '.tmp', JSON.stringify(logError ? { ...snapshot, logError } : snapshot));
      renameSync(path + '.tmp', path);
    },
    drain(handle) {
      let processed = false;
      for (const name of readdirSync(commands).sort()) {
        if (!/^[\w-]+\.json$/i.test(name)) continue;
        const path = join(commands, name);
        let msg;
        try {
          msg = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
        } catch (error) {
          if (['EACCES', 'EBUSY', 'EPERM', 'ENOENT'].includes(error.code)) continue;
          if (!(error instanceof SyntaxError)) throw error;
        }
        const requestId = typeof msg?.requestId === 'string'
          && /^[a-f0-9-]{32,36}$/i.test(msg.requestId) ? msg.requestId : null;
        if (msg?.action && requestId && !findReceipt.get(requestId)) {
          // Queue mutation and receipt commit together, even if the file cannot be removed.
          db.exec('BEGIN');
          try {
            const result = handle(msg.action, msg.id, requestId);
            if (result === false) {
              db.exec('ROLLBACK');
              continue;
            }
            insertReceipt.run(requestId, JSON.stringify(result ?? { ok: false, message: '该操作未被处理' }));
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
          processed = true;
        } else if (msg?.action && !requestId) {
          if (handle(msg.action, msg.id) === false) continue;
          processed = true;
        }
        try { unlinkSync(path); } catch (error) {
          if (!['EACCES', 'EBUSY', 'EPERM', 'ENOENT'].includes(error.code)) throw error;
        }
      }
      return processed;
    },
  };
}
