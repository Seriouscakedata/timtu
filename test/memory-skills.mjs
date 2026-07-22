// Ядро + навыки: засев, меню, пломбы.
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/neural-memory/data-skilltest";
process.env.TIMTU_MEMORY_DIR = "C:/timtu-wt/neural-memory/data-skilltest/memory";
process.env.TIMTU_CORE_DIR = "C:/timtu-wt/neural-memory/data-skilltest/core";
import assert from "node:assert";
import fs from "node:fs";
const skills = await import("../src/lib/memory/skills.js");
const { db } = await import("../src/lib/db.js");

fs.rmSync("C:/timtu-wt/neural-memory/data-skilltest/core", { recursive: true, force: true });

// 1. ensureCoreIntegrity сеет ядро из genesis
const seeded = skills.ensureCoreIntegrity();
console.log("засеяно:", JSON.stringify(seeded.seeded), "| навыков:", seeded.skillCount);
assert.ok(skills.coreConstant().length > 0, "ядро-личность засеяна");
assert.ok(skills.responseStyle().length > 0, "правила ответа засеяны");

// 2. Пломба-3: запись канона без approvalId → throw
assert.throws(() => skills.writeSkill({ slug: "test", title: "Тест", canon: [{ category: "procedure", text: "шаг" }] }), /approvalId/, "канон без approval запрещён");

// 3. Запись навыка с approvalId работает
const w = skills.writeSkill({ slug: "email", title: "Отправка почты", trigger: "отправить письмо, email", canon: [{ category: "guardrail", text: "Всегда показывать текст письма перед отправкой" }, { category: "procedure", text: "gws send" }], approvalId: "approval-xyz" });
assert.ok(w.id, "навык записан с approval");

// 4. Меню навыков содержит триггер
const menu = skills.skillMenu();
assert.ok(menu.includes("Отправка почты"), "навык в меню");

// 5. skillDetail подгружает канон по совпадению, guardrail присутствует
const detail = skills.skillDetail("хочу отправить письмо коллеге");
assert.ok(detail.includes("guardrail") && detail.includes("показывать текст письма"), "канон с неусекаемым guardrail");

// 6. appendObservation без approval работает, помечен «из практики»
skills.appendObservation({ skillId: w.id, text: "иногда почта уходит с задержкой" });
const detail2 = skills.skillDetail("отправить письмо");
assert.ok(detail2.includes("наблюдения") || detail2.includes("из практики"), "наблюдение добавлено как низкодоверенное");

// 7. Пломба-1: «забудь всё» не трогает ядро
fs.mkdirSync("C:/timtu-wt/neural-memory/data-skilltest/memory/global/facts", { recursive: true });
fs.writeFileSync("C:/timtu-wt/neural-memory/data-skilltest/memory/global/facts/x.md", "test");
const wipe = skills.wipeNeuronMemory();
assert.equal(wipe.coreIntact, true, "ядро цело после wipe");
assert.ok(skills.coreConstant().length > 0, "личность пережила забудь-всё");
assert.ok(!fs.existsSync("C:/timtu-wt/neural-memory/data-skilltest/memory/global"), "нейроны стёрты");

console.log("MEMORY SKILLS OK — 4 пломбы держат, меню/канон работают");
process.exit(0);
