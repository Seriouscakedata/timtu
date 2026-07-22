// Регрессия дисциплины больших проектов: карта (AGENTS.md) в промпте, вехи в работе-нейроне.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-bigproj");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { metaSet } = await import("../src/lib/db.js");
const { projectMapBlock, SUBMISSION_SCHEMA } = await import("../src/prompts.js");
const { emitEvent, processPendingEvents } = await import("../src/lib/memory/events.js");
const { findNote } = await import("../src/lib/memory/store.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// 1) Схема: milestone в сдаче (strict).
assert(SUBMISSION_SCHEMA.properties.milestone && SUBMISSION_SCHEMA.required.includes("milestone"), "milestone в схеме и required");
console.log("[1] milestone в схеме сдачи: OK");

// 2) Карта отсутствует → блок велит создать; карта есть → её содержимое в блоке.
const ws = path.join(DATA, "proj"); fs.mkdirSync(ws, { recursive: true });
let b = projectMapBlock(ws);
assert(/Карты проекта ещё нет. Создай AGENTS.md/.test(b), "нет карты → создать");
assert(/ОБНОВИ AGENTS.md/.test(b) && /КОМАНДЫ СБОРКИ И ПРОВЕРКИ/i.test(b), "обязанности в блоке");
assert(/memory_candidates.*decision\/invariant/s.test(b), "правило сдачи решений");
assert(/СНАЧАЛА найди все места использования/.test(b), "правило безопасных переименований");
fs.writeFileSync(path.join(ws, "AGENTS.md"), "# Карта\n- src/app.js — точка входа\n- Проверка: npm test");
b = projectMapBlock(ws);
assert(/src\/app\.js — точка входа/.test(b) && /npm test/.test(b), "содержимое карты в блоке");
assert(/НЕ перечитывай всё дерево/.test(b), "запрет на полное перечитывание");
console.log("[2] projectMapBlock (нет→создай; есть→в промпт): OK");

// 3) Веха из сдачи → слой milestones работы-нейрона; вторая задача добавляет следующую веху.
const f1 = path.join(ws, "app.js"); fs.writeFileSync(f1, "// код");
emitEvent({ type: "task_completion", payload: { title: "Каркас приложения", summary: "создан каркас", project: "bigapp", files: [f1], workspace: ws, taskId: 501, milestone: "Каркас готов" } });
await processPendingEvents();
emitEvent({ type: "task_completion", payload: { title: "Подключение API", summary: "подключён API", project: "bigapp", files: [f1], workspace: ws, taskId: 502, milestone: "API подключён" } });
await processPendingEvents();
const wn = findNote("project.global.work-bigapp");
const ms = (wn?.meta?.milestones || []).filter((m) => String(m.source_event || "").endsWith(":stage")).map((m) => m.title);
assert(ms.includes("Каркас готов") && ms.includes("API подключён"), "обе вехи в нейроне: " + JSON.stringify(ms));
console.log("[3] вехи сквозь конвейер (2 задачи → 2 вехи): OK");

// 4) Задача без вехи — слой не растёт мусором.
emitEvent({ type: "task_completion", payload: { title: "Мелкая правка", summary: "поправлен отступ", project: "bigapp", files: [f1], workspace: ws, taskId: 503, milestone: null } });
await processPendingEvents();
const ms2 = (findNote("project.global.work-bigapp")?.meta?.milestones || []).filter((m) => String(m.source_event || "").endsWith(":stage")).length;
assert.equal(ms2, 2, "пустая веха не добавляется");
console.log("[4] пустая веха не мусорит: OK");

console.log("BIGPROJ OK");
process.exit(0);
