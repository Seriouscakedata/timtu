// Резолвинг ссылок на прошлые работы: поиск по нейронам-работам (смысл) + буст по времени.
// Масштабируется: находит нужную работу среди сотен по смыслу и дате, а не по «списку последних».
import { searchMemory } from "./search.js";
import { embedQuery } from "./embeddings.js";
import { findNote } from "./index-db.js";

/** Подсказка времени → смещение в днях назад (для мягкого буста кандидатов). */
function hintOffsetDays(hint) {
  const h = String(hint || "").toLowerCase();
  if (!h) return null;
  if (/сегодня|только что|сейчас/.test(h)) return 0;
  if (/позавчера/.test(h)) return 2;
  if (/вчера/.test(h)) return 1;
  const dn = h.match(/(\d+)\s*дн/); if (dn) return Number(dn[1]);
  if (/недел/.test(h)) return 7;
  const wk = h.match(/(\d+)\s*недел/); if (wk) return Number(wk[1]) * 7;
  if (/месяц/.test(h)) return 30;
  return null;
}

/**
 * Найти работы, к которым может относиться ссылка владельца.
 * @returns {{ candidates: Array<{id,slug,title,summary,updatedAt,ageMin,score,iterations}> }}
 */
export async function resolveWorkReference({ query, timeHint = "", limit = 4 }) {
  if (!String(query || "").trim()) return { candidates: [] };
  const qv = await embedQuery(query);
  const rows = searchMemory(query, { project: "global", limit: 12, queryVector: qv });
  const offset = hintOffsetDays(timeHint);
  const now = Date.now();
  const works = [];
  for (const r of rows) {
    if (r.kind !== "project") continue; // только нейроны-работы
    const n = findNote(r.id);
    if (!n) continue;
    const updatedAt = n.meta.updated_at || n.meta.created_at;
    const ageMin = Math.round((now - new Date(updatedAt).getTime()) / 60000);
    let score = r.score;
    if (offset != null) {
      const diff = Math.abs(ageMin / 1440 - offset); // расхождение с подсказкой, в днях
      score += diff <= 1.5 ? 40 : diff <= 3 ? 12 : -8;
    }
    const iterations = (n.meta.evidence || []).map((e) => ({
      file: e.file, name: String(e.file).replace(/\\/g, "/").split("/").pop(),
      note: e.note || null, date: e.captured_at || null, current: e.current !== false,
    }));
    works.push({
      id: r.id, slug: r.id.replace("project.global.work-", ""),
      title: String(n.meta.title || "").replace(/^Работа:\s*/, ""), summary: n.meta.summary,
      updatedAt, ageMin, score, iterations,
    });
  }
  works.sort((a, b) => b.score - a.score);
  return { candidates: works.slice(0, limit) };
}

/** Человеческая относительная дата для переспроса («вчера», «3 дня назад»). */
export function humanAge(ageMin) {
  if (ageMin < 90) return "только что";
  const h = Math.round(ageMin / 60);
  if (h < 24) return `${h} ч назад`;
  const d = Math.round(ageMin / 1440);
  if (d === 1) return "вчера";
  if (d < 7) return `${d} дн назад`;
  const w = Math.round(d / 7);
  return w === 1 ? "неделю назад" : `${w} нед назад`;
}
