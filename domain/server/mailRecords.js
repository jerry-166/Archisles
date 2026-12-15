export function ensureMailRecords(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS mail_records(message_id TEXT NOT NULL REFERENCES mail_messages(id),record_key TEXT NOT NULL,candidate TEXT NOT NULL,state TEXT NOT NULL,reason TEXT,company TEXT,company_id INTEGER,user_confirmed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(message_id,record_key));
    CREATE TABLE IF NOT EXISTS mail_record_events(message_id TEXT NOT NULL,record_key TEXT NOT NULL,event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,position_key TEXT NOT NULL DEFAULT '',PRIMARY KEY(message_id,record_key,event_id),FOREIGN KEY(message_id,record_key) REFERENCES mail_records(message_id,record_key));
    CREATE TABLE IF NOT EXISTS mail_record_applications(message_id TEXT NOT NULL,record_key TEXT NOT NULL,application_id INTEGER NOT NULL REFERENCES mail_applications(id),PRIMARY KEY(message_id,record_key,application_id),FOREIGN KEY(message_id,record_key) REFERENCES mail_records(message_id,record_key));`);
  db.exec(`CREATE TABLE IF NOT EXISTS mail_record_suppressions(message_id TEXT NOT NULL,record_key TEXT NOT NULL,position_key TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(message_id,record_key,position_key),FOREIGN KEY(message_id,record_key) REFERENCES mail_records(message_id,record_key));`);
}

export function linkedRecordEvents(db, messageId, recordKey, positionKey = '') {
  return recordKey ? db.prepare('SELECT e.* FROM events e JOIN mail_record_events l ON l.event_id=e.id WHERE l.message_id=? AND l.record_key=? AND l.position_key=?').all(messageId, recordKey, positionKey)
    : db.prepare('SELECT e.* FROM events e JOIN mail_links l ON l.event_id=e.id WHERE l.message_id=?').all(messageId);
}

export function linkRecordEvent(db, messageId, recordKey, eventId, positionKey = '') {
  db.prepare('INSERT OR IGNORE INTO mail_links VALUES(?,?)').run(messageId, eventId);
  if (recordKey) db.prepare('INSERT OR IGNORE INTO mail_record_events VALUES(?,?,?,?)').run(messageId, recordKey, eventId, positionKey);
}
