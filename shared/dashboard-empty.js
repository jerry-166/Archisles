// 独立客户端基础表快照。只在首次启动没有任何来源时初始化。
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, linkSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { initializeSchema } from '../plugins/mail-workflow/schema.js';
import { createMailStore } from '../domain/server/mailStore.js';
import { ensureRecruitmentSchema } from './recruitment-store.js';

export function createEmptyDashboard(file) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID();
  try {
    const db = new DatabaseSync(temp);
    try {
      db.exec(`
CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  status TEXT DEFAULT 'applying',
  first_contact_at TEXT,
  latest_stage TEXT,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT UNIQUE,
  company TEXT NOT NULL,
  position TEXT,
  event_type TEXT NOT NULL,
  start_time TEXT,
  end_time TEXT,
  location TEXT,
  format TEXT,
  status TEXT DEFAULT 'pending',
  hr_name TEXT,
  hr_phone TEXT,
  source_url TEXT,
  raw_snippet TEXT,
  advice TEXT,
  reminded_offsets TEXT,
  company_id INTEGER,
  user_overridden INTEGER DEFAULT 0,  -- 状态被手动改过（防 reminder 自动流转回刷）
  time_overridden INTEGER DEFAULT 0,  -- 时间被手动改过（防 importer 重导入覆盖）
  time_verified INTEGER DEFAULT 0,    -- 用户确认过时间正确（手动改时间时也置 1）
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY (company_id) REFERENCES companies(id)
);
CREATE INDEX IF NOT EXISTS idx_events_start ON events(start_time);
CREATE INDEX IF NOT EXISTS idx_events_status ON events(status);
CREATE INDEX IF NOT EXISTS idx_events_company ON events(company_id);

CREATE TABLE IF NOT EXISTS reminder_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT,
  offset_minutes INTEGER,
  enabled INTEGER DEFAULT 1,
  UNIQUE(event_type, offset_minutes)
);

CREATE TABLE IF NOT EXISTS reminders_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER,
  offset_minutes INTEGER,
  channel TEXT,
  sent_at TEXT,
  UNIQUE(event_id, offset_minutes, channel)
);

CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT
);

-- 每日手账:一天的元信息(备注,如 "教师节"、"郝柏兰")
CREATE TABLE IF NOT EXISTS daily_days (
  entry_date TEXT PRIMARY KEY,     -- YYYY-MM-DD
  note TEXT,
  updated_at TEXT
);

-- 每日手账:单条记录(一天 N 条,每条独立一张"便签")
CREATE TABLE IF NOT EXISTS daily_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_date TEXT NOT NULL,        -- 所属日期 YYYY-MM-DD
  content TEXT NOT NULL,           -- 条目内容
  sort_order INTEGER DEFAULT 0,    -- 同一天内的顺序
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_daily_entries_date ON daily_entries(entry_date);

-- 每周手账:周维度的一句话总结(week_key = 该周周一日期 YYYY-MM-DD,周一定为一周开始)
CREATE TABLE IF NOT EXISTS weekly_notes (
  week_key TEXT PRIMARY KEY,
  note TEXT,
  updated_at TEXT
);

-- Top Todo: 系列性重点事项(总览"总共该干什么")
CREATE TABLE IF NOT EXISTS top_todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,                -- 事项名(从便签升级时可在弹窗改名,默认取便签内容)
  priority TEXT NOT NULL DEFAULT 'P1',  -- P0|P1|P2,P0 最高
  status TEXT DEFAULT 'active',      -- active|done(done 沉底折叠;废弃直接删除)
  done_at TEXT,                      -- 置为 done 的时间(重开清空;done 组按此倒序)
  sort_order INTEGER DEFAULT 0,      -- 同优先级组内手动排序
  source_daily_entry_id INTEGER,     -- 从哪张便签升级来(可空;仅防重复升级,不做外键——便签随时可删)
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_top_todos_order ON top_todos(status, priority, sort_order);

-- Top Todo 子条目:该事项下"做了什么/要做什么"(1 对多,纯手动,与手账无联动)
CREATE TABLE IF NOT EXISTS top_todo_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  todo_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  done INTEGER DEFAULT 0,            -- 0|1 勾选态
  done_at TEXT,                      -- 勾选完成的时间(取消勾选清空)
  created_at TEXT,
  updated_at TEXT,
  FOREIGN KEY (todo_id) REFERENCES top_todos(id) ON DELETE CASCADE  -- 删主事项连带删子条目
);
CREATE INDEX IF NOT EXISTS idx_top_todo_items_todo ON top_todo_items(todo_id);

CREATE TABLE IF NOT EXISTS job_postings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT UNIQUE,          -- 微信消息 serverIdStr，去重键
  company TEXT NOT NULL,
  position TEXT,                   -- 岗位方向
  degree_min TEXT,                 -- unlimited|associate|bachelor|master|phd（AI 抽取）
  major_requirement TEXT,          -- 原文专业要求
  major_match INTEGER,             -- 0/1 白名单命中
  info_session_time TEXT,          -- 宣讲会时间 ISO8601（可空）
  location TEXT,
  apply_url TEXT,                  -- 投递/详情链接
  raw_snippet TEXT,
  image_url TEXT,                  -- 图片海报原图链接（image_only 时）
  filter_status TEXT,              -- kept|filtered_degree|filtered_major|not_recruitment|image_only
  filter_reason TEXT,
  status TEXT DEFAULT 'pending',   -- pending|interested|applied|ignored（手动标记）
  user_overridden INTEGER DEFAULT 0, -- 手动捞回后 refilter 跳过
  msg_time TEXT,                   -- 消息原始时间
  sender TEXT,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_postings_filter ON job_postings(filter_status);
CREATE INDEX IF NOT EXISTS idx_postings_status ON job_postings(status);

-- sma-wiki 校招汇总站数据（第三管道）：与 job_postings 分表——字段集不同
-- （industry/batch vs degree_min/major）、量级差 20 倍，且无学历/专业过滤概念；
-- 状态机复用同一套四态，status 只由用户操作改，同步永不覆盖
CREATE TABLE IF NOT EXISTS sma_postings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rid TEXT UNIQUE,                -- 去重键 sha256(company|batch|positions|location) 前 16 位
  full_date TEXT,                 -- 站点记录日期 YYYY-MM-DD（时间锚点）
  company TEXT NOT NULL,
  batch TEXT,                     -- 27届秋招/26春招/日常实习 等 13 种
  industry TEXT,                  -- 互联网/科技/金融 等 14 种
  nature TEXT,                    -- 民营/国有/外资/央企
  location TEXT,
  positions TEXT,                 -- 逗号分隔多岗位
  update_tag TEXT,                -- 站点 updateDate 原值：日期"10.14"或推广标记"超多hc/人气口碑"
  source_link TEXT,               -- 信息来源链接
  app_link TEXT,                  -- 网申直达链接
  evaluation TEXT,                -- 公司简介
  is_key INTEGER DEFAULT 0,
  status TEXT DEFAULT 'pending',  -- pending|interested|applied|ignored（个人投递状态管理）
  first_seen_at TEXT,             -- 本地首次见到时间（"本次同步新增"筛选依据）
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sma_status ON sma_postings(status);
CREATE INDEX IF NOT EXISTS idx_sma_batch ON sma_postings(batch);
CREATE INDEX IF NOT EXISTS idx_sma_full_date ON sma_postings(full_date);

-- 庆祝插件：上传的素材文件（文件落盘，库里只记 id / 相对路径 / 校验值）
CREATE TABLE IF NOT EXISTS celebration_assets (
  id TEXT PRIMARY KEY,            -- 'asset_' + sha256 前 12 位，重复上传幂等
  name TEXT NOT NULL,             -- 原始文件名，仅用于展示
  mime TEXT NOT NULL,             -- image/png | image/webp
  rel_path TEXT NOT NULL,         -- 相对 data/celebration/assets/
  bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT
);

-- 庆祝插件：效果条目（内置 6 种 + L0/L1/L2 用户添加，共用一张注册表）
CREATE TABLE IF NOT EXISTS celebration_effects (
  id TEXT PRIMARY KEY,            -- builtin.* | user.* | file.*
  name TEXT NOT NULL,
  kind TEXT NOT NULL,             -- builtin | template | file
  template_key TEXT,              -- kind=template 时指向内置模板，如 B2
  source_ref TEXT,                -- asset:<id> | file:<相对路径> | null
  params TEXT DEFAULT '{}',       -- JSON 字符串：duration / intensity / asset_id ...
  origin TEXT NOT NULL DEFAULT 'user',  -- builtin | user（builtin 不可删）
  enabled INTEGER DEFAULT 1,
  level TEXT NOT NULL DEFAULT 'module', -- item | full | module | both
  sort_order INTEGER DEFAULT 0,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_celebration_effects_enabled ON celebration_effects(enabled, level);
`);
      initializeSchema(db);
      createMailStore({ db });
      ensureRecruitmentSchema(db);
    } finally { db.close(); }
    linkSync(temp, file);
  } finally { try { unlinkSync(temp); } catch {} }
}
