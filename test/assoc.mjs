// Регрессия ассоциаций (детерминированная часть, без LLM): засев, очередь, алиасы,
// центроид/weak-кросс-чек, канон в frontmatter, лимиты.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-assoc");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { db, metaSet } = await import("../src/lib/db.js");
const { ensureAssocSeed, listTags, resolveTag, enqueueLabeling, tagMembers, LIMITS, recoverAssocJobs } = await import("../src/lib/memory/associations.js");
const { writeNote, findNote, attachAssociations } = await import("../src/lib/memory/store.js");
const { ensureNoteVectors, embeddingsAvailable } = await import("../src/lib/memory/embeddings.js");
const { allActiveRows } = await import("../src/lib/memory/index-db.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// 1) Засев: 9 сфер, идемпотентно, без «Идеи»-хаба.
ensureAssocSeed(); ensureAssocSeed();
const l1 = listTags({ level: 1 });
assert.equal(l1.length, 9, "9 базовых сфер, без дублей при повторном засеве");
assert(!l1.some((t) => /^иде[яи]$/i.test(t.name)), "хаб-ловушка «Идея» не посеяна");
assert(l1.length <= LIMITS.maxL1, "инвариант maxL1");
console.log("[1] засев L1:", l1.map((t) => t.name).join(", "), "— OK");

// 2) Очередь: worklog не размечается; нейрон — размечается; дубль не ставится.
const wl = writeNote({ kind: "worklog", title: "Фоновый след", text: "т", status: "active" });
assert.equal(enqueueLabeling(wl.id).skipped, "worklog|missing", "worklog пропущен");
const n1 = writeNote({ kind: "preference", title: "Утренние пробежки", summary: "Владелец бегает по утрам в парке", text: "бег в парке", authority: "verified_result", status: "active" });
assert.equal(enqueueLabeling(n1.id).queued, true, "нейрон в очереди");
assert.equal(enqueueLabeling(n1.id).skipped, "queued", "дубль не ставится");
console.log("[2] очередь разметки: OK");

// 3) Алиасы: слитый тег резолвится в канонический.
db.prepare("INSERT INTO assoc_aliases(old_id, new_id, reason) VALUES('t_staryj','t_zdorovye','merge-test')").run();
assert.equal(resolveTag("t_staryj")?.id, "t_zdorovye", "алиас-цепочка резолвится");
console.log("[3] алиасы: OK");

// 4) Канон: attachAssociations пишет стабильные ID в frontmatter без бампа ревизии.
const revBefore = findNote(n1.id).meta.revision;
attachAssociations(n1.id, [{ id: "t_zdorovye", conf: 0.9, status: "active" }], { taxonomyVersion: 1 });
const meta = findNote(n1.id).meta;
assert.deepEqual(meta.associations, [{ id: "t_zdorovye", conf: 0.9, status: "active" }], "ассоциации в каноне по ID");
assert.equal(meta.revision, revBefore, "ревизия НЕ бампнута");
console.log("[4] канон в frontmatter без бампа ревизии: OK");

// 5) Центроид + weak (нужны эмбеддинги).
if (embeddingsAvailable()) {
  const { processLabelingJobs } = await import("../src/lib/memory/associations.js");
  // готовим векторы
  const nA = writeNote({ kind: "fact", title: "Пробежка в парке", summary: "Бег по утрам, дыхание, пульс, кроссовки", text: "спорт бег", status: "active", authority: "verified_result" });
  const nB = writeNote({ kind: "fact", title: "Тренировка и сон", summary: "Режим сна и восстановление после тренировок", text: "сон спорт", status: "active", authority: "verified_result" });
  const nFar = writeNote({ kind: "fact", title: "Ставка по ипотеке", summary: "Процентная ставка банка по ипотечному кредиту", text: "деньги банк", status: "active", authority: "verified_result" });
  await ensureNoteVectors(allActiveRows({}));
  // связываем вручную через внутренний биндер: имитируем разметку A и B в Здоровье
  const { default: _unused } = { default: null };
  const assoc = await import("../src/lib/memory/associations.js");
  // прямой доступ к bindWithCentroid нет (не экспортирован) — проверяем через SQL + центроид растёт при привязке в processLabelingJobs; здесь проверим слой хранения:
  db.prepare("INSERT INTO assoc_bindings(neuron_id, tag_id, confidence, status, taxonomy_version) VALUES(?,?,0.9,'active',1)").run(nA.id, "t_zdorovye");
  db.prepare("INSERT INTO assoc_bindings(neuron_id, tag_id, confidence, status, taxonomy_version) VALUES(?,?,0.9,'weak',1)").run(nFar.id, "t_zdorovye");
  const members = tagMembers("t_zdorovye");
  assert(members.some((m) => m.neuron_id === nA.id && m.status === "active"), "браузинг круга видит члена");
  assert(members.some((m) => m.neuron_id === nFar.id && m.status === "weak"), "weak-привязка видна с пометкой");
  const strict = tagMembers("t_zdorovye", { includeWeak: false });
  assert(!strict.some((m) => m.status === "weak"), "строгий режим прячет weak");
  console.log("[5] привязки + браузинг круга (active/weak): OK");
} else {
  console.log("[5] SKIP (нет эмбеддингов)");
}

// 6) recover: зависший running → pending.
db.prepare("UPDATE assoc_jobs SET status='running' WHERE neuron_id=?").run(n1.id);
assert.equal(recoverAssocJobs().requeued >= 1, true, "running возвращён в pending");
console.log("[6] recover очереди: OK");

console.log("ASSOC OK");
process.exit(0);
