// 仅定义本插件所需表，不引入旧项目 db.js 或运行入口。
export function initializeSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS companies(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT UNIQUE,status TEXT DEFAULT 'applying',first_contact_at TEXT,latest_stage TEXT,notes TEXT);
    CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,message_id TEXT UNIQUE,company TEXT NOT NULL,position TEXT,event_type TEXT NOT NULL,start_time TEXT,end_time TEXT,location TEXT,format TEXT,status TEXT DEFAULT 'pending',hr_name TEXT,hr_phone TEXT,source_url TEXT,raw_snippet TEXT,advice TEXT,reminded_offsets TEXT,company_id INTEGER REFERENCES companies(id),user_overridden INTEGER DEFAULT 0,time_overridden INTEGER DEFAULT 0,time_verified INTEGER DEFAULT 0,created_at TEXT,updated_at TEXT);
    CREATE TABLE IF NOT EXISTS reminder_rules(id INTEGER PRIMARY KEY AUTOINCREMENT,event_type TEXT,offset_minutes INTEGER,enabled INTEGER DEFAULT 1,channel TEXT DEFAULT 'both',UNIQUE(event_type,offset_minutes));
    CREATE TABLE IF NOT EXISTS reminders_log(id INTEGER PRIMARY KEY AUTOINCREMENT,event_id INTEGER,offset_minutes INTEGER,channel TEXT,sent_at TEXT,UNIQUE(event_id,offset_minutes,channel));
    CREATE TABLE IF NOT EXISTS mail_sync_jobs(id TEXT PRIMARY KEY,account TEXT NOT NULL,mode TEXT NOT NULL,options TEXT NOT NULL,anchor TEXT NOT NULL,state TEXT NOT NULL,scanned INTEGER DEFAULT 0,relevant INTEGER DEFAULT 0,pending INTEGER DEFAULT 0,interviews INTEGER DEFAULT 0,duplicates INTEGER DEFAULT 0,filtered INTEGER DEFAULT 0,errors INTEGER DEFAULT 0,oldest TEXT,newest TEXT,error TEXT,created_at TEXT NOT NULL,finished_at TEXT);
    CREATE TABLE IF NOT EXISTS mail_incremental(account TEXT PRIMARY KEY,through_at TEXT NOT NULL);
  `);
  if (!db.prepare('PRAGMA table_info(reminder_rules)').all().some((column) => column.name === 'channel')) {
    db.exec("ALTER TABLE reminder_rules ADD COLUMN channel TEXT DEFAULT 'both'");
  }
  for (const type of ['interview', 'written_test', 'assessment']) db.prepare('INSERT OR IGNORE INTO reminder_rules(event_type,offset_minutes,enabled) VALUES(?,30,1)').run(type);
}
