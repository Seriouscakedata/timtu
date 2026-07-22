// ЖИВОЙ e2e работ: роутер сам заводит работу, правка резолвится в ТУ ЖЕ работу (без regex),
// диалог находит работу по смыслу через память.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-works-e2e");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_PROJECTS_DIR = path.join(DATA, "projects");
process.env.TIMTU_WORKSPACE_DIR = path.join(DATA, "ws");
process.env.TIMTU_CODEX_HOME = path.join(DATA, ".codex-home");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_MEMORY_NO_SWEEP = "1";

import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });
const { routeMessage } = await import("../src/lib/brain.js");
const { createTask, startTask, getTask } = await import("../src/timtu.js");
const { metaSet } = await import("../src/lib/db.js");
const { logTurn } = await import("../src/lib/dialogue.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// Шаг 1: новая созидательная задача → роутер ДОЛЖЕН завести работу (project непустой).
const r1 = await routeMessage("9", "Напиши короткое стихотворение про кота-моряка и сохрани в файл");
console.log("[шаг1] kind:", r1.kind, "| project:", JSON.stringify(r1.task?.project || ""));
if (r1.kind !== "task" || !r1.task.project) { console.log("ПРОВАЛ: роутер не завёл работу"); process.exit(1); }
logTurn("9", "owner", "Напиши короткое стихотворение про кота-моряка и сохрани в файл");
const t1 = createTask({ text: r1.task.prompt, chatId: "9", messageId: 11, updateId: null, title: r1.task.title, tier: "default", project: r1.task.project });
await startTask(t1.id);
const f1 = getTask(t1.id);
console.log("[шаг1] статус:", f1.status, "| работа:", f1.project_slug, "| ws:", f1.workspace);
logTurn("9", "timtu", "[итог задачи] выполнена: стихотворение сохранено", t1.id);

// Шаг 2: правка БЕЗ слова «стихотворение-файл-путь» подробностей — роутер должен вернуть ТУ ЖЕ работу из списка.
const r2 = await routeMessage("9", "добавь туда вторую строфу про шторм");
console.log("[шаг2] kind:", r2.kind, "| project:", JSON.stringify(r2.task?.project || ""));
const sameWork = r2.kind === "task" && r2.task.project === r1.task.project;
const t2 = createTask({ text: r2.kind === "task" ? r2.task.prompt : "добавь вторую строфу про шторм в стихотворение", chatId: "9", messageId: 12, updateId: null, title: "Вторая строфа", tier: "default", project: r2.task?.project || r1.task.project });
await startTask(t2.id);
const f2 = getTask(t2.id);
console.log("[шаг2] статус:", f2.status, "| работа:", f2.project_slug, "| тот же ws:", f2.workspace === f1.workspace);

// Шаг 3: диалог «что там с той работой?» — всегда-сверка должна подтянуть нейрон-состояние работы.
const { preparePlannerMemory } = await import("../src/lib/memory/gate.js");
const ctx = await preparePlannerMemory({ mode: "focused", query: "что там со стихотворением про кота-моряка", project: "global", strict: true });
console.log("[шаг3] память нашла работу:", ctx.used.length > 0, "| top:", ctx.top);
if (ctx.text) console.log("   контекст:", ctx.text.split("\n").slice(0, 3).join(" | ").slice(0, 200));

console.log("\n--- ИТОГ ---");
console.log("шаг1 (роутер завёл работу + задача ок):", r1.task.project && f1.status === "succeeded" ? "OK" : "ПРОВАЛ");
console.log("шаг2 (правка → ТА ЖЕ работа, тот же каталог, ок):", sameWork && f2.status === "succeeded" && f2.workspace === f1.workspace ? "OK" : `ПРОВАЛ (sameWork=${sameWork}, status=${f2.status}, sameWs=${f2.workspace === f1.workspace})`);
console.log("шаг3 (диалог находит работу по смыслу):", ctx.used.length > 0 ? "OK" : "ПРОВАЛ");
process.exit(0);
