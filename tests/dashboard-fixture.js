import { DatabaseSync } from 'node:sqlite';

// 只读层只碰这几张表；测试库按真实列名建最小结构即可。
export function seed(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE companies(id INTEGER PRIMARY KEY, name TEXT, first_contact_at TEXT);
    CREATE TABLE events(id INTEGER PRIMARY KEY, company_id INTEGER, company TEXT, position TEXT, event_type TEXT, start_time TEXT, end_time TEXT, status TEXT);
    CREATE TABLE mail_event_details(event_id INTEGER PRIMARY KEY, check_in_at TEXT, check_in_closes_at TEXT, interview_mode TEXT, availability TEXT,
      declared_ordinal INTEGER, kind TEXT, confirmed_ordinal INTEGER, confirmed_kind TEXT, ordinal_scope TEXT, last_received_at TEXT, response_due_at TEXT, preparation_actions TEXT);
    CREATE TABLE mail_messages(id TEXT PRIMARY KEY, received_at TEXT, sender TEXT, subject TEXT, state TEXT, reason TEXT, application_id INTEGER, company_id INTEGER, candidate TEXT, body TEXT);
    CREATE TABLE job_postings(id INTEGER PRIMARY KEY, company TEXT, status TEXT, filter_status TEXT, info_session_time TEXT, msg_time TEXT, created_at TEXT);
    CREATE TABLE reminder_rules(event_type TEXT, offset_minutes INTEGER, enabled INTEGER);
    CREATE TABLE config(key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO companies VALUES(1,'甲公司','2026-01-01');
    INSERT INTO events VALUES(1,1,'甲公司','后端','interview','2026-10-01T02:00:00.000Z',NULL,'pending');
    INSERT INTO mail_messages VALUES('m1','2026-10-01T00:00:00.000Z','hr@example.com','面试通知','pending','待确认',NULL,1,'{"company":"甲公司","action":"schedule"}','原文正文');
    INSERT INTO mail_messages VALUES('m2','2026-09-01T00:00:00.000Z','hr@example.com','旧邮件','resolved',NULL,NULL,1,'{坏的 json','旧正文');
    INSERT INTO job_postings VALUES(1,'甲公司','pending','kept',NULL,NULL,'2026-09-01');
    INSERT INTO reminder_rules VALUES('interview',1440,1);
    INSERT INTO config VALUES('imap_user','me@example.com');
  `);
  db.close();
  return file;
}
