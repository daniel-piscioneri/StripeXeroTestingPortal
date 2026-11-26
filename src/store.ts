import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
export class Store {
  db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000');
    for(const migration of ['001.sql','002.sql'])
      this.db.exec(readFileSync(new URL('../migrations/'+migration, import.meta.url), 'utf8'));
  }
  get(sql: string, ...args: (string | number | null)[]): any { return this.db.prepare(sql).get(...args); }
  all(sql: string, ...args: (string | number | null)[]): any[] { return this.db.prepare(sql).all(...args); }
  run(sql: string, ...args: (string | number | null)[]) { return this.db.prepare(sql).run(...args); }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  audit(action: string, subject: string) { this.run('INSERT INTO audit(action,subject,created) VALUES(?,?,?)', action, subject, Date.now()); }
  enqueue(id: string, kind: string, payload: unknown, due = Date.now()) {
    this.run('INSERT OR IGNORE INTO jobs(id,kind,payload,due) VALUES(?,?,?,?)', id,kind,JSON.stringify(payload),due);
  }
}
