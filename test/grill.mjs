// Регрессия гриль-режима (детерминированная часть): схема сдачи, блоки промпта, миграции.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-grill");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { db } = await import("../src/lib/db.js");
const { SUBMISSION_SCHEMA, buildTaskPrompt, buildGrillContinuation, GRILL_ROUNDS_MAX } = await import("../src/prompts.js");

// 1) Схема сдачи: need_input + questions (strict: в required).
assert(SUBMISSION_SCHEMA.properties.status.enum.includes("need_input"), "need_input в enum статусов");
assert(SUBMISSION_SCHEMA.properties.questions, "поле questions есть");
assert(SUBMISSION_SCHEMA.required.includes("questions"), "questions в required (strict)");
console.log("[1] схема сдачи с need_input/questions: OK");

// 2) Миграции: колонки needs_grill/grill_rounds/pending_answer существуют.
const cols = db.prepare("PRAGMA table_info(tasks)").all().map((c) => c.name);
for (const c of ["needs_grill", "grill_rounds", "pending_answer"]) assert(cols.includes(c), `колонка ${c}`);
console.log("[2] миграции tasks: OK");

// 3) Гриль-блок в промпте исполнителя: есть при needs_grill, нет без него.
const gTask = { prompt: "Сделай лендинг кофейни", needs_grill: 1, grill_rounds: 0, self_edit: 0, about_self: 0 };
const p1 = buildTaskPrompt(gTask);
assert(/РЕЖИМ ИНТЕРВЬЮ/.test(p1) && /раунд 1 из 12/.test(p1), "гриль-блок с номером раунда");
assert(/ОДИН вопрос за раунд/.test(p1) && /2-4 конкретных варианта/.test(p1), "правила интервью");
assert(/выясни САМ/.test(p1), "правило «сам ищи факты»");
const p2 = buildTaskPrompt({ ...gTask, needs_grill: 0 });
assert(!/РЕЖИМ ИНТЕРВЬЮ/.test(p2), "без флага гриль-блока нет");
console.log("[3] гриль-блок в промпте: OK");

// 4) Кап раундов: после 12 — «строй, вопросов не задавай».
const pCap = buildTaskPrompt({ ...gTask, grill_rounds: GRILL_ROUNDS_MAX });
assert(/ИНТЕРВЬЮ ЗАВЕРШЕНО/.test(pCap) && !/РЕЖИМ ИНТЕРВЬЮ ПЕРЕД/.test(pCap), "кап раундов принуждает к сборке");
console.log("[4] кап раундов: OK");

// 5) Продолжение раунда: короткая довводная с ответом владельца + правила.
const cont = buildGrillContinuation({ ...gTask, grill_rounds: 2 }, "минимализм, тёплые тона, есть меню и карта");
assert(/ОТВЕТ ВЛАДЕЛЬЦА/.test(cont) && /тёплые тона/.test(cont), "ответ в довводной");
assert(/раунд 3 из 12/.test(cont), "номер следующего раунда");
assert(/строй результат/i.test(cont), "выход в сборку описан");
console.log("[5] довводная продолжения: OK");

console.log("GRILL OK");
process.exit(0);
