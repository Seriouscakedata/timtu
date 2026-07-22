// Ферма навыков — навыки РОЖДАЮТСЯ из опыта и слов владельца, а не пишутся руками.
// Два входа: (1) повторяющиеся уроки (кластер ≥3 похожих) → черновик навыка;
// (2) «запомни как навык: …» от владельца → черновик из его слов.
// Оба пути → кандидат (pending) → approve владельца (TG-кнопки/пульт) → writeSkill в ядро.
// Пломба сохранена: в ядро без approvalId не попасть.
import { db, metaGet, metaSet, recordEvent } from "../db.js";
import { CONFIG } from "../config.js";
import { codexStructured } from "../../engines/codex.js";
import { loadVectors, cosine, embedQuery, embeddingsAvailable } from "./embeddings.js";
import { writeSkill, loadSkills, invalidateSkillVectors } from "./skills.js";
import { slugify } from "../projects.js";

const DRAFT_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string", description: "Название навыка (3-6 слов)" },
    trigger: { type: "string", description: "Когда применять — одна строка для меню" },
    aliases: { type: "array", items: { type: "string" }, description: "3-6 коротких формулировок-синонимов задачи" },
    canon: {
      type: "array",
      description: "4-8 записей канона. category: guardrail (жёсткое правило) | precondition (проверить до) | procedure (как делать, по шагам) | io (вход/выход)",
      items: {
        type: "object",
        properties: {
          category: { type: "string", enum: ["guardrail", "precondition", "procedure", "io"] },
          text: { type: "string" },
        },
        required: ["category", "text"], additionalProperties: false,
      },
    },
  },
  required: ["title", "trigger", "aliases", "canon"], additionalProperties: false,
};

/** Черновик навыка лёгкой моделью из материала (уроки или слова владельца). */
async function draftSkill(material, sourceHint) {
  const light = CONFIG.models.light;
  return codexStructured({
    prompt: `Оформи МАТЕРИАЛ в НАВЫК ассистента Тимту — повторяемую процедуру, которую он будет применять в похожих задачах. Пиши канон конкретно и по делу: guardrail — чего нельзя; precondition — что проверить до начала; procedure — шаги; io — что на входе/выходе. Не выдумывай сверх материала.\n\nИСТОЧНИК: ${sourceHint}\nМАТЕРИАЛ:\n${material}`,
    schema: DRAFT_SCHEMA, model: light.model, effort: light.effort, timeoutMs: 150_000,
  });
}

function insertCandidate(draft, source, sourceNote) {
  const slug = slugify(draft.title).slice(0, 60) || `navyk-${Date.now() % 100000}`;
  // дедуп: такой же slug уже ждёт/отклонён недавно — не плодим
  const dup = db.prepare("SELECT 1 FROM skill_candidates WHERE slug=? AND (status='pending' OR (status='rejected' AND created_at > datetime('now','-30 days')))").get(slug);
  if (dup) return null;
  const r = db.prepare(`INSERT INTO skill_candidates(slug, title, trigger, aliases_json, canon_json, source, source_note)
    VALUES(?,?,?,?,?,?,?)`)
    .run(slug, draft.title.slice(0, 90), String(draft.trigger || "").slice(0, 200),
      JSON.stringify((draft.aliases || []).slice(0, 8)), JSON.stringify((draft.canon || []).slice(0, 10)),
      source, String(sourceNote || "").slice(0, 500));
  return db.prepare("SELECT * FROM skill_candidates WHERE id=?").get(r.lastInsertRowid);
}

/** «Запомни как навык: …» — черновик из слов владельца → кандидат (approve всё равно нужен: правится формулировка). */
export async function teachSkillFromOwner(text) {
  const draft = await draftSkill(text, "прямые слова владельца (высокое доверие, но формулировку канона он должен увидеть и подтвердить)");
  const cand = insertCandidate(draft, "owner", text.slice(0, 300));
  if (cand) recordEvent(null, "skill_candidate", { id: cand.id, slug: cand.slug, source: "owner" });
  return cand;
}

