// Сборка контекста памяти для промпта — порт context.js/context-policy ТИМа (упрощённый).
// Режимы none/focused/deep задают бюджет символов и число нейронов. Каждая строка несёт причину.
import { db } from "../db.js";
import { searchMemory } from "./search.js";
import { embedQuery, loadVectors, cosine } from "./embeddings.js";
import { findNote } from "./index-db.js";
import { fileHash } from "./serialize.js";

// Квоты по режиму: {facts — число нейронов, maxChars — бюджет блока, details — грузить ли детали}.
const POLICY = {
  none: { facts: 0, maxChars: 0, details: false },
  focused: { facts: 4, maxChars: 1600, details: false },
  deep: { facts: 8, maxChars: 3200, details: true },
};

// Абсолютный порог «реального совпадения» для режима strict (всегда-тихая-сверка на каждое сообщение).
// Откалибровано на реальных нейронах 2026-07-17: попадания sem 0.854–0.882 / lex 8–35; шум sem ≤0.81 / lex ~0.
// Подмешиваем ТОЛЬКО при sem≥0.84 ИЛИ lex≥8 — иначе «наименее нерелевантное» лезло бы в каждый ответ.
const STRICT_SEM_FLOOR = 0.84;
const STRICT_LEX_FLOOR = 8;
const SEM_DELTA = 0.035; // относительный порог топ-кластера (нестрогий режим: явный /memory, deep-recall)

export const DISABLED_CONTEXT = { text: "", used: [], mode: "none" };

/** Отрендерить один нейрон в строку контекста (summary; в deep — детали, файлы, связи). */
function renderNote(row, { details = false } = {}) {
  let line = `• [${row.kind}] ${row.title}: ${row.summary || ""}`;
  if (details) {
    const note = findNote(row.id);
    const approved = (note?.meta?.details || []).filter((d) => !["rejected", "superseded"].includes(d.status)).slice(0, 5);
    for (const d of approved) line += `\n    – ${d.category ? d.category + ": " : ""}${d.text}${d.importance === "core" ? " [ключевое]" : ""}`;
    // Файлы-артефакты нейрона (актуальный помечен) — «где лежит результат».
    // Ленивая свежесть: если файл на диске изменился с момента записи — предупреждаем.
    const ev = (note?.meta?.evidence || []).slice(0, 4);
    for (const e of ev) {
      const cur = e.content_sha256 ? fileHash(e.file) : null;
      const changed = e.content_sha256 && cur && cur !== e.content_sha256;
      const mark = e.current === false ? " (устаревшая версия)" : changed ? " (⚠ файл изменён на диске — проверь актуальность)" : " (актуальный)";
      line += `\n    – файл: ${e.file}${mark}${e.note ? ` — ${e.note}` : ""}`;
    }
    // Связи-зависимости: модель должна видеть, с чем нейрон связан.
    const rels = (note?.meta?.relations || []).filter((r) => r.type !== "belongs-to").slice(0, 4);
    for (const r of rels) { const t = findNote(r.target); line += `\n    – связь [${r.type}] → ${t?.meta?.title || r.target}`; }
  }
  return line;
}

/**
 * Собрать блок памяти для промпта.
 * @returns {{ text, used, mode }} — text вставляется в промпт; used — что подтянулось (для телеметрии).
 */
export async function buildContext({ mode = "none", query = "", project = null, strict = false } = {}) {
  const policy = POLICY[mode] || POLICY.none;
  if (!policy.facts || !String(query || "").trim()) return { ...DISABLED_CONTEXT, mode, top: 0 };

  const queryVector = await embedQuery(query);
  const raw = searchMemory(query, { project, limit: Math.max(policy.facts, 8), queryVector });
  const top = raw.length ? Math.max(...raw.map((r) => r.semantic)) : 0;
  if (!raw.length) return { text: "", used: [], mode, top };

  let rows;
  if (strict) {
    // Абсолютный порог: подмешиваем ТОЛЬКО реальные совпадения (для всегда-тихой-сверки).
    rows = raw.filter((r) => r.semantic >= STRICT_SEM_FLOOR || r.lexical >= STRICT_LEX_FLOOR).slice(0, policy.facts);
  } else {
    // Относительный порог топ-кластера (для явного /memory и deep-recall — инклюзивнее).
    // Граф-соседи (reason=graph:*) не имеют своих баллов — их не режем порогом.
    rows = raw.filter((r) => String(r.reason || "").startsWith("graph:") || r.semantic >= top - SEM_DELTA || r.lexical >= 4).slice(0, policy.facts);
  }
  if (!rows.length) return { text: "", used: [], mode, top };

  const lines = [];
  let total = 0;
  for (const row of rows) {
    const line = renderNote(row, { details: policy.details });
    if (total + line.length > policy.maxChars) break;
    total += line.length;
    lines.push({ line, id: row.id, reason: row.reason, score: row.score });
  }
  if (!lines.length) return { text: "", used: [], mode, top };

  // Ассоциативный тайбрейкер (политика шума): МАКСИМУМ 1 сосед за реплику, только через
  // общий L2 (не голую сферу) с уже найденным нейроном, сам близок к запросу (≥0.78),
  // weak/diluted исключены, обязательная трасса «через <подтему>».
  const assocNeighbor = pickAssocNeighbor(lines.map((l) => l.id), queryVector);
  if (assocNeighbor && total + assocNeighbor.line.length <= policy.maxChars + 400) {
    lines.push(assocNeighbor);
    db.prepare("INSERT INTO assoc_usage(tag_id, metric) VALUES(?, 'pulled')").run(assocNeighbor.tagId);
  }

  const text = `Из памяти (релевантное к «${query.slice(0, 60)}»):\n${lines.map((l) => l.line).join("\n")}`;
  return { text, used: lines.map((l) => ({ id: l.id, reason: l.reason })), mode, top };
}

/** ≤1 условный сосед по кругу L2. Возвращает {line,id,reason,tagId} или null. */
function pickAssocNeighbor(foundIds, queryVector) {
  if (!queryVector || !foundIds.length) return null;
  try {
    const found = new Set(foundIds);
    // L2-круги найденных нейронов (active-привязки, круг не diluted/archived)
    const tags = db.prepare(`SELECT DISTINCT b.tag_id FROM assoc_bindings b
      JOIN assoc_tags t ON t.id = b.tag_id
      WHERE b.neuron_id IN (${foundIds.map(() => "?").join(",")})
        AND b.status='active' AND t.level=2 AND t.status='active'`).all(...foundIds);
    let best = null;
    for (const { tag_id } of tags) {
      const members = db.prepare(`SELECT b.neuron_id FROM assoc_bindings b
        JOIN neurons n ON n.id=b.neuron_id
        WHERE b.tag_id=? AND b.status='active' AND n.status='active' LIMIT 30`).all(tag_id);
      for (const m of members) {
        if (found.has(m.neuron_id)) continue;
        const v = loadVectors().get(m.neuron_id);
        if (!v?.vec) continue;
        const sim = cosine(queryVector, v.vec);
        if (sim >= 0.78 && (!best || sim > best.sim)) best = { id: m.neuron_id, tagId: tag_id, sim };
      }
    }
    if (!best) return null;
    const note = findNote(best.id);
    const tagName = db.prepare("SELECT name FROM assoc_tags WHERE id=?").get(best.tagId)?.name || best.tagId;
    if (!note) return null;
    return {
      id: best.id, tagId: best.tagId, reason: `assoc:${tagName}`,
      line: `• [${note.meta.kind}] ${note.meta.title}: ${note.meta.summary || ""} (связан через «${tagName}»)`,
    };
  } catch { return null; }
}
