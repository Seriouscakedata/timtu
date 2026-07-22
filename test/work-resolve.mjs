// Регрессия резолвинга ссылок на работы: решение (decideReference) + поиск+итерации.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-wresolve");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_PROJECTS_DIR = path.join(DATA, "projects");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });
const { decideReference } = await import("../src/lib/brain.js");
const { emitEvent, processPendingEvents } = await import("../src/lib/memory/events.js");
const { resolveWorkReference } = await import("../src/lib/memory/work-resolve.js");
const { findNote } = await import("../src/lib/memory/store.js");
const { metaSet } = await import("../src/lib/db.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// ── decideReference: все 4 ветки правил владельца (синтетические кандидаты) ──
const iter = (name, note, current = true) => ({ file: `C:/w/${name}`, name, note, date: new Date().toISOString(), current });
// нет кандидатов → clarify «не нашёл»
assert.equal(decideReference([], { query: "постер" }).action, "clarify");
// свежая работа + один вариант → proceed
let d = decideReference([{ title: "Кот", ageMin: 30, score: 100, iterations: [iter("cat.png", "кот-клоун")] }], { freshMin: 240 });
assert.equal(d.action, "proceed"); assert(/cat\.png/.test(d.appendPrompt), "путь вписан");
// свежая работа + НЕСКОЛЬКО вариантов → clarify «какой вариант»
d = decideReference([{ title: "Кот", ageMin: 30, score: 100, iterations: [iter("cat1.png", "в шляпе"), iter("cat2.png", "в очках")] }], { freshMin: 240 });
assert.equal(d.action, "clarify"); assert(/какой вариант/i.test(d.question), "спрашивает вариант");
// СТАРАЯ работа + один вариант → clarify-ПОДТВЕРЖДЕНИЕ (даже одну!)
d = decideReference([{ title: "Постер", ageMin: 3000, score: 100, iterations: [iter("poster.png", "космос")] }], { freshMin: 240 });
assert.equal(d.action, "clarify"); assert(/это оно\?/i.test(d.question), "подтверждение для старой работы");
// несколько близких РАЗНЫХ работ → clarify «какую работу»
d = decideReference([
  { title: "Кот", ageMin: 30, score: 100, iterations: [iter("cat.png", "кот")] },
  { title: "Кошка", ageMin: 60, score: 90, iterations: [iter("cat2.png", "кошка")] },
], { freshMin: 240 });
assert.equal(d.action, "clarify"); assert(/какую работу/i.test(d.question), "спрашивает какую работу");
console.log("[1] decideReference: все 4 ветки OK");

// ── резолвер: реальные нейроны-работы + поиск по смыслу + итерации ──
const wsA = path.join(DATA, "wa"); fs.mkdirSync(wsA, { recursive: true });
const f1 = path.join(wsA, "cat-hat.png"); fs.writeFileSync(f1, "png1");
const f2 = path.join(wsA, "cat-glasses.png"); fs.writeFileSync(f2, "png2");
emitEvent({ type: "task_completion", payload: { title: "Кот в шляпе", summary: "нарисован кот в цилиндре", project: "kot", files: [f1], workspace: wsA, taskId: 101 } });
await processPendingEvents();
emitEvent({ type: "task_completion", payload: { title: "Кот в очках", summary: "вариант кота в очках", project: "kot", files: [f2], workspace: wsA, taskId: 102 } });
await processPendingEvents();
// вторая, несвязанная работа
const wsB = path.join(DATA, "wb"); fs.mkdirSync(wsB, { recursive: true });
const f3 = path.join(wsB, "poster.png"); fs.writeFileSync(f3, "png3");
emitEvent({ type: "task_completion", payload: { title: "Постер про космос", summary: "постер о космосе", project: "poster-kosmos", files: [f3], workspace: wsB, taskId: 103 } });
await processPendingEvents();

const wnKot = findNote("project.global.work-kot");
assert(wnKot, "нейрон-работа кота создан");
assert.equal(wnKot.meta.kind, "project");
assert((wnKot.meta.evidence || []).length >= 2, "две ИТЕРАЦИИ (шляпа+очки) в одной работе");
console.log("[2] нейрон-работа с итерациями (2 варианта): OK");

const res = await resolveWorkReference({ query: "кот, которого мы рисовали", timeHint: "" });
assert(res.candidates.length >= 1, "поиск нашёл работу по смыслу");
assert.equal(res.candidates[0].slug, "kot", "верхний кандидат — работа кота");
assert(res.candidates[0].iterations.length >= 2, "у кандидата видны обе итерации");
console.log("[3] resolveWorkReference по смыслу + итерации: OK");

// связка: кандидат кота с 2 итерациями → решение = clarify «какой вариант»
const dd = decideReference(res.candidates.filter((c) => c.slug === "kot"), { freshMin: 240 });
assert.equal(dd.action, "clarify"); assert(/шляп|очк|вариант/i.test(dd.question), "переспрос по вариантам кота");
console.log("[4] поиск→решение (несколько итераций → переспрос): OK");

console.log("WORK-RESOLVE OK");
process.exit(0);
