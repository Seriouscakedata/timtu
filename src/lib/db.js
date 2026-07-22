// SQLite-состояние Тимту (node:sqlite, WAL). Markdown/файлы — канон результатов, БД — операционка.
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { CONFIG } from "./config.js";

export const db = new DatabaseSync(path.join(CONFIG.dataDir, "timtu.sqlite"));
db.exec("PRAGMA journal_mode = WAL;");

db.exec(`
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', -- queued|awaiting_approval|running|succeeded|failed|cancelled|interrupted
  tier TEXT,
  engine TEXT,
  model TEXT,
  effort TEXT,
  chat_id TEXT NOT NULL,
  message_id INTEGER,
  update_id INTEGER UNIQUE,
  session_id TEXT,
  status_message_id INTEGER,
  workspace TEXT,
  rounds INTEGER DEFAULT 0,
  result_summary TEXT,
  error TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  task_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending', -- pending|approved|rejected
  risk TEXT,
  reason TEXT,
  summary TEXT,
  context_json TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  resolved_at TEXT
);
CREATE TABLE IF NOT EXISTS deliveries (
  chat_id TEXT NOT NULL,
  delivery_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending|succeeded|failed
  telegram_message_id INTEGER,
  attempts INTEGER DEFAULT 0,
  error TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  delivered_at TEXT,
  PRIMARY KEY (chat_id, delivery_key)
);
-- Артефакты: файлы, созданные задачами или присланные владельцем, с АБСОЛЮТНЫМИ путями.
-- «Хранилище файлов» Тимту: следующая задача видит, где лежит последняя картинка/документ.
CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  task_id INTEGER,
  abs_path TEXT NOT NULL,
  kind TEXT,               -- image | document | code | other
  note TEXT,               -- краткая подпись (что это)
  superseded_by INTEGER,   -- id артефакта, заменившего этот (актуальный = superseded_by IS NULL)
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_artifacts_chat ON artifacts(chat_id, created_at);
-- Правки владельца к АКТИВНОЙ задаче («на лету»): critical = остановить прогон и
-- продолжить сессию с правкой; soft = применить после текущего прогона, до доставки.
CREATE TABLE IF NOT EXISTS task_amendments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  urgency TEXT NOT NULL DEFAULT 'soft', -- critical | soft
  status TEXT NOT NULL DEFAULT 'pending', -- pending | applied
  created_at TEXT DEFAULT (datetime('now')),
  applied_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_amend_task ON task_amendments(task_id, status);
-- Кэш выжимки старой части беседы (реплики 13–50 и 51–100): считается лёгкой
-- моделью В ФОНЕ раз в ~10 реплик, подмешивается в промпты мгновенно из кэша.
CREATE TABLE IF NOT EXISTS dialogue_digest (
  chat_id TEXT PRIMARY KEY,
  mid_text TEXT,   -- выжимка реплик 13–50 (≤1000 симв.)
  old_text TEXT,   -- выжимка реплик 51–100 (≤1000 симв.)
  last_id INTEGER, -- id последней реплики на момент пересчёта (троттлинг)
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER,
  kind TEXT NOT NULL,
  payload TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS dialogue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  role TEXT NOT NULL, -- owner | timtu
  text TEXT NOT NULL,
  task_id INTEGER,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS projects (
  slug TEXT PRIMARY KEY,
  title TEXT,
  path TEXT NOT NULL,
  task_count INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- ── Нейронная память ──
-- Индекс нейронов (быстрый lookup; канон — .md на диске, отсюда rebuildIndex).
CREATE TABLE IF NOT EXISTS neurons (
  id TEXT PRIMARY KEY,
  project TEXT,
  kind TEXT,
  domain TEXT,
  status TEXT,
  authority TEXT,
  title TEXT,
  summary TEXT,
  aliases_json TEXT,
  updated_at TEXT,
  last_discussed_at TEXT,
  revision INTEGER,
  content_hash TEXT,
  path TEXT,
  preview TEXT
);
CREATE INDEX IF NOT EXISTS idx_neurons_project ON neurons(project);
CREATE INDEX IF NOT EXISTS idx_neurons_status ON neurons(status);
-- Идемпотентность: событие применяется к нейрону ровно раз.
CREATE TABLE IF NOT EXISTS neuron_events_applied (
  note_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  PRIMARY KEY (note_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_nea_event ON neuron_events_applied(event_id);
-- Append-only история ревизий (иммутабельно, previous_hash-цепочка).
CREATE TABLE IF NOT EXISTS neuron_revisions (
  note_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  operation TEXT,
  recorded_at TEXT,
  event_id TEXT,
  change_summary TEXT,
  previous_hash TEXT,
  snapshot_json TEXT,
  PRIMARY KEY (note_id, revision)
);
-- Конвейер событий (замена rename-очереди ТИМа; краш-безопасно через SQL-транзакции).
CREATE TABLE IF NOT EXISTS memory_events (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending|processing|completed|failed
  payload_json TEXT,
  error TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  processed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mem_events_status ON memory_events(status);
-- Очередь ревизий proposed→active.
CREATE TABLE IF NOT EXISTS review_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL,
  note_revision INTEGER,
  status TEXT NOT NULL DEFAULT 'queued', -- queued|running|done|failed
  priority INTEGER DEFAULT 0,
  attempts INTEGER DEFAULT 0,
  available_at TEXT DEFAULT (datetime('now')),
  decision_json TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_review_status ON review_jobs(status);
-- История правил ответа (для отката).
CREATE TABLE IF NOT EXISTS style_history (
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT DEFAULT (datetime('now')),
  reason TEXT,
  by TEXT,
  content TEXT
);
-- Недоставленные критичные уведомления (провал задачи и т.п.): ретрай при старте и каждым sweep.
CREATE TABLE IF NOT EXISTS pending_notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT NOT NULL,
  text TEXT NOT NULL,
  keyboard_json TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  delivered_at TEXT
);
-- История личности (identity.md компилируется из нейронов kind='self'; снимки для отката).
CREATE TABLE IF NOT EXISTS identity_history (
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT DEFAULT (datetime('now')),
  reason TEXT,
  by TEXT,
  content TEXT
);
-- ── Ассоциации: контролируемый словарь сфер (L1) и подтем (L2) ──
-- Стабильные id (t_*): переименование = UPDATE name, слияние = запись в assoc_aliases.
CREATE TABLE IF NOT EXISTS assoc_tags (
  id TEXT PRIMARY KEY,           -- t_<slug>, неизменяемый
  name TEXT NOT NULL,
  description TEXT,
  level INTEGER NOT NULL,        -- 1 | 2
  parent_id TEXT,                -- для L2 → id родителя L1
  status TEXT NOT NULL DEFAULT 'active', -- provisional|active|diluted|archived
  embedding_json TEXT,           -- вектор "имя: описание" (для склейки синонимов)
  embedding_model TEXT,
  centroid_json TEXT,            -- центроид векторов нейронов-членов (кросс-чек привязок)
  members INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  promoted_at TEXT
);
CREATE TABLE IF NOT EXISTS assoc_aliases (
  old_id TEXT PRIMARY KEY,       -- слитый/переименованный тег → канонический
  new_id TEXT NOT NULL,
  reason TEXT,
  at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS assoc_bindings (
  neuron_id TEXT NOT NULL,
  tag_id TEXT NOT NULL,
  confidence REAL,
  status TEXT NOT NULL DEFAULT 'active', -- active|weak|stale
  reason TEXT,
  taxonomy_version INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT,
  PRIMARY KEY (neuron_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_assoc_bind_tag ON assoc_bindings(tag_id);
-- Очередь разметки (как classification-jobs ТИМа): нейрон размечается асинхронно.
CREATE TABLE IF NOT EXISTS assoc_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  neuron_id TEXT NOT NULL,
  neuron_revision INTEGER,
  taxonomy_version INTEGER,
  status TEXT NOT NULL DEFAULT 'pending', -- pending|running|completed|failed|superseded
  attempts INTEGER DEFAULT 0,
  error TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  processed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_assoc_jobs_status ON assoc_jobs(status);
-- Метрики пользы кругов: pulled (подтянут в контекст), browse (открыт в браузинге).
CREATE TABLE IF NOT EXISTS assoc_usage (
  tag_id TEXT NOT NULL,
  metric TEXT NOT NULL, -- pulled | browse
  at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_assoc_usage ON assoc_usage(tag_id, metric);
-- Кандидаты в НАВЫКИ (ферма): из повторяющихся уроков или слов владельца.
-- В ядро (writeSkill) — ТОЛЬКО после approve владельца (пломба approvalId).
CREATE TABLE IF NOT EXISTS skill_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  trigger TEXT,
  aliases_json TEXT,
  canon_json TEXT,               -- [{category, text}]
  source TEXT,                   -- lessons | owner
  source_note TEXT,              -- из чего родился (уроки/фраза владельца)
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  created_at TEXT DEFAULT (datetime('now')),
  decided_at TEXT
);
-- Журнал операций таксономии (создание/слияние/промоция) — идемпотентность и аудит.
CREATE TABLE IF NOT EXISTS assoc_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  op TEXT NOT NULL,
  payload TEXT,
  at TEXT DEFAULT (datetime('now'))
);

-- Граф связей нейронов (упрощённый набор типов).
CREATE TABLE IF NOT EXISTS neuron_relations (
  note_id TEXT NOT NULL,
  target TEXT NOT NULL,
  type TEXT NOT NULL, -- belongs-to | derived-from | supersedes
  confidence REAL DEFAULT 1,
  source_event TEXT,
  PRIMARY KEY (note_id, target, type)
);
CREATE INDEX IF NOT EXISTS idx_relations_target ON neuron_relations(target);
`);

