// Конвейер событий памяти — порт events.js ТИМа на SQLite-очередь (краш-безопасно).
// Кандидат → resolveMemoryTarget (create vs update) → writeNote/updateNote → переэмбеддить.
// Диета: task_completion даёт worklog + до 3 долгосрочных кандидатов.
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import { db, recordEvent } from "../db.js";
import { writeNote, updateNote } from "./store.js";
import { resolveMemoryTarget } from "./resolver.js";
import { allActiveRows, getNeuronRow } from "./index-db.js";
import { ensureNoteVectors } from "./embeddings.js";
import { fileHash } from "./serialize.js";
import { ensureProject, slugify } from "../projects.js";
import { autoLinkBySimilarity } from "./linker.js";
import { enqueueLabeling } from "./associations.js";

const LONG_TERM_LIMIT = 3;
const BRANCH_CUE = /(отдельн\w+ (иде\w+|направлени\w+|тем\w+)|separate (idea|topic)|это друг\w+|новая тема|разветв)/i;

const NEURON_KINDS = new Set(["idea","fact","decision","invariant","risk","test","open-question","lesson","preference","self","worklog","glossary"]);

/** Поставить событие в очередь (идемпотентность по event_id). */
export function emitEvent({ eventId = null, type, payload = {} }) {
  const id = eventId || `${type}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    db.prepare("INSERT INTO memory_events(event_id, type, status, payload_json) VALUES(?,?,'pending',?)")
      .run(id, type, JSON.stringify(payload).slice(0, 20000));
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) return { eventId: id, duplicate: true };
    throw error;
  }
  return { eventId: id };
}

// Досчитать хэш/время для evidence-файлов, у которых их нет (ленивая проверка свежести).
function enrichEvidence(list) {
  const at = new Date().toISOString();
  return (Array.isArray(list) ? list : []).map((e) => {
    const file = typeof e === "string" ? e : e?.file;
    if (!file) return null;
    return { file, note: e?.note || null, content_sha256: e?.content_sha256 || fileHash(file), captured_at: e?.captured_at || at };
  }).filter(Boolean);
}

function candidateDefaults(c, event) {
  let kind = NEURON_KINDS.has(c.kind) ? c.kind : "lesson";
  // Защита ядра промпта: kind='self' (личность Тимту) рождается ТОЛЬКО из живого диалога
  // (куратор). Кандидаты исполнителя читают внешние файлы — путь prompt-injection в шапку
  // каждого промпта; такой кандидат понижаем до урока.
  if (kind === "self" && event?.type !== "curator_note") kind = "lesson";
  return {
    kind,
    domain: c.domain || (kind === "decision" ? "intent" : "state"),
    project: c.project || event.project || "global",
    title: (c.title || String(c.text || "").slice(0, 80) || "Без названия").slice(0, 80),
    text: c.text || c.summary || c.title || "",
    summary: c.summary || null,
    // Богатые слои (как у ТИМа): детали-досье, вехи, связи, псевдонимы, файлы-артефакты.
    details: Array.isArray(c.details) ? c.details : [],
    milestones: Array.isArray(c.milestones) ? c.milestones : [],
    relations: Array.isArray(c.relations) ? c.relations : [],
    aliases: Array.isArray(c.aliases) ? c.aliases : [],
    tags: Array.isArray(c.tags) ? c.tags : [],
    evidence: enrichEvidence(Array.isArray(c.evidence) ? c.evidence : (c.evidence_file ? [{ file: c.evidence_file }] : [])),
    // Статус/авторитет теперь задаёт вызывающий: прямые слова владельца → active, а не «догадка».
    status: c.status || "proposed",
    authority: c.authority || "agent_proposal",
    change: c.change ? String(c.change).slice(0, 180) : null, // «что изменилось» → в веху
    target_id: c.target_id || null,
    operation: c.operation || null,
  };
}

/** Записать одного кандидата: create или update по сходству; branch-guard. */
function upsertCandidate(cand, event, eventId) {
  const c = candidateDefaults(cand, event);
  // Branch-guard: «отдельная идея» не должна затирать родителя апдейтом.
  let operation = c.operation;
  let targetId = c.target_id;
  if (BRANCH_CUE.test(`${c.title} ${c.text}`)) { operation = "create"; targetId = null; }

  let resolved = targetId
    ? { operation: "update", id: targetId }
    : resolveMemoryTarget({ title: c.title, text: c.text, kind: c.kind, domain: c.domain }, { project: c.project, operation });

  // Защита ядра промпта, канал UPDATE: кандидат НЕ из куратора (напр. отчёт задачи,
  // читавшей внешние файлы) не должен по сходству ПЕРЕПИСАТЬ активный self-нейрон —
  // resolveMemoryTarget kind не фильтрует, а summary/details self-нейрона идут в
  // компилятор личности и дальше в шапку каждого промпта. Такой апдейт превращаем в create.
  if (resolved.operation === "update" && resolved.id && event?.type !== "curator_note") {
    const target = db.prepare("SELECT kind FROM neurons WHERE id=?").get(resolved.id);
    if (target?.kind === "self") resolved = { operation: "create" };
  }

  // Полный проброс слоёв: details/milestones/relations/aliases/evidence больше НЕ отбрасываются
  // (раньше нейроны выходили «в 1-2 строки», хотя store умел богатые досье).
  if (resolved.operation === "update" && resolved.id) {
    return updateNote(resolved.id, {
      text: c.text, summary: c.summary, details: c.details, milestones: c.milestones,
      relations: c.relations, aliases: c.aliases, tags: c.tags, evidence: c.evidence,
      // Веха — «что изменилось» (change), а не повтор темы; summary обновится актуальным.
      eventId, changeSummary: c.change || c.title, authority: c.authority,
    });
  }
  return writeNote({
    kind: c.kind, project: c.project, domain: c.domain, status: c.status, authority: c.authority,
    title: c.title, summary: c.summary, text: c.text,
    details: c.details, milestones: c.milestones, relations: c.relations, aliases: c.aliases, tags: c.tags, evidence: c.evidence,
    eventId,
  });
}

/** Обработать одно событие: SQL-транзакция pending→processing→completed/failed. */
async function processOne(row) {
  const claim = db.prepare("UPDATE memory_events SET status='processing' WHERE event_id=? AND status='pending'").run(row.event_id);
  if (claim.changes === 0) return; // кто-то уже взял
  const event = { ...JSON.parse(row.payload_json || "{}"), event_id: row.event_id, type: row.type };
  try {
    const results = [];
    if (row.type === "task_completion") {
      // worklog-нейрон (kind=worklog) — запись что сделано, С ПУТЯМИ файлов (как у ТИМа:
      // пути вшиты в тело — находятся полнотекстом; и в evidence — структурно).
      // Пути файлов — ТОЛЬКО абсолютные и существующие: относительный «out/x.png» без
      // workspace делает файл ненаходимым для памяти (инцидент кота-клоуна из задачи #17).
      event.files = (Array.isArray(event.files) ? event.files.filter(Boolean) : [])
        .map((f) => (path.isAbsolute(f) ? f : path.resolve(event.workspace || ".", f)))
        .filter((f) => { try { return fs.existsSync(f); } catch { return false; } });
      if (event.summary) {
        const files = event.files;
        const filesBlock = files.length ? `\n\nФайлы: ${files.join("; ")}` : "";
        const wsLine = event.workspace ? `\nРабочий каталог: ${event.workspace}` : "";
        const capturedAt = new Date().toISOString();
        results.push(writeNote({ kind: "worklog", project: event.project || "global", status: "active", authority: "background_summary",
          title: (event.title || event.summary).slice(0, 80),
          text: `${event.summary}${filesBlock}${wsLine}`,
          evidence: files.map((f) => ({ file: f, note: event.title ? String(event.title).slice(0, 120) : null, content_sha256: fileHash(f), captured_at: capturedAt })),
          eventId: `${row.event_id}:worklog` }));
      }
      // Каждая созидательная задача (есть файлы-результаты) → РАБОТА-нейрон с ИТЕРАЦИЯМИ.
      // Гарантия покрытия: даже разовая задача без явного проекта получает работу — её потом найдут.
      const wf = event.files; // уже нормализованы (абсолютные, существующие)
      let slug = event.project && event.project !== "global" ? event.project : null;
      if (!slug && wf.length && event.title) {
        slug = slugify(event.title);
        ensureProject({ slug, title: event.title });
        if (event.taskId) db.prepare("UPDATE tasks SET project_slug=? WHERE id=? AND (project_slug IS NULL OR project_slug='')").run(slug, event.taskId);
      }
      if (slug) {
        const workId = `project.global.work-${slug}`;
        const proj = db.prepare("SELECT title, path FROM projects WHERE slug=?").get(slug);
        const wTitle = `Работа: ${proj?.title || slug}`;
        const at = new Date().toISOString();
        // ИТЕРАЦИИ: каждый файл-результат — вариант с ОПИСАНИЕМ (что за шаг его сделал) и ДАТОЙ.
        // Разные варианты (разные имена) сосуществуют → можно выбрать не последний, а особенный.
        const iterations = wf.map((f) => ({ file: f, note: String(event.title || event.summary || "вариант").slice(0, 120), content_sha256: fileHash(f), captured_at: at }));
        const wSummary = `Текущее состояние: ${String(event.summary || event.title || "").slice(0, 900)}`;
        // Веха проекта (из сдачи исполнителя) — слой milestones нейрона-работы.
        const ms = event.milestone ? [{ title: String(event.milestone).slice(0, 160), source_event: `${row.event_id}:stage` }] : [];
        if (getNeuronRow(workId)) {
          results.push(updateNote(workId, {
            summary: wSummary, text: `${event.title || "шаг"}: ${event.summary || ""}`.slice(0, 1500),
            evidence: iterations, milestones: ms, tags: ["работа"], authority: "verified_result",
            eventId: `${row.event_id}:work`, changeSummary: String(event.title || "шаг работы").slice(0, 160),
          }));
        } else {
          results.push(writeNote({
            id: workId, kind: "project", project: "global", status: "active", authority: "verified_result",
            title: wTitle, summary: wSummary,
            text: `Работа «${proj?.title || slug}». Каталог: ${proj?.path || "?"}\n\n${event.summary || ""}`,
            evidence: iterations, milestones: ms, tags: ["работа"], eventId: `${row.event_id}:work`,
          }));
        }
      }
      // до 3 долгосрочных кандидатов (диета)
      for (const c of (event.candidates || []).slice(0, LONG_TERM_LIMIT)) {
        results.push(upsertCandidate(c, event, `${row.event_id}:cand:${results.length}`));
      }
    } else if (row.type === "curator_note") {
      // Знание, которое владелец РАССКАЗАЛ о себе, — это память, а не догадка → сразу active.
      // proposed остаётся только для ЯВНОГО вывода Тимту (inferred=true) — его и проверяет ревизор.
      const inferred = event.inferred === true;
      const cand = event.confirmed_by_user
        ? { ...event, status: "active", authority: "user_approved" }
        : inferred
          ? { ...event, status: "proposed", authority: "agent_proposal" }
          : { ...event, status: "active", authority: "verified_result" };
      results.push(upsertCandidate(cand, event, `${row.event_id}:note`));
    }
    db.prepare("UPDATE memory_events SET status='completed', processed_at=datetime('now') WHERE event_id=?").run(row.event_id);
    recordEvent(null, "memory_event_processed", { type: row.type, wrote: results.filter(Boolean).length });
    // переэмбеддить изменённое
    await ensureNoteVectors(allActiveRows({}));
    // авто-связи related-to по смыслу для затронутых нейронов (векторы уже готовы)
    for (const r of results) { if (r?.id) try { autoLinkBySimilarity(r.id); } catch {} }
    // очередь ассоциативной разметки (асинхронно; worklog пропускается внутри)
    for (const r of results) { if (r?.id) try { enqueueLabeling(r.id); } catch {} }
  } catch (error) {
    db.prepare("UPDATE memory_events SET status='failed', error=? WHERE event_id=?").run(String(error.message).slice(0, 300), row.event_id);
    recordEvent(null, "memory_event_failed", { type: row.type, error: error.message });
  }
}

/** Обработать все pending-события. */
export async function processPendingEvents({ limit = 20 } = {}) {
  const rows = db.prepare("SELECT * FROM memory_events WHERE status='pending' ORDER BY created_at LIMIT ?").all(limit);
  for (const row of rows) await processOne(row);
  return { processed: rows.length };
}

/** Восстановление после краха: зависшие processing → pending. */
export function recoverMemoryEvents() {
  const r = db.prepare("UPDATE memory_events SET status='pending' WHERE status='processing'").run();
  return { requeued: r.changes };
}
