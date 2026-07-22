// Карта кода как нейропамять: SELF_MAP.md режется на разделы-«нейроны», и в промпт
// задачи «о себе» идёт НЕ весь атлас (~48k), а быстрый указатель + разделы, релевантные
// запросу. Скоринг ЛЕКСИЧЕСКИЙ и синхронный (пути/термины карты плотные — совпадение
// слов работает; модель не нужна, buildTaskPrompt остаётся sync). Нет уверенного
// совпадения → фолбэк на полную карту (fail-open: лучше толстый промпт, чем слепой).
import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "../config.js";

const RECALL_MAX_CHARS = 14_000; // выжимка ≈ 3-4x меньше полной карты
const SCORE_FLOOR = 3;           // суммарный счёт, ниже которого раздел «не про это»

let _cache = null; // { raw, chunks } — пересобирается при изменении файла

function readMap() {
  try { return fs.readFileSync(path.join(CONFIG.selfDir, "SELF_MAP.md"), "utf8"); } catch { return ""; }
}

/**
 * Разрезать карту на разделы: верхние `## N.`, внутри — модульные записи `**\`src/...\`**`
 * и подразделы `###`. Возвращает [{heading, text}] в порядке файла.
 */
export function parseSelfMapChunks(raw) {
  const lines = String(raw || "").split("\n");
  const chunks = [];
  let heading = "(шапка карты)";
  let buf = [];
  const flush = () => {
    const text = buf.join("\n").trim();
    if (text) chunks.push({ heading, text });
    buf = [];
  };
  for (const line of lines) {
    if (/^## /.test(line) || /^### /.test(line) || /^\*\*`/.test(line)) {
      flush();
      heading = line.replace(/^#+\s*/, "").replace(/\*\*/g, "").slice(0, 120);
    }
    buf.push(line);
  }
  flush();
  return chunks;
}

function tokens(text) {
  return String(text || "").toLowerCase().split(/[^a-zа-яё0-9_.-]+/i).filter((t) => t.length > 2);
}

function scoreChunk(chunk, queryTokens) {
  const head = chunk.heading.toLowerCase();
  const body = chunk.text.toLowerCase();
  let score = 0;
  for (const t of queryTokens) {
    if (head.includes(t)) score += 3;      // попадание в заголовок раздела — сильный сигнал
    else if (body.includes(t)) score += 1;
  }
  return score;
}

function chunksFor(raw) {
  if (_cache && _cache.raw === raw) return _cache.chunks;
  _cache = { raw, chunks: parseSelfMapChunks(raw) };
  return _cache.chunks;
}

/**
 * Выжимка карты под запрос: быстрый указатель (§1) ВСЕГДА + релевантные разделы по счёту.
 * Возвращает null, если запрос пустой или ни один раздел не набрал порога — зови полную карту.
 */
export function selfMapRecall(query, { maxChars = RECALL_MAX_CHARS } = {}) {
  const raw = readMap();
  if (!raw) return null;
  const qt = [...new Set(tokens(query))];
  if (!qt.length) return null;
  const chunks = chunksFor(raw);
  const pointer = chunks.find((c) => /^1\./.test(c.heading) || /Быстрый указатель/i.test(c.heading));
  const scored = chunks
    .filter((c) => c !== pointer)
    .map((c) => ({ c, score: scoreChunk(c, qt) }))
    .filter((s) => s.score >= SCORE_FLOOR)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return null;
  const parts = [];
  let used = 0;
  if (pointer) { parts.push(pointer.text); used += pointer.text.length; }
  let taken = 0;
  for (const s of scored) {
    if (used + s.c.text.length > maxChars) continue;
    parts.push(s.c.text);
    used += s.c.text.length;
    taken += 1;
  }
  if (!taken) return null; // указатель без единого раздела — бесполезен, лучше полная карта
  return {
    text: parts.join("\n\n"),
    sections: taken,
    total: chunks.length,
    note: `ВЫЖИМКА карты под задачу: быстрый указатель + ${taken} релевантных разделов из ${chunks.length}. Нужен раздел, которого тут нет — прочитай полный SELF_MAP.md в корне.`,
  };
}
