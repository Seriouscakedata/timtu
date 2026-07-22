// ЖИВОЙ e2e — точный сценарий владельца: «Сненерируй изображение кота клоуна» (опечатка!)
// → должен стать задачей БЕЗ переспроса; затем «поменяй шапочку» → должен НАЙТИ файл и доработать.
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/memory-continuity/data-cate2e";
process.env.TIMTU_MEMORY_DIR = process.env.TIMTU_DATA_DIR + "/memory";
process.env.TIMTU_CORE_DIR = process.env.TIMTU_DATA_DIR + "/core";
process.env.TIMTU_WORKSPACE_DIR = process.env.TIMTU_DATA_DIR + "/ws";
process.env.TIMTU_PROJECTS_DIR = process.env.TIMTU_DATA_DIR + "/projects";
process.env.TIMTU_CODEX_HOME = process.env.TIMTU_DATA_DIR + "/.codex-home";
process.env.TIMTU_EMBEDDINGS = "0";
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_MEMORY_NO_SWEEP = "1";

import fs from "node:fs";
const { routeMessage } = await import("../src/lib/brain.js");
const { createTask, startTask, getTask } = await import("../src/timtu.js");
const { db, metaSet, recentArtifacts } = await import("../src/lib/db.js");
const { logTurn } = await import("../src/lib/dialogue.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// ── Шаг 1: маршрутизация с опечаткой — БЕЗ переспроса «задача или обсуждаем» ──
logTurn("9", "owner", "Привет");
logTurn("9", "timtu", "Привет! Чем займёмся?");
const r1 = await routeMessage("9", "Сненерируй изображение кота клоуна");
console.log("[шаг 1] kind:", r1.kind, r1.task ? `| title: ${r1.task.title}` : `| reply: ${(r1.reply||"").slice(0,80)}`);
if (r1.kind !== "task") { console.log("ПРОВАЛ: опечатка снова привела к переспросу"); process.exit(1); }

// ── Шаг 2: выполняем генерацию ──
logTurn("9", "owner", "Сненерируй изображение кота клоуна");
const t1 = createTask({ text: r1.task.prompt, chatId: "9", messageId: 31, updateId: null, title: r1.task.title, tier: "default" });
console.log("[шаг 2] задача #" + t1.id + " создана, выполняю…");
await startTask(t1.id);
const f1 = getTask(t1.id);
const arts = recentArtifacts("9", 5);
console.log("[шаг 2] статус:", f1.status, "| артефактов записано:", arts.length);
for (const a of arts) console.log("   ", a.abs_path, a.superseded_by ? "(устар.)" : "(актуальный)");
if (f1.status !== "succeeded" || !arts.length) { console.log("ПРОВАЛ шага 2"); process.exit(1); }

// ── Шаг 3: «поменяй шапочку» — маршрутизация и выполнение с найденным файлом ──
const r2 = await routeMessage("9", "поменяй у кота шапочку на другую, но только шапочку");
console.log("[шаг 3] kind:", r2.kind, r2.task ? `| title: ${r2.task.title}` : `| reply: ${(r2.reply||"").slice(0,80)}`);
const prompt2 = r2.kind === "task" ? r2.task.prompt : "поменяй у кота шапочку на другую, но только шапочку";
const t2 = createTask({ text: prompt2, chatId: "9", messageId: 32, updateId: null, title: "Поменять шапочку кота", tier: "default" });
console.log("[шаг 3] задача #" + t2.id + " создана, выполняю…");
await startTask(t2.id);
const f2 = getTask(t2.id);
console.log("[шаг 3] статус:", f2.status, "| workspace:", f2.workspace);
console.log("   итог:", (f2.result_summary || f2.error || "").slice(0, 240));
const sameWs = f2.workspace === f1.workspace;
console.log("   каталог переиспользован:", sameWs ? "ДА" : "НЕТ (" + f1.workspace + " vs " + f2.workspace + ")");
const arts2 = recentArtifacts("9", 6);
console.log("   артефакты теперь:");
for (const a of arts2) console.log("   ", a.abs_path, a.superseded_by ? "(устар.)" : "(актуальный)");

console.log("\n--- ИТОГ ---");
console.log("шаг 1 (опечатка → задача, без переспроса):", r1.kind === "task" ? "OK" : "ПРОВАЛ");
console.log("шаг 2 (генерация + артефакт записан):", f1.status === "succeeded" && arts.length ? "OK" : "ПРОВАЛ");
console.log("шаг 3 (правка нашла файл и выполнилась):", f2.status === "succeeded" ? "OK" : "ПРОВАЛ");
process.exit(0);
