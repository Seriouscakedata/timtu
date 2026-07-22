// Регрессия сжатой памяти роутера: релевантное — в подсказку, шум — нет, worklog — нет.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-routermem");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { metaSet } = await import("../src/lib/db.js");
const { writeNote } = await import("../src/lib/memory/store.js");
const { ensureNoteVectors, embeddingsAvailable } = await import("../src/lib/memory/embeddings.js");
const { allActiveRows } = await import("../src/lib/memory/index-db.js");
const { routerMemoryHint } = await import("../src/lib/brain.js");
const { buildRouterPrompt } = await import("../src/prompts.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

if (!embeddingsAvailable()) { console.log("SKIP: нет эмбеддингов"); process.exit(0); }

writeNote({ kind: "project", title: "Работа: Мурлампа", summary: "Проект умной лампы-котика: прототип, бюджет 30 тысяч", text: "лампа-котик прототип", status: "active", authority: "verified_result" });
writeNote({ kind: "preference", title: "Презентации только в PDF", summary: "Сдавать презентации в PDF", text: "pdf", status: "active", authority: "user_approved" });
writeNote({ kind: "worklog", title: "Мурлампа: правка отступа", summary: "фоновый след про лампу и мурлампу прототип", text: "шаг", status: "active", authority: "background_summary" });
await ensureNoteVectors(allActiveRows({}));

// 1) Релевантный запрос → работа в подсказке; worklog отфильтрован.
let h = await routerMemoryHint("давай продолжим мурлампу, что там с прототипом");
console.log("   подсказка:", h.replace(/\s+/g, " ").slice(0, 160));
assert(/Мурлампа/.test(h) && /ИЗ ПАМЯТИ/.test(h), "работа в подсказке");
assert(!/правка отступа/.test(h), "worklog не подтянут");
console.log("[1] релевантное в подсказке, worklog отсеян: OK");

// 2) Нерелевантный смолток → подсказка пуста (шум не тянем).
h = await routerMemoryHint("привет! как дела?");
assert(!/Мурлампа/.test(h), "смолток не тянет проект: " + (h || "(пусто)"));
console.log("[2] смолток — без шума: OK");

// 3) Подсказка рендерится в промпт роутера.
const rp = buildRouterPrompt({ text: "продолжим мурлампу", history: "", pendingClarifications: [], activeTasks: [], projects: [], memoryHint: await routerMemoryHint("продолжим мурлампу") });
assert(/ИЗ ПАМЯТИ/.test(rp) && /Мурлампа/.test(rp), "блок в промпте роутера");
console.log("[3] подсказка в промпте роутера: OK");

console.log("ROUTERMEM OK");
process.exit(0);
