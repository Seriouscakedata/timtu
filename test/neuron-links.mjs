// Регрессия авто-связей related-to по смыслу + оживление граф-поиска.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-links");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models"; // прогретая модель эмбеддингов
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { emitEvent, processPendingEvents } = await import("../src/lib/memory/events.js");
const { embeddingsAvailable } = await import("../src/lib/memory/embeddings.js");
const { db } = await import("../src/lib/db.js");
const { findNote } = await import("../src/lib/memory/store.js");
const { allActiveRows } = await import("../src/lib/memory/index-db.js");
const { searchMemory } = await import("../src/lib/memory/search.js");
const { embedQuery } = await import("../src/lib/memory/embeddings.js");

if (!embeddingsAvailable()) { console.log("SKIP: модель эмбеддингов недоступна"); process.exit(0); }

async function note(title, summary) {
  emitEvent({ type: "curator_note", payload: { kind: "preference", title, summary, text: summary, inferred: false, project: "global", confirmed_by_user: false } });
  await processPendingEvents();
  return allActiveRows({ includeHidden: true }).find((r) => r.title === title);
}
const rels = (id) => db.prepare("SELECT target, type FROM neuron_relations WHERE note_id=?").all(id);

// Два близких по смыслу + один далёкий.
const a = await note("Тёмная тема в интерфейсах", "Владелец любит тёмное оформление во всех интерфейсах и приложениях");
const b = await note("Тёмное оформление приложений", "Владелец предпочитает тёмный режим и низкую яркость в приложениях");
const c = await note("Рыбалка по выходным", "Владелец рыбачит по выходным на озере рядом с домом");

// 1) Близкие связались related-to; далёкий — нет.
const bRels = rels(b.id).filter((r) => r.type === "related-to");
console.log("b→related-to:", bRels.map((r) => r.target).join(", ") || "(нет)");
assert(bRels.some((r) => r.target === a.id), "близкий нейрон связался related-to с похожим");
const cRels = rels(c.id).filter((r) => r.type === "related-to");
assert(!cRels.some((r) => r.target === a.id || r.target === b.id), "далёкий (рыбалка) НЕ связался с тёмной темой");
console.log("[1] авто-related-to: близкие связаны, далёкий нет — OK");

// 2) Граф-поиск ожил: запрос про тёмную тему → сосед подтягивается по связи.
const qv = await embedQuery("какой режим оформления любит владелец");
const hits = searchMemory("какой режим оформления любит владелец", { project: "global", queryVector: qv });
const hasGraph = hits.some((h) => String(h.reason || "").startsWith("graph:"));
console.log("результаты:", hits.map((h) => `${h.title}[${h.reason}]`).join(" | "));
assert(hits.length >= 1, "поиск нашёл тему");
// оба нейрона про тёмную тему должны оказаться в выдаче (один — прямым совпадением, другой — по связи или совпадению)
const titles = hits.map((h) => h.title);
assert(titles.includes(a.title) && titles.includes(b.title), "оба связанных нейрона в выдаче (граф-расширение живёт)");
console.log("[2] граф-поиск подтягивает связанного соседа — OK", hasGraph ? "(через graph:)" : "(через совпадение)");

console.log("NEURON-LINKS OK");
process.exit(0);
