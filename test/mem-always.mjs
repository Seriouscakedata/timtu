// Регрессия «всегда-тихая-сверка»: strict-порог подмешивает ТОЛЬКО реальные совпадения.
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/mem-always/data-always";
process.env.TIMTU_MEMORY_DIR = process.env.TIMTU_DATA_DIR + "/memory";
process.env.TIMTU_CORE_DIR = process.env.TIMTU_DATA_DIR + "/core";
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models"; // прогретая модель эмбеддингов из прод-кэша
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
// src — ТОЛЬКО динамически (после env), иначе config возьмёт боевой путь (была утечка).
const { writeNote } = await import("../src/lib/memory/store.js");
const { allActiveRows } = await import("../src/lib/memory/index-db.js");
const { ensureNoteVectors, embeddingsAvailable } = await import("../src/lib/memory/embeddings.js");
const { buildContext } = await import("../src/lib/memory/context.js");

if (!embeddingsAvailable()) { console.log("SKIP: модель эмбеддингов недоступна"); process.exit(0); }

// Засеваем пару нейронов + эмбеддинги.
writeNote({ kind: "preference", title: "Формат презентаций", summary: "Владелец любит короткие деловые слайды 16:9 без анимации", text: "деловой минимализм", authority: "user_approved", status: "active" });
writeNote({ kind: "idea", title: "Проект «Тихая полка»", summary: "Приложение-полка для отложенного чтения статей без уведомлений", text: "тихое чтение", authority: "verified_result", status: "active" });
await ensureNoteVectors(allActiveRows({}));

// 1) Релевантный вопрос → strict подмешивает.
const hit = await buildContext({ mode: "focused", query: "какой формат презентаций я люблю", project: "global", strict: true });
console.log("релевантный: top=" + hit.top + " used=" + hit.used.length);
assert(hit.used.length >= 1, "релевантный вопрос ДОЛЖЕН подмешать память");
assert(/Формат презентаций/.test(hit.text), "подмешан правильный нейрон");

// 2) Нерелевантный вопрос → strict НЕ подмешивает (шум отсечён).
const miss = await buildContext({ mode: "focused", query: "какая завтра погода в москве и пробки", project: "global", strict: true });
console.log("нерелевантный: top=" + miss.top + " used=" + miss.used.length);
assert.equal(miss.used.length, 0, "нерелевантный вопрос НЕ должен подмешивать (случайное отсечено)");

// 3) Смолток → strict НЕ подмешивает.
const smalltalk = await buildContext({ mode: "focused", query: "привет как дела", project: "global", strict: true });
console.log("смолток: top=" + smalltalk.top + " used=" + smalltalk.used.length);
assert.equal(smalltalk.used.length, 0, "смолток не должен тянуть память");

// 4) Нестрогий (deep-recall) — инклюзивнее: даже при более слабом совпадении даёт топ-кластер.
const inclusive = await buildContext({ mode: "deep", query: "расскажи про полку для чтения", project: "global", strict: false });
console.log("deep-recall: top=" + inclusive.top + " used=" + inclusive.used.length);
assert(inclusive.used.length >= 1, "явный deep-recall инклюзивнее — находит тему");

console.log("MEM-ALWAYS OK");
process.exit(0);
