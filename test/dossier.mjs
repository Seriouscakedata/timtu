// Регрессия досье владельца: холодный старт → знакомство; факты → досье → системный промпт.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-dossier");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { metaSet } = await import("../src/lib/db.js");
const { writeNote, findNote } = await import("../src/lib/memory/store.js");
const { compileOwnerDossier, ownerDossierBlock, coldStartBlock, hasOwnerKnowledge, DOSSIER_ID } = await import("../src/lib/memory/dossier.js");
const { buildRouterPrompt } = await import("../src/prompts.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// 1) ХОЛОДНЫЙ СТАРТ: памяти нет → правило знакомства активно и попадает в промпт роутера.
assert.equal(hasOwnerKnowledge(), false, "знаний о владельце нет");
assert(/ПАМЯТЬ О ВЛАДЕЛЬЦЕ ПУСТА/.test(coldStartBlock()), "правило знакомства активно");
let rp = buildRouterPrompt({ text: "привет", history: "", pendingClarifications: [], activeTasks: [], projects: [] });
assert(/ПОЗНАКОМЬСЯ/.test(rp) && /2-3 вопроса/.test(rp), "инструкция знакомства в промпте роутера");
assert.equal(ownerDossierBlock(), "", "досье пусто");
console.log("[1] холодный старт → знакомство в системном промпте: OK");

// 2) Появились факты о владельце → досье собирается.
writeNote({ kind: "passport", title: "Владельца зовут Тимур", summary: "Обращаться на «ты», зовут Тимур", text: "т", status: "active", authority: "user_approved" });
writeNote({ kind: "preference", title: "Презентации только в PDF", summary: "Готовые презентации сдавать только в PDF", text: "т", status: "active", authority: "user_approved" });
writeNote({ kind: "fact", title: "Строит стартап про лампы", summary: "Делает умную лампу-котика", text: "т", status: "active", authority: "verified_result", tags: ["владелец"] });
let r = compileOwnerDossier();
assert(r.created, "досье создано");
assert.equal(r.facts, 3, "3 факта в досье");
const d = findNote(DOSSIER_ID);
assert.equal(d.meta.kind, "passport");
assert(d.meta.details.some((x) => /Тимур/.test(x.text)) && d.meta.details.some((x) => /PDF/.test(x.text)) && d.meta.details.some((x) => /лампу|лампы/.test(x.text)), "имя+предпочтение+факт-по-тегу в досье");
console.log("[2] досье собрано из passport+preference+тег «владелец»: OK");

// 3) Досье НЕ инъецируется в системный промпт (решение владельца: промпт — про ФОРМУ
// ответов; факты о нём приходят через припоминание). Правило знакомства ИСЧЕЗЛО.
rp = buildRouterPrompt({ text: "привет", history: "", pendingClarifications: [], activeTasks: [], projects: [] });
assert(!/ВЛАДЕЛЕЦ \(досье/.test(rp), "досье НЕ в постоянном промпте");
assert(!/ПАМЯТЬ О ВЛАДЕЛЬЦЕ ПУСТА/.test(rp), "правило знакомства снято");
assert.equal(hasOwnerKnowledge(), true);
// но досье живо как нейрон и доступно припоминанию/пульту
assert(/Тимур/.test(ownerDossierBlock()), "досье-нейрон жив и содержит факты");
console.log("[3] досье вне промпта, но живо как нейрон; знакомство снято: OK");

// 4) Идемпотентность и ЭВОЛЮЦИЯ: без изменений — skip; новый факт — ревизия досье растёт.
r = compileOwnerDossier();
assert(r.skipped, "без изменений — пересборки нет");
const revBefore = findNote(DOSSIER_ID).meta.revision;
writeNote({ kind: "preference", title: "Любит тёмную тему", summary: "Тёмное оформление во всех интерфейсах", text: "т", status: "active", authority: "user_approved" });
r = compileOwnerDossier();
assert(r.updated, "новый факт → досье пересобрано");
const after = findNote(DOSSIER_ID);
assert(after.meta.revision > revBefore, "ревизия досье выросла (эволюция знания)");
assert(after.meta.details.some((x) => /тёмн/i.test(x.text)), "новое предпочтение в досье");
console.log("[4] идемпотентность + эволюция с ревизиями: OK");

// 5) Правила ответа реально в обоих диалоговых промптах (проверка инъекции стиля).
assert(/ПРАВИЛА ОТВЕТА|Правила ответа|КАК ОТВЕЧАТЬ/.test(rp), "правила стиля в промпте роутера");
const { buildTaskPrompt } = await import("../src/prompts.js");
const tp = buildTaskPrompt({ prompt: "сделай презентацию", self_edit: 0, about_self: 0 });
assert(/ПРАВИЛА ВЫДАЧИ/.test(tp), "правила стиля переданы исполнителю");
console.log("[5] инъекция правил в роутер и исполнителя: OK");

console.log("DOSSIER OK");
process.exit(0);
