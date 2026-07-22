// Инварианты ядра нейрона (без сети/эмбеддингов).
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/neural-memory/data-storetest";
process.env.TIMTU_MEMORY_DIR = "C:/timtu-wt/neural-memory/data-storetest/memory";
process.env.TIMTU_CORE_DIR = "C:/timtu-wt/neural-memory/data-storetest/core";
import assert from "node:assert";
import fs from "node:fs";
const { writeNote, updateNote, setNoteStatus, noteHistory, chooseAuthority } = await import("../src/lib/memory/store.js");
const { findNote, findNoteByEvent } = await import("../src/lib/memory/index-db.js");
const { db } = await import("../src/lib/db.js");

// чистый старт: сносим только файлы нейронов (не БД — она уже открыта) + чистим индекс
fs.rmSync("C:/timtu-wt/neural-memory/data-storetest/memory", { recursive: true, force: true });
db.exec("DELETE FROM neurons; DELETE FROM neuron_events_applied; DELETE FROM neuron_revisions; DELETE FROM neuron_relations;");

// 1. Создание
const r1 = writeNote({ kind: "preference", project: "global", title: "Любит краткость", text: "Владелец предпочитает короткие ответы без воды", eventId: "ev-1", authority: "user_approved" });
assert.equal(r1.operation, "created");
assert.equal(r1.revision, 1);
const n1 = findNote(r1.id);
assert.ok(n1, "нейрон найден в индексе");
assert.equal(n1.meta.summary.length > 0, true);
assert.equal(n1.meta.milestones.length >= 1, true, "≥1 веха");
assert.ok(fs.existsSync(n1.file), "файл .md на диске");

// 2. Идемпотентность создания: то же событие → unchanged, не второй нейрон
const r1b = writeNote({ kind: "preference", project: "global", title: "дубль", text: "другой текст", eventId: "ev-1" });
assert.equal(r1b.idempotent, true);
assert.equal(r1b.id, r1.id, "тот же нейрон");
assert.equal(db.prepare("SELECT COUNT(*) n FROM neurons").get().n, 1, "второй нейрон не создан");

// 3. findNoteByEvent
assert.equal(findNoteByEvent("ev-1").meta.id, r1.id);

// 4. Обновление: revision++, updated_at растёт
const before = findNote(r1.id).meta.updated_at;
const r2 = updateNote(r1.id, { text: "Также любит списки и таблицы", eventId: "ev-2", changeSummary: "уточнение стиля" });
assert.equal(r2.operation, "updated");
assert.equal(r2.revision, 2);
assert.ok(findNote(r1.id).meta.updated_at >= before, "updated_at не откатился");
assert.ok(findNote(r1.id).body.includes("списки и таблицы"), "текст дописан в тело");

// 5. Идемпотентность апдейта: то же событие → unchanged
const r2b = updateNote(r1.id, { text: "ещё", eventId: "ev-2" });
assert.equal(r2b.idempotent, true);
assert.equal(findNote(r1.id).meta.revision, 2, "revision не вырос");

// 6. contribution_hash: тот же текст новым событием не дописывается
const r3 = updateNote(r1.id, { text: "Владелец предпочитает короткие ответы без воды", eventId: "ev-3" });
assert.ok(!r3.textAdded, "дублирующий текст не дописан");

// 7. chooseAuthority не понижает
assert.equal(chooseAuthority("user_approved", "agent_proposal"), "user_approved");
assert.equal(chooseAuthority("agent_proposal", "verified_result"), "verified_result");

// 8. История иммутабельна: ревизия 1 не перезаписана
const hist = noteHistory(r1.id);
assert.ok(hist.length >= 2, "≥2 ревизии в истории");
assert.equal(hist[0].revision, 1);
assert.ok(hist.some(h => h.operation === "created"));

// 9. Статус + не понижение authority
setNoteStatus(r1.id, "active");
assert.equal(findNote(r1.id).meta.status, "active");

// 10. Смена темы: НОВЫЙ факт создаёт отдельный нейрон
const other = writeNote({ kind: "fact", project: "global", title: "Часовой пояс", text: "Владелец в часовом поясе Europe/Moscow", eventId: "ev-4" });
assert.notEqual(other.id, r1.id);
assert.equal(db.prepare("SELECT COUNT(*) n FROM neurons").get().n, 2);

console.log("MEMORY STORE OK — нейронов:", db.prepare("SELECT COUNT(*) n FROM neurons").get().n, "| ревизий #1:", hist.length);