// Миграции существующих БД (node:sqlite без IF NOT EXISTS для колонок)
for (const col of [
  "ALTER TABLE tasks ADD COLUMN clarify_questions TEXT",
  "ALTER TABLE tasks ADD COLUMN needs_grill INTEGER DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN research INTEGER DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN grill_rounds INTEGER DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN pending_answer TEXT",
  "ALTER TABLE tasks ADD COLUMN project_slug TEXT",
  "ALTER TABLE tasks ADD COLUMN self_edit INTEGER DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN target_path TEXT",
  "ALTER TABLE tasks ADD COLUMN memory_mode TEXT",
  "ALTER TABLE tasks ADD COLUMN memory_query TEXT",
  "ALTER TABLE tasks ADD COLUMN started_at TEXT",
  "ALTER TABLE tasks ADD COLUMN finished_at TEXT",
  "ALTER TABLE tasks ADD COLUMN duration_ms INTEGER",
  "ALTER TABLE tasks ADD COLUMN tokens_input INTEGER",
  "ALTER TABLE tasks ADD COLUMN tokens_output INTEGER",
  "ALTER TABLE tasks ADD COLUMN tokens_total INTEGER",
  "ALTER TABLE tasks ADD COLUMN steps_count INTEGER DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN about_self INTEGER DEFAULT 0",
  "ALTER TABLE tasks ADD COLUMN self_focus TEXT",
]) { try { db.exec(col); } catch { /* уже есть */ } }

