// Регрессия «память видит свои файлы» + закалка резолвера (инцидент кота-клоуна).
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-filevis");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { metaSet } = await import("../src/lib/db.js");
const { emitEvent, processPendingEvents } = await import("../src/lib/memory/events.js");
const { findNote } = await import("../src/lib/memory/store.js");
const { decideReference } = await import("../src/lib/brain.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// ── 1) Нормализация путей: относительный файл + workspace → абсолютный в итерациях ──
const ws = path.join(DATA, "task-x"); fs.mkdirSync(path.join(ws, "out"), { recursive: true });
fs.writeFileSync(path.join(ws, "out", "cat.png"), "png");
emitEvent({ type: "task_completion", payload: { title: "Кот-клоун изображение", summary: "сгенерирован кот",
  project: "kot-kloun", files: ["out/cat.png", "out/missing.png"], workspace: ws, taskId: 900 } });
await processPendingEvents();
const wn = findNote("project.global.work-kot-kloun");
assert(wn, "работа-нейрон создан");
const iters = wn.meta.evidence || [];
assert.equal(iters.length, 1, "несуществующий файл отброшен");
assert(path.isAbsolute(iters[0].file), "путь абсолютный");
assert(fs.existsSync(iters[0].file), "файл реально существует");
console.log("[1] нормализация путей (отн→абс, несуществующие вон):", iters[0].file, "— OK");

// ── 2) Антицикл: работа-цель задачи исключается из кандидатов ──
const mk = (slug, title, file, score, ageMin = 30) => ({ slug, title, score, ageMin, iterations: [{ file, name: file.split("/").pop(), note: title, date: new Date().toISOString(), current: true }] });
// сценарий инцидента: единственный кандидат — сама редактируемая презентация (PDF)
let d = decideReference([mk("prezentaciya-kotov", "Презентация котов", "C:/w/prez.pdf", 60)],
  { freshMin: 240, query: "сгенерированный кот-клоун", excludeSlug: "prezentaciya-kotov" });
assert.equal(d.action, "clarify", "циклическая ссылка → переспрос, а не подстановка");
assert(/не нашёл/i.test(d.question), "честное «не нашёл»");
console.log("[2] антицикл (редактируемая работа исключена): OK");

// ── 3) Тип файла: на «фото» PDF не подставляется ──
d = decideReference([mk("prez", "Презентация котов", "C:/w/prez.pdf", 60)],
  { freshMin: 240, query: "фото кота, которое генерил" });
assert.equal(d.action, "clarify", "PDF на запрос фото → переспрос");
assert(/изображение/.test(d.question) && /картинок в них нет/.test(d.question), "объясняет: работы есть, картинок нет");
// а с настоящей картинкой — proceed
d = decideReference([mk("kot", "Кот-клоун", "C:/w/cat.png", 60)], { freshMin: 240, query: "фото кота, которое генерил" });
assert.equal(d.action, "proceed", "картинка на запрос фото → выполнить");
assert(/cat\.png/.test(d.appendPrompt), "подставлен именно PNG");
console.log("[3] тип файла (фото ≠ PDF): OK");

// ── 4) Порог: мусорное совпадение → «не нашёл» ──
d = decideReference([mk("sluchajnaya", "Случайная работа", "C:/w/x.png", 4)], { freshMin: 240, query: "тот самый логотип" });
assert.equal(d.action, "clarify", "score ниже порога → переспрос");
console.log("[4] порог совпадения: OK");

// ── 5) Смешанный: цель исключена, НАСТОЯЩИЙ кот найден → proceed с котом (жизнь после фикса) ──
d = decideReference([
  mk("prezentaciya-kotov", "Презентация котов", "C:/w/prez.pdf", 70),
  mk("kot-kloun", "Кот-клоун изображение", "C:/w/cat-clown.png", 40),
], { freshMin: 240, query: "сгенерированный кот-клоун", excludeSlug: "prezentaciya-kotov" });
assert.equal(d.action, "proceed", "после исключения цели остаётся кот → выполнить");
assert(/cat-clown\.png/.test(d.appendPrompt), "подставлен файл кота");
console.log("[5] инцидент-сценарий после фикса (кот побеждает): OK");

// ── 6) Инцидент #23 «покажи кота»: намерение НЕ «вставить внутрь» → цель НЕ исключается ──
const { detectEmbedIntent } = await import("../src/lib/brain.js");
assert.equal(detectEmbedIntent("Обновить презентацию, добавив в неё ранее сгенерированного кота"), true, "«добавь в» = embed");
assert.equal(detectEmbedIntent("Покажи владельцу ранее сгенерированное изображение кота-клоуна"), false, "«покажи» ≠ embed");
assert.equal(detectEmbedIntent("Заменить шапочку у кота-клоуна на красную"), false, "«замени у него» ≠ embed");
// без embed-намерения роутер назначил проектом самого кота → кот ОСТАЁТСЯ и побеждает
d = decideReference([
  mk("kot-kloun", "Кот-клоун (изображение)", "C:/w/cat-clown.png", 35),
  mk("prezentaciya-kotov", "Презентация котов", "C:/w/prez.pdf", 15),
], { freshMin: 240, query: "изображение кота-клоуна", excludeSlug: null }); // intent=false → excludeSlug не передан
assert.equal(d.action, "proceed", "«покажи»: кот не исключён и побеждает");
assert(/cat-clown\.png/.test(d.appendPrompt), "подставлен кот");
console.log("[6] инцидент #23 (покажи → цель не исключается): OK");

// ── 7) «Добавь строфу в стих, который писал»: embed есть, но цель = ссылка → страховка возвращает её ──
d = decideReference([mk("stih-o-kote", "Стих о коте-моряке", "C:/w/stih.txt", 40)],
  { freshMin: 240, query: "стих который писал", excludeSlug: "stih-o-kote" });
assert.equal(d.action, "proceed", "цель покрывает ссылку → не опустошаем, работаем с ней");
assert(/stih\.txt/.test(d.appendPrompt), "подставлен стих");
// а в сценарии PDF-кота название цели НЕ покрывает ссылку → исключение остаётся
d = decideReference([mk("prezentaciya-kotov", "Презентация котов", "C:/w/prez.pdf", 60)],
  { freshMin: 240, query: "сгенерированный ранее клоун", excludeSlug: "prezentaciya-kotov" });
assert.equal(d.action, "clarify", "цель НЕ покрывает ссылку → честное «не нашёл»");
console.log("[7] страховка от опустошения (стих=цель ✓, PDF-кот ✗): OK");

console.log("FILEVIS OK");
process.exit(0);
