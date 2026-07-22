// Ревизор памяти — порт reviewer.js ТИМа. proposed-нейроны → доказательная проверка →
// code-enforced policy (reject если confidence<0.82 || не sufficient/durable) → active|rejected.
// Главный предохранитель от мусора в долговременной памяти.
import { codexStructured } from "../../engines/codex.js";
import { CONFIG } from "../config.js";
import { db, recordEvent } from "../db.js";
import { findNote, setNoteStatus, noteHistory } from "./store.js";
import { getNeuronRow } from "./index-db.js";
import { searchMemory } from "./search.js";

const CONFIDENCE_FLOOR = 0.82;

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    approve: { type: "boolean" },
    confidence: { type: "number", description: "0..1 — уверенность, что факт верный, устойчивый и стоит хранить" },
    sufficient: { type: "boolean", description: "достаточно ли контекста/оснований, чтобы считать факт установленным" },
    durable: { type: "boolean", description: "устойчив ли факт надолго (не сиюминутный)" },
    contradiction: { type: "boolean", description: "противоречит ли существующей памяти" },
    reason: { type: "string" },
  },
  required: ["approve", "confidence", "sufficient", "durable", "contradiction", "reason"],
  additionalProperties: false,
};

/** Поставить все proposed-нейроны в очередь ревизии. */
export function enqueueProposedReviews() {
  const proposed = db.prepare("SELECT id, revision FROM neurons WHERE status='proposed'").all();
  let queued = 0;
  for (const n of proposed) {
    const exists = db.prepare("SELECT 1 FROM review_jobs WHERE note_id=? AND status IN ('queued','running')").get(n.id);
    if (exists) continue;
    db.prepare("INSERT INTO review_jobs(note_id, note_revision, status) VALUES(?,?,'queued')").run(n.id, n.revision);
    queued += 1;
  }
  return { queued };
}

/** Доказательный пакет: сам нейрон (с исходным текстом) + соседи + история. */
function buildEvidence(note) {
  const neighbors = searchMemory(note.meta.title, { project: note.meta.project, limit: 3 })
    .filter((r) => r.id !== note.meta.id);
  const body = String(note.body || "").replace(/^#.*$/m, "").trim().slice(0, 800);
  const details = (note.meta.details || []).map((d) => `  – ${d.text}`).slice(0, 5).join("\n");
  return `НЕЙРОН-КАНДИДАТ (proposed):
- вид: ${note.meta.kind}, тема: ${note.meta.title}
- краткое содержание: ${note.meta.summary}
- ИСХОДНЫЙ ТЕКСТ (основание): ${body || "(нет)"}
${details ? `- детали:\n${details}` : ""}
- авторитет источника: ${note.meta.authority}

ПОХОЖЕЕ УЖЕ В ПАМЯТИ:
${neighbors.length ? neighbors.map((n) => `- ${n.title}: ${n.summary}`).join("\n") : "(похожего нет)"}`;
}

/** Code-enforced policy поверх модели: не пропустить мусор. */
function applyPolicy(verdict) {
  const ok = verdict.approve === true
    && Number(verdict.confidence) >= CONFIDENCE_FLOOR
    && verdict.sufficient === true
    && verdict.durable === true
    && verdict.contradiction !== true;
  return ok ? "active" : "rejected";
}

/** Обработать одну задачу ревизии. */
async function processReviewJob(job) {
  const claim = db.prepare("UPDATE review_jobs SET status='running', attempts=attempts+1 WHERE id=? AND status='queued'").run(job.id);
  if (claim.changes === 0) return null;
  const note = findNote(job.note_id);
  if (!note || getNeuronRow(job.note_id)?.status !== "proposed") {
    db.prepare("UPDATE review_jobs SET status='done' WHERE id=?").run(job.id);
    return null;
  }
  const light = CONFIG.models.light;
  let verdict;
  try {
    verdict = await codexStructured({
      prompt: `Ты — независимый ревизор долговременной памяти ассистента Тимту. Реши по доказательному пакету, стоит ли ПРИНЯТЬ этот факт в активную память. Принимай устойчивое и обоснованное, без противоречий; отклоняй сиюминутное и недоказанное.

ВАЖНО про основания (sufficient): прямое высказывание владельца О СЕБЕ, своих предпочтениях в общении, профессии, привычках, решениях — это ДОСТАТОЧНОЕ основание (владелец — первоисточник фактов о себе). Не требуй внешних доказательств для таких фактов; смотри на исходный текст-основание в пакете. durable=true, если факт устойчив надолго (предпочтение, профессия, черта), а не событие одного дня.

${buildEvidence(note)}`,
      schema: REVIEW_SCHEMA, model: light.model, effort: light.effort, timeoutMs: 150_000,
    });
  } catch (error) {
    db.prepare("UPDATE review_jobs SET status='failed' WHERE id=?").run(job.id);
    recordEvent(null, "memory_review_failed", { note: job.note_id, error: error.message });
    return null;
  }
  const decision = applyPolicy(verdict);
  setNoteStatus(job.note_id, decision, { authority: decision === "active" ? "verified_result" : null, reason: verdict.reason });
  db.prepare("UPDATE review_jobs SET status='done', decision_json=? WHERE id=?").run(JSON.stringify({ ...verdict, decision }), job.id);
  recordEvent(null, "memory_reviewed", { note: job.note_id, decision, confidence: verdict.confidence, kind: note.meta.kind });
  return { note: job.note_id, decision, kind: note.meta.kind };
}

/** Прогон ревизии: поставить proposed в очередь и обработать. Возвращает список одобренных. */
export async function runMemoryReviewSweep({ limit = 10 } = {}) {
  enqueueProposedReviews();
  const jobs = db.prepare("SELECT * FROM review_jobs WHERE status='queued' ORDER BY created_at LIMIT ?").all(limit);
  const results = [];
  for (const job of jobs) {
    const r = await processReviewJob(job);
    if (r) results.push(r);
  }
  return { reviewed: results.length, approved: results.filter((r) => r.decision === "active"), results };
}