/**
 * Дозор фермы (раз в сутки из memorySweep): кластер ≥3 похожих уроков без покрытия
 * навыком → один черновик-кандидат. Дёшево: вектора локальные, LLM — 1 вызов при находке.
 */
export async function proposeSkillsFromLessons() {
  const last = metaGet("skill_farm_last");
  if (last && Date.now() - new Date(last).getTime() < 20 * 3600 * 1000) return { skipped: "recent" };
  metaSet("skill_farm_last", new Date().toISOString());
  if (!embeddingsAvailable()) return { skipped: "no-embeddings" };

  const lessons = db.prepare("SELECT id, title, summary FROM neurons WHERE status='active' AND kind IN ('lesson','decision') ORDER BY updated_at DESC LIMIT 60").all();
  if (lessons.length < 3) return { skipped: "мало уроков" };
  const vecs = loadVectors();
  const rows = lessons.map((l) => ({ ...l, vec: vecs.get(l.id)?.vec })).filter((l) => l.vec);

  // жадный кластер: для каждого урока — группа cos≥0.78; берём первую с ≥3 членами
  for (const seed of rows) {
    const group = rows.filter((r) => cosine(seed.vec, r.vec) >= 0.78);
    if (group.length < 3) continue;
    // уже покрыто активным навыком? (семантика к названию/триггеру навыка)
    const skills = loadSkills().filter((s) => s.status === "active" || !s.status);
    let covered = false;
    for (const s of skills) {
      const sv = await embedQuery(`${s.title}. ${s.trigger || ""}`).catch(() => null);
      if (sv && cosine(seed.vec, sv) >= 0.8) { covered = true; break; }
    }
    if (covered) continue;
    const material = group.map((g) => `- ${g.title}: ${g.summary || ""}`).join("\n");
    const draft = await draftSkill(material, `${group.length} повторяющихся уроков/решений из памяти`);
    const cand = insertCandidate(draft, "lessons", group.map((g) => g.title).join("; ").slice(0, 300));
    if (cand) {
      recordEvent(null, "skill_candidate", { id: cand.id, slug: cand.slug, source: "lessons", from: group.length });
      return { proposed: cand };
    }
    return { skipped: "дубль кандидата" };
  }
  return { skipped: "кластеров нет" };
}

export function pendingSkillCandidates() {
  return db.prepare("SELECT * FROM skill_candidates WHERE status='pending' ORDER BY id DESC").all();
}

/** Approve: кандидат → ядро (writeSkill с approvalId — пломба соблюдена). */
export function approveSkillCandidate(id) {
  const c = db.prepare("SELECT * FROM skill_candidates WHERE id=? AND status='pending'").get(id);
  if (!c) return null;
  const res = writeSkill({
    slug: c.slug, title: c.title, trigger: c.trigger,
    aliases: JSON.parse(c.aliases_json || "[]"), canon: JSON.parse(c.canon_json || "[]"),
    approvalId: `skill-cand-${c.id}`,
  });
  db.prepare("UPDATE skill_candidates SET status='approved', decided_at=datetime('now') WHERE id=?").run(id);
  invalidateSkillVectors();
  recordEvent(null, "skill_approved", { id, slug: c.slug });
  return { ...res, title: c.title };
}

export function rejectSkillCandidate(id) {
  const r = db.prepare("UPDATE skill_candidates SET status='rejected', decided_at=datetime('now') WHERE id=? AND status='pending'").run(id);
  if (r.changes) recordEvent(null, "skill_rejected", { id });
  return r.changes > 0;
}

/** Текст кандидата для показа владельцу (TG/пульт). */
export function renderCandidate(c) {
  const canon = JSON.parse(c.canon_json || "[]");
  return `🌱 Кандидат в навыки (${c.source === "owner" ? "из твоих слов" : "из повторяющихся уроков"}): «${c.title}»\nКогда: ${c.trigger}\n${canon.map((x) => `— [${x.category}] ${x.text}`).join("\n")}`;
}
