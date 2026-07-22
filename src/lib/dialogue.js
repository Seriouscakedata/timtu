// Журнал диалога — контекст беседы Тимту с владельцем.
// Порт идеи dialogue.js ТИМа: окно последних ходов с бюджетом символов.
import { db } from "./db.js";

export function logTurn(chatId, role, text, taskId = null) {
  db.prepare("INSERT INTO dialogue(chat_id, role, text, task_id) VALUES(?,?,?,?)")
    .run(String(chatId), role, String(text).slice(0, 6000), taskId);
}

/**
 * Окно диалога для промптов: последние ходы, суммарно ≤ maxChars.
 * Возвращает готовый текстовый блок (старые → новые).
 */
export function dialogueWindow(chatId, { maxTurns = 24, maxChars = 6000 } = {}) {
  const rows = db.prepare(
    "SELECT role, text, task_id, created_at FROM dialogue WHERE chat_id = ? ORDER BY id DESC LIMIT ?"
  ).all(String(chatId), maxTurns);
  const lines = [];
  let total = 0;
  for (const row of rows) { // новые → старые; набираем бюджет
    const who = row.role === "owner" ? "Владелец" : "Тимту";
    const tag = row.task_id ? ` [задача #${row.task_id}]` : "";
    const line = `${who}${tag}: ${row.text.slice(0, 800)}`;
    if (total + line.length > maxChars) break;
    total += line.length;
    lines.push(line);
  }
  return lines.reverse().join("\n");
}

// ── Выжимка старой части беседы (идея владельца: 12 сырых + [13–50] + [51–100]) ──
// Экономика: пересчёт лёгкой моделью В ФОНЕ раз в DIGEST_EVERY реплик; в промпты
// подмешивается из кэша мгновенно. Ответы владельцу не замедляются никогда.
import { codexStructured } from "../engines/codex.js";
import { CONFIG } from "./config.js";

const DIGEST_EVERY = 10;   // новых реплик до пересчёта
const RAW_KEEP = 12;       // столько свежих реплик идёт сырыми (выжимка — старше)

const DIGEST_SCHEMA = {
  type: "object",
  properties: {
    mid_summary: { type: "string", description: "Выжимка фрагмента А (реплики 13–50): только факты, решения, имена, файлы, договорённости. ≤1000 символов. Пусто, если фрагмента нет." },
    old_summary: { type: "string", description: "Выжимка фрагмента Б (реплики 51–100): то же. ≤1000 символов. Пусто, если фрагмента нет." },
  },
  required: ["mid_summary", "old_summary"],
  additionalProperties: false,
};

function bandText(rows) {
  return rows.map((r) => `${r.role === "owner" ? "Владелец" : "Тимту"}${r.task_id ? ` [задача #${r.task_id}]` : ""}: ${String(r.text).slice(0, 500)}`)
    .reverse().join("\n");
}

/** Готовый блок выжимки для промптов — мгновенно, из кэша. Пусто, если беседа короткая. */
export function dialogueDigestBlock(chatId) {
  const row = db.prepare("SELECT mid_text, old_text FROM dialogue_digest WHERE chat_id=?").get(String(chatId));
  if (!row || (!row.mid_text && !row.old_text)) return "";
  const parts = [];
  if (row.mid_text) parts.push(`[недавняя часть беседы, сжато] ${row.mid_text}`);
  if (row.old_text) parts.push(`[более ранняя часть, сжато] ${row.old_text}`);
  return `\n=== РАНЕЕ В БЕСЕДЕ (выжимка; свежие реплики — выше в диалоге) ===\n${parts.join("\n")}\n`;
}

/**
 * Фоновый пересчёт выжимки (лёгкая модель, ~2-4с). Троттлинг: не чаще, чем раз в
 * DIGEST_EVERY новых реплик. Вызывать fire-and-forget после ответа владельцу.
 */
export async function maybeUpdateDialogueDigest(chatId) {
  const id = String(chatId);
  const cached = db.prepare("SELECT last_id FROM dialogue_digest WHERE chat_id=?").get(id);
  const fresh = cached
    ? db.prepare("SELECT COUNT(*) c FROM dialogue WHERE chat_id=? AND id>?").get(id, cached.last_id).c
    : Infinity;
  if (fresh < DIGEST_EVERY) return { skipped: "recent" };
  const rows = db.prepare("SELECT id, role, text, task_id FROM dialogue WHERE chat_id=? ORDER BY id DESC LIMIT 100").all(id);
  const mid = rows.slice(RAW_KEEP, 50);
  const old = rows.slice(50, 100);
  if (!mid.length) return { skipped: "short" }; // беседа короче 13 реплик — выжимка не нужна
  const maxId = rows[0].id;
  const light = CONFIG.models.light;
  const out = await codexStructured({
    prompt: `Сожми старую часть беседы владельца с ассистентом Тимту в ДВЕ выжимки (для контекста будущих ответов). Сохраняй ТОЛЬКО полезное: факты, решения, договорённости, темы, имена, пути файлов, незакрытые вопросы. Без воды и пересказа приветствий. Каждая выжимка ≤1000 символов.\n\n=== ФРАГМЕНТ А (реплики 13–50, новее) ===\n${bandText(mid)}\n\n=== ФРАГМЕНТ Б (реплики 51–100, старше) ===\n${old.length ? bandText(old) : "(пусто)"}`,
    schema: DIGEST_SCHEMA, model: light.model, effort: light.effort, timeoutMs: 120_000,
  });
  db.prepare(`INSERT INTO dialogue_digest(chat_id, mid_text, old_text, last_id, updated_at)
    VALUES(?,?,?,?,datetime('now'))
    ON CONFLICT(chat_id) DO UPDATE SET mid_text=excluded.mid_text, old_text=excluded.old_text, last_id=excluded.last_id, updated_at=datetime('now')`)
    .run(id, String(out.mid_summary || "").slice(0, 1200), String(out.old_summary || "").slice(0, 1200), maxId);
  return { updated: true, midChars: (out.mid_summary || "").length, oldChars: (out.old_summary || "").length };
}
