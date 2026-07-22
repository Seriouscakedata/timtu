// Регрессия «работ»: постоянный каталог, файлы работы, нейрон-состояние, возврат к старой работе.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-works");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_PROJECTS_DIR = path.join(DATA, "projects");
process.env.TIMTU_WORKSPACE_DIR = path.join(DATA, "ws");
process.env.TIMTU_EMBEDDINGS = "0";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { createTask, resolveWorkspace, updateTask } = await import("../src/timtu.js");
const { recordArtifact, workFiles, metaSet } = await import("../src/lib/db.js");
const { emitEvent, processPendingEvents } = await import("../src/lib/memory/events.js");
const { findNote } = await import("../src/lib/memory/store.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// 1) Созидательная задача с работой → ПОСТОЯННЫЙ каталог (не одноразовый task-N).
const t1 = createTask({ text: "Сгенерируй изображение кота-клоуна", chatId: "9", messageId: 1, updateId: null, project: "Кот-клоун" });
const ws1 = resolveWorkspace(t1);
assert.equal(ws1.kind, "project", "работа живёт в постоянном каталоге проекта");
assert(/kot-kloun/.test(ws1.workspace), "детерминированный slug");
updateTask(t1.id, { status: "succeeded", workspace: ws1.workspace });
console.log("[1] работа = постоянный каталог: OK");

// 2) Артефакт задачи → workFiles(slug) видит файлы ИМЕННО этой работы.
const img = path.join(ws1.workspace, "out", "cat.png");
fs.mkdirSync(path.dirname(img), { recursive: true });
fs.writeFileSync(img, "png-данные-v1");
recordArtifact({ chatId: "9", taskId: t1.id, absPath: img, note: "кот-клоун" });
const wf = workFiles(t1.project_slug);
assert.equal(wf.length, 1, "файл работы найден");
assert(wf[0].abs_path.includes("cat.png"));
console.log("[2] файлы работы (workFiles): OK");

// 3) task_completion → нейрон-состояние работы (стабильный id, active, evidence, тег «работа»).
emitEvent({ type: "task_completion", payload: { title: "Кот-клоун", summary: "Нарисован кот в шапке", project: t1.project_slug, files: [img], workspace: ws1.workspace, taskId: t1.id } });
await processPendingEvents();
const workId = `project.global.work-${t1.project_slug}`;
let wn = findNote(workId);
assert(wn, "нейрон-состояние работы создан");
assert.equal(wn.meta.status, "active");
assert(/Нарисован кот/.test(wn.meta.summary), "summary = текущее состояние");
assert((wn.meta.evidence || []).some((e) => e.file.includes("cat.png") && e.content_sha256), "evidence с файлом и sha256");
assert(wn.meta.tags.includes("работа"));
console.log("[3] нейрон-состояние работы: OK");

// 4) Продолжение работы (вторая задача) → тот же каталог; состояние ОБНОВЛЯЕТСЯ, не плодится.
const t2 = createTask({ text: "поменяй у кота шапочку", chatId: "9", messageId: 2, updateId: null, project: "Кот-клоун" });
assert.equal(t2.project_slug, t1.project_slug, "та же работа (детерминированный slug)");
const ws2 = resolveWorkspace(t2);
assert.equal(ws2.workspace, ws1.workspace, "тот же постоянный каталог");
const img2 = path.join(ws1.workspace, "out", "cat-new-hat.png");
fs.writeFileSync(img2, "png-данные-v2");
recordArtifact({ chatId: "9", taskId: t2.id, absPath: img2, note: "новая шапка" });
emitEvent({ type: "task_completion", payload: { title: "Смена шапочки", summary: "Шапочка заменена на цилиндр", project: t2.project_slug, files: [img2], workspace: ws2.workspace, taskId: t2.id } });
await processPendingEvents();
wn = findNote(workId);
assert(/Шапочка заменена/.test(wn.meta.summary), "summary работы обновился на актуальное состояние");
assert(wn.meta.revision >= 2, "ревизия выросла (обновление, не дубль)");
assert((wn.meta.evidence || []).filter((e) => e.file.includes(".png")).length >= 2, "оба файла в evidence");
assert(wn.meta.milestones.some((m) => /Смена шапочки/.test(m.title)), "веха отражает шаг работы");
console.log("[4] продолжение: тот же каталог + обновление состояния: OK");

// 5) «Старая» работа находится и после других работ (возврат по имени → тот же slug/каталог).
const t3 = createTask({ text: "Сделай стих про море", chatId: "9", messageId: 3, updateId: null, project: "Стих про море" });
resolveWorkspace(t3);
const t4 = createTask({ text: "обнови кота — добавь бабочку", chatId: "9", messageId: 4, updateId: null, project: "Кот-клоун" });
const ws4 = resolveWorkspace(t4);
assert.equal(ws4.workspace, ws1.workspace, "возврат к старой работе после другой — тот же каталог");
console.log("[5] возврат к старой работе: OK");

console.log("WORKS OK");
process.exit(0);
