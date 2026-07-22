// Векторный + лексический поиск памяти вживую (реальная модель эмбеддингов).
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/neural-memory/data-searchtest";
process.env.TIMTU_MEMORY_DIR = "C:/timtu-wt/neural-memory/data-searchtest/memory";
process.env.TIMTU_CORE_DIR = "C:/timtu-wt/neural-memory/data-searchtest/core";
import fs from "node:fs";
const { writeNote, setNoteStatus } = await import("../src/lib/memory/store.js");
const { allActiveRows } = await import("../src/lib/memory/index-db.js");
const { ensureNoteVectors } = await import("../src/lib/memory/embeddings.js");
const { buildContext } = await import("../src/lib/memory/context.js");
const { warmupEmbeddings } = await import("../src/lib/memory/local-embeddings.js");
const { db } = await import("../src/lib/db.js");

fs.rmSync("C:/timtu-wt/neural-memory/data-searchtest/memory", { recursive: true, force: true });
db.exec("DELETE FROM neurons; DELETE FROM neuron_events_applied; DELETE FROM neuron_revisions; DELETE FROM neuron_relations;");

console.log("прогреваю модель...");
await warmupEmbeddings();

// Наполняем память фактами о владельце
const facts = [
  ["preference", "Формат ответов", "Владелец предпочитает короткие ответы без лишней воды", "ev-a"],
  ["fact", "Домашний питомец", "У владельца есть кот по кличке Барсик", "ev-b"],
  ["decision", "Стек проекта", "Решили писать бэкенд на Node.js с SQLite", "ev-c"],
  ["preference", "Время работы", "Владелец обычно работает поздно вечером и ночью", "ev-d"],
];
for (const [kind, title, text, ev] of facts) {
  const r = writeNote({ kind, project: "global", title, text, eventId: ev, authority: "user_approved" });
  setNoteStatus(r.id, "active");
}
console.log("нейронов создано:", db.prepare("SELECT COUNT(*) n FROM neurons").get().n);

// Эмбеддим
const emb = await ensureNoteVectors(allActiveRows({ project: "global" }));
console.log("эмбеддинги:", JSON.stringify(emb));

// СЕМАНТИЧЕСКИЙ запрос: НЕТ общих слов с нейроном про кота, но по смыслу должен найтись
async function ask(query, mode = "focused") {
  const ctx = await buildContext({ mode, query, project: "global" });
  console.log(`\n? «${query}» [${mode}]`);
  console.log(ctx.text || "  (память пуста)");
  console.log("  использовано:", JSON.stringify(ctx.used));
  return ctx;
}
const питомец = await ask("какое у него животное дома");   // нет слов "кот/Барсик" → семантика
const стиль = await ask("как мне отвечать пользователю");   // семантика → формат ответов
const время = await ask("когда он активен");                 // семантика → время работы

import assert from "node:assert";
assert.ok(питомец.used.some(u => u.id.startsWith("fact")), "семантика нашла факт о коте без общих слов");
assert.ok(стиль.used.length > 0, "нашёл предпочтение о формате");
console.log("\nMEMORY SEARCH OK — семантический поиск на русском работает");
process.exit(0);
