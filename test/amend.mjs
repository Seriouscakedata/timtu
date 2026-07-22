// Регрессия правок на лету: очередь правок + довводная (детерминированная часть).
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-amend");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { db, addAmendment, pendingAmendments, drainAmendments } = await import("../src/lib/db.js");
const { buildAmendmentPrompt } = await import("../src/prompts.js");

// 1) Очередь: добавление, статусы, идемпотентный drain.
addAmendment(101, "замени третий слайд на слайд про Луну", "critical");
addAmendment(101, "добавь аннотации к каждому слайду", "soft");
addAmendment(102, "чужая задача", "soft");
assert.equal(pendingAmendments(101).length, 2, "две правки в очереди задачи 101");
assert.equal(pendingAmendments(101)[0].urgency, "critical", "critical сохранён");
const drained = drainAmendments(101);
assert.equal(drained.length, 2, "drain забрал обе");
assert.equal(pendingAmendments(101).length, 0, "очередь пуста после drain");
assert.equal(drainAmendments(101).length, 0, "повторный drain пуст (идемпотентность)");
assert.equal(pendingAmendments(102).length, 1, "чужая задача не тронута");
console.log("[1] очередь правок (add/pending/drain): OK");

// 2) Неизвестный urgency нормализуется в soft.
addAmendment(103, "текст", "weird");
assert.equal(pendingAmendments(103)[0].urgency, "soft", "неизвестный urgency → soft");
console.log("[2] нормализация urgency: OK");

// 3) Довводная: не «начни с нуля», а «примени к сделанному»; все правки в тексте.
const p = buildAmendmentPrompt(drained);
assert(/НЕ начинай с нуля/i.test(p), "запрет начинать с нуля");
assert(/про Луну/.test(p) && /аннотации/.test(p), "обе правки в довводной");
assert(/ПОЛНЫЙ финальный результат/i.test(p), "требование полного результата");
console.log("[3] buildAmendmentPrompt: OK");

console.log("AMEND OK");
process.exit(0);
