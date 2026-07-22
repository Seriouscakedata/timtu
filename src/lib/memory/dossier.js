// Досье владельца — ЕДИНЫЙ нейрон-паспорт, который «точно знает всё о владельце».
// Источник истины — атомарные нейроны (passport/preference/факты о владельце из
// диалогов); досье — их детерминированная сборка (без LLM), пересобирается фоном
// после каждого прохода куратора/ревизора. Ревизии нейрона = эволюция знания.
// В системный промпт досье НЕ инъецируется (решение владельца: промпт — про ФОРМУ
// ответов, факты о нём приходят через припоминание по релевантности; имя/обращение
// попадает в правила ответа через компилятор Ф6 из паспорта). ownerDossierBlock
// остаётся для точечных потребителей (пульт/отладка).
import { db, metaGet, metaSet } from "../db.js";
import { findNote, writeNote, updateNote } from "./store.js";

export const DOSSIER_ID = "passport.global.dossier-vladelca";

// Какие нейроны считаем «знанием о владельце».
const OWNER_KINDS = new Set(["passport", "preference"]);
const OWNER_TAG_RX = /владел|хозяин|owner/i;

function ownerRows() {
  const rows = db.prepare("SELECT id, kind, title, summary FROM neurons WHERE status='active'").all()
    .filter((r) => r.id !== DOSSIER_ID);
  return rows.filter((r) => {
    if (OWNER_KINDS.has(r.kind)) return true;
    if (!["fact", "lesson", "idea"].includes(r.kind)) return false;
    // теги живут в frontmatter — читаем канон только для кандидатов
    const tags = findNote(r.id)?.meta?.tags || [];
    return tags.some((t) => OWNER_TAG_RX.test(String(t)));
  });
}

/** Есть ли вообще знание о владельце (для правила холодного старта). */
export function hasOwnerKnowledge() {
  const d = findNote(DOSSIER_ID);
  if (d && (d.meta.details || []).length) return true;
  return ownerRows().length > 0;
}

/**
 * Пересобрать досье из атомарных нейронов. Детерминированно, без LLM, дёшево.
 * Зовётся из memorySweep. Обновляет нейрон только при реальном изменении.
 */
export function compileOwnerDossier() {
  const rows = ownerRows();
  if (!rows.length) return { skipped: "нет знаний о владельце" };
  const details = rows.map((r) => ({
    category: r.kind === "preference" ? "предпочтение" : "факт",
    text: `${r.title}${r.summary ? ` — ${r.summary}` : ""}`.slice(0, 300),
    importance: "core",
  })).slice(0, 40);
  const summary = `Досье владельца: ${rows.length} подтверждённых фактов/предпочтений (собрано из памяти).`;
  // Отпечаток желаемого состояния — в meta (store нормализует details, прямое сравнение невозможно).
  const fingerprint = JSON.stringify(details.map((d) => [d.category, d.text]));
  const existing = findNote(DOSSIER_ID);
  if (existing && metaGet("dossier_fingerprint") === fingerprint) return { skipped: "без изменений" };
  const payload = {
    kind: "passport", project: "global", status: "active", authority: "verified_result",
    title: "Досье владельца", summary,
    text: `Единый портрет владельца, собранный из подтверждённой памяти. Источники — атомарные нейроны (паспорт/предпочтения/факты из диалогов); при изменении памяти досье пересобирается автоматически.`,
    details, tags: ["владелец", "досье"],
  };
  if (existing) {
    updateNote(DOSSIER_ID, payload, { eventId: `dossier.${Date.now()}` });
    metaSet("dossier_fingerprint", fingerprint);
    return { updated: true, facts: details.length };
  }
  writeNote({ ...payload, id: DOSSIER_ID, eventId: "dossier.init" });
  metaSet("dossier_fingerprint", fingerprint);
  return { created: true, facts: details.length };
}

/** Блок досье для системного промпта диалога (роутер + ответчик). */
export function ownerDossierBlock() {
  const d = findNote(DOSSIER_ID);
  const det = d?.meta?.details || [];
  if (!det.length) return "";
  return `\n=== ВЛАДЕЛЕЦ (досье из памяти — опирайся на это, не переспрашивай известное) ===\n${det.map((x) => `- [${x.category}] ${x.text}`).join("\n")}\n`;
}

/** Правило холодного старта: памяти о владельце нет — надо познакомиться. */
export function coldStartBlock() {
  if (hasOwnerKnowledge()) return "";
  return `\n⚠️ ПАМЯТЬ О ВЛАДЕЛЬЦЕ ПУСТА (первое знакомство). Если сообщение — приветствие/начало общения или не содержит срочной задачи: kind=dialogue, в reply ПОЗНАКОМЬСЯ — поздоровайся, коротко представься (Тимту, личный ассистент: задачи, файлы, память) и задай 2-3 вопроса о владельце (как к нему обращаться, чем занимается, что для него важно в помощнике). Ответы лягут в основу твоей памяти о нём. Если же в сообщении явная задача — выполни её, но в reply/после результата всё равно мягко познакомься.\n`;
}