export function metaGet(key) {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row ? row.value : null;
}

export function metaSet(key, value) {
  db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
}

const ARTIFACT_KIND = { ".png": "image", ".jpg": "image", ".jpeg": "image", ".webp": "image", ".gif": "image", ".svg": "image",
  ".pdf": "document", ".docx": "document", ".pptx": "document", ".xlsx": "document", ".md": "document", ".txt": "document", ".html": "document",
  ".js": "code", ".mjs": "code", ".ts": "code", ".py": "code", ".ps1": "code", ".json": "code" };

/** Записать артефакт (абсолютный путь). Прежние артефакты с тем же basename в этом чате помечаются устаревшими. */
/** Правка владельца к активной задаче. */
export function addAmendment(taskId, text, urgency = "soft") {
  db.prepare("INSERT INTO task_amendments(task_id, text, urgency) VALUES(?,?,?)")
    .run(taskId, String(text).slice(0, 2000), urgency === "critical" ? "critical" : "soft");
}
export function pendingAmendments(taskId) {
  return db.prepare("SELECT * FROM task_amendments WHERE task_id=? AND status='pending' ORDER BY id").all(taskId);
}
/** Забрать все pending-правки задачи (пометив applied) — для вливания в прогон. */
export function drainAmendments(taskId) {
  const rows = pendingAmendments(taskId);
  if (rows.length) db.prepare("UPDATE task_amendments SET status='applied', applied_at=datetime('now') WHERE task_id=? AND status='pending'").run(taskId);
  return rows;
}

export function recordArtifact({ chatId, taskId = null, absPath, note = null }) {
  const ext = String(absPath).slice(String(absPath).lastIndexOf(".")).toLowerCase();
  const kind = ARTIFACT_KIND[ext] || "other";
  const base = absPath.replace(/\\/g, "/").split("/").pop();
  const result = db.prepare("INSERT INTO artifacts(chat_id, task_id, abs_path, kind, note) VALUES(?,?,?,?,?)")
    .run(String(chatId), taskId, absPath, kind, note);
  // Тот же файл (имя) в новой версии → прежние записи устаревают; актуальный = superseded_by IS NULL.
  db.prepare("UPDATE artifacts SET superseded_by = ? WHERE chat_id = ? AND id != ? AND superseded_by IS NULL AND (abs_path = ? OR abs_path LIKE ? OR abs_path LIKE ?)")
    .run(result.lastInsertRowid, String(chatId), result.lastInsertRowid, absPath, `%/${base}`, `%\\${base}`);
  return result.lastInsertRowid;
}

/** Свежие артефакты чата для контекста задачи (актуальные первыми). */
export function recentArtifacts(chatId, limit = 10) {
  return db.prepare(`SELECT task_id, abs_path, kind, note, superseded_by, created_at FROM artifacts
    WHERE chat_id = ? ORDER BY (superseded_by IS NULL) DESC, id DESC LIMIT ?`).all(String(chatId), limit);
}

/** Файлы конкретной РАБОТЫ (через задачи её проекта), актуальные первыми. */
export function workFiles(slug, limit = 6) {
  return db.prepare(`SELECT a.abs_path, a.note, a.superseded_by FROM artifacts a
    JOIN tasks t ON t.id = a.task_id
    WHERE t.project_slug = ? ORDER BY (a.superseded_by IS NULL) DESC, a.id DESC LIMIT ?`).all(slug, limit);
}

export function recordEvent(taskId, kind, payload = null) {
  db.prepare("INSERT INTO events(task_id, kind, payload) VALUES(?, ?, ?)").run(
    taskId, kind, payload == null ? null : JSON.stringify(payload).slice(0, 8000));
}
