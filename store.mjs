import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { now } from './engine.mjs';

export function openStore(dir) {
  const commands = join(dir, 'commands');
  mkdirSync(commands, { recursive: true });
  const db = new DatabaseSync(join(dir, 'queue.sqlite'));
  // One OS-backed writer lock survives commits and is released on crash.
  try {
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS queue (id INTEGER PRIMARY KEY, value TEXT NOT NULL); COMMIT;');
  } catch (error) {
    db.close();
    throw error;
  }
  const row = db.prepare('SELECT value FROM queue WHERE id=1').get();
  const state = row ? JSON.parse(row.value) : { jobs: [], paused: false, since: now() };
  const update = db.prepare('INSERT OR REPLACE INTO queue VALUES (1, ?)');
  const save = () => update.run(JSON.stringify(state));
  if (!row) save();
  return {
    state, save,
    close: () => db.close(),
    publish(snapshot) {
      const path = join(dir, 'dashboard.json');
      writeFileSync(path + '.tmp', JSON.stringify(snapshot));
      renameSync(path + '.tmp', path);
    },
    drain(handle) {
      for (const name of readdirSync(commands).sort()) {
        if (!/^[\w-]+\.json$/i.test(name)) continue;
        const path = join(commands, name);
        let msg;
        try {
          msg = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        if (msg?.action) handle(msg.action, msg.id);
        unlinkSync(path);
      }
    },
  };
}
