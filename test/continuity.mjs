// Регрессия memory-continuity: артефакты, детальные нейроны, evidence, императив, непрерывность каталога.
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/memory-continuity/data-conttest";
process.env.TIMTU_MEMORY_DIR = process.env.TIMTU_DATA_DIR + "/memory";
process.env.TIMTU_CORE_DIR = process.env.TIMTU_DATA_DIR + "/core";
process.env.TIMTU_WORKSPACE_DIR = process.env.TIMTU_DATA_DIR + "/ws";
process.env.TIMTU_PROJECTS_DIR = process.env.TIMTU_DATA_DIR + "/projects";
process.env.TIMTU_CODEX_HOME = process.env.TIMTU_DATA_DIR + "/.codex-home";
process.env.TIMTU_EMBEDDINGS = "0";
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_MEMORY_NO_SWEEP = "1";

import assert from "node:assert";
import fs from "node:fs";
// Чистый лист: без rm артефакты копятся между прогонами (флейк «6 вместо 2»).
try { fs.rmSync(process.env.TIMTU_DATA_DIR, { recursive: true, force: true }); } catch {}
fs.mkdirSync(process.env.TIMTU_DATA_DIR, { recursive: true });

const { recordArtifact, recentArtifacts, metaSet } = await import("../src/lib/db.js");
const { emitEvent, processPendingEvents } = await import("../src/lib/memory/events.js");
const { findNote } = await import("../src/lib/memory/store.js");
const { allActiveRows } = await import("../src/lib/memory/index-db.js");
const { looksImperative } = await import("../src/lib/brain.js");
const { createTask, resolveWorkspace, updateTask } = await import("../src/timtu.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// 1) Артефакты: запись + актуальность (новая версия того же имени вытесняет старую).
recordArtifact({ chatId: "9", taskId: 1, absPath: "C:\\timtu\\projects\\task-1\\out\\cat.png", note: "кот-клоун v1" });
recordArtifact({ chatId: "9", taskId: 2, absPath: "C:\\timtu\\projects\\task-2\\out\\cat.png", note: "кот-клоун v2 (новая шапка)" });
const arts = recentArtifacts("9", 10);
assert.equal(arts.length, 2, "оба артефакта в реестре");
const current = arts.filter((a) => a.superseded_by == null);
assert.equal(current.length, 1, "актуальный ровно один");
assert(current[0].abs_path.includes("task-2"), "актуальный — последний (v2)");
console.log("[1] артефакты + актуальность: OK");

// 2) Детальные нейроны: curator_note с details → нейрон хранит досье.
emitEvent({ eventId: "test.detail.1", type: "curator_note", payload: {
  kind: "idea", title: "Идея: бот-рыболов", project: "global",
  text: "Владелец хочет бота-рыболова: телеграм-бот, который каждое утро присылает прогноз клёва по озеру рядом с домом, с учётом погоды и давления.",
  details: [
    { category: "суть", text: "Прогноз клёва каждое утро в 6:30 по озеру рядом с домом", importance: "core" },
    { category: "причина", text: "Владелец рыбачит по выходным и не хочет вручную сверять давление и ветер", importance: "core" },
    { category: "ограничение", text: "Только бесплатные источники погоды", importance: "supporting" },
  ],
} });
await processPendingEvents();
const ideaRow = allActiveRows({ includeHidden: true }).find((r) => r.title === "Идея: бот-рыболов");
assert(ideaRow, "нейрон-идея создан");
const idea = findNote(ideaRow.id);
assert.equal((idea.meta.details || []).length, 3, "детали сохранены (3)");
assert(idea.meta.details.some((d) => d.importance === "core" && /6:30/.test(d.text)), "конкретика в деталях на месте");
console.log("[2] детальные нейроны (details через конвейер): OK");

// 3) task_completion с файлами → worklog с путями в теле и evidence.
// Файл — НАСТОЯЩИЙ: события теперь отбрасывают несуществующие пути (фикс инцидента кота).
const contWs = process.env.TIMTU_DATA_DIR + "/task-1";
fs.mkdirSync(contWs + "/out", { recursive: true });
fs.writeFileSync(contWs + "/out/cat.png", "png");
emitEvent({ eventId: "test.tc.1", type: "task_completion", payload: {
  title: "Картинка кота", summary: "Сгенерирован кот-клоун", project: "global",
  files: [contWs.replace(/\//g, "\\") + "\\out\\cat.png"], workspace: contWs, taskId: 1,
} });
await processPendingEvents();
const wlRow = allActiveRows({ includeHidden: true }).find((r) => r.kind === "worklog" && r.title === "Картинка кота");
assert(wlRow, "worklog создан");
const wl = findNote(wlRow.id);
assert(/cat\.png/.test(wl.body), "путь к файлу вшит в тело worklog");
assert((wl.meta.evidence || []).some((e) => e.file.includes("cat.png") && e.current !== false), "evidence с актуальным файлом");
console.log("[3] worklog с путями + evidence: OK");

// 4) Императив-страховка: явные действия — императив, болтовня — нет.
assert(looksImperative("Сненерируй изображение кота клоуна"), "опечатка «сненерируй» распознана");
assert(looksImperative("сделай презентацию про марс"), "сделай = императив");
assert(!looksImperative("как дела?"), "смолток — не императив");
assert(!looksImperative("мне нравится идея"), "мнение — не императив");
console.log("[4] императив-страховка: OK");

// 5) Непрерывность каталога: правка переиспользует workspace прошлой задачи.
const t1 = createTask({ text: "Нарисуй кота", chatId: "9", messageId: 21, updateId: null });
const ws1 = resolveWorkspace(t1); // создаст projects/task-N
updateTask(t1.id, { status: "succeeded", workspace: ws1.workspace });
const t2 = createTask({ text: "поменяй у кота шапочку на другую, но только шапочку", chatId: "9", messageId: 22, updateId: null });
const ws2 = resolveWorkspace(t2);
assert.equal(ws2.workspace, ws1.workspace, "правка получила ТОТ ЖЕ каталог, а не новый пустой");
const t3 = createTask({ text: "Сделай сайт про космос", chatId: "9", messageId: 23, updateId: null });
const ws3 = resolveWorkspace(t3);
assert.notEqual(ws3.workspace, ws1.workspace, "новая независимая задача — новый каталог");
console.log("[5] непрерывность каталога: OK");

console.log("CONTINUITY OK");
process.exit(0);
