// Регрессия живых навыков: ферма кандидатов, approve-пломба, вкл/выкл, семантический матч.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-skillslive");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { db, metaSet } = await import("../src/lib/db.js");
const { writeSkill, loadSkills, setSkillStatus, skillDetailSemantic, invalidateSkillVectors } = await import("../src/lib/memory/skills.js");
const { approveSkillCandidate, rejectSkillCandidate, pendingSkillCandidates, renderCandidate } = await import("../src/lib/memory/skill-farm.js");
const { embeddingsAvailable } = await import("../src/lib/memory/embeddings.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// 1) Кандидат → approve → навык в ядре (пломба approvalId соблюдена внутри).
db.prepare(`INSERT INTO skill_candidates(slug, title, trigger, aliases_json, canon_json, source, source_note)
  VALUES('prezentacii-pdf', 'Сборка презентаций', 'Собрать презентацию для владельца', '["сделай слайды","подготовь презентацию"]',
  '[{"category":"guardrail","text":"Итог только в PDF"},{"category":"procedure","text":"Структура: титул, суть, финал"}]', 'owner', 'тест')`).run();
const cand = pendingSkillCandidates()[0];
assert(cand && /Сборка презентаций/.test(renderCandidate(cand)), "кандидат в очереди и рендерится");
const res = approveSkillCandidate(cand.id);
assert(res?.slug === "prezentacii-pdf", "approve прошёл");
const sk = loadSkills().find((s) => s.slug === "prezentacii-pdf");
assert(sk && sk.status === "active", "навык в ядре, активен");
assert(db.prepare("SELECT status FROM skill_candidates WHERE id=?").get(cand.id).status === "approved", "кандидат помечен");
console.log("[1] кандидат → approve → ядро: OK");

// 2) reject: второй кандидат отклоняется, в ядро не попадает.
db.prepare(`INSERT INTO skill_candidates(slug, title, trigger, aliases_json, canon_json, source) VALUES('plohoy','Плохой','т','[]','[]','lessons')`).run();
const c2 = pendingSkillCandidates()[0];
assert(rejectSkillCandidate(c2.id), "reject прошёл");
assert(!loadSkills().find((s) => s.slug === "plohoy"), "отклонённый не в ядре");
console.log("[2] reject: OK");

// 3) Вкл/выкл с пульта: retired исчезает из loadSkills-активных путей (меню/матч), потом возвращается.
assert(setSkillStatus("prezentacii-pdf", "retired"), "выключение прошло");
assert.equal(loadSkills().find((s) => s.slug === "prezentacii-pdf").status, "retired", "статус retired");
assert(setSkillStatus("prezentacii-pdf", "active"), "включение прошло");
console.log("[3] вкл/выкл навыка: OK");

// 4) СЕМАНТИЧЕСКИЙ матч: «сделай слайды про космос» находит навык «Сборка презентаций»
// (слова не совпадают — «слайды» есть только в алиасах, смысл решает).
if (embeddingsAvailable()) {
  invalidateSkillVectors();
  const block = await skillDetailSemantic("сделай красивые слайды про космос для выступления");
  assert(/Сборка презентаций/.test(block), "навык найден по смыслу: " + (block || "(пусто)").slice(0, 80));
  assert(/Итог только в PDF/.test(block), "guardrail в каноне");
  const none = await skillDetailSemantic("какая сегодня погода в москве");
  const none2 = await skillDetailSemantic("переведи текст на английский");
  assert(!/Сборка презентаций/.test(none2), "перевод не тянет навык презентаций");
  assert(!/Сборка презентаций/.test(none), "нерелевантное не тянет навык");
  console.log("[4] семантический матч (слайды→презентация, погода→нет): OK");
} else console.log("[4] SKIP (нет эмбеддингов)");

console.log("SKILLS-LIVE OK");
process.exit(0);
