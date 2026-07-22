// Регрессия «память, а не догадка» + эволюция знания о владельце.
// Путь данных — от расположения теста (переносимо между worktree/checkout, не гниёт).
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-active");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_EMBEDDINGS = "0";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true }); // чистый старт (идемпотентно)
const { emitEvent, processPendingEvents } = await import("../src/lib/memory/events.js");
const { findNote } = await import("../src/lib/memory/store.js");
const { allActiveRows } = await import("../src/lib/memory/index-db.js");

async function note(payload) { emitEvent({ type: "curator_note", payload: { project: "global", confirmed_by_user: false, ...payload } }); await processPendingEvents(); }
const byTitle = (t) => { const r = allActiveRows({ includeHidden: true }).find((x) => x.title === t); return r ? findNote(r.id) : null; };

// 1) Прямые слова владельца → сразу ACTIVE (не догадка).
await note({ kind: "fact", title: "Профессия владельца", summary: "Владелец — дизайнер", inferred: false, change: "",
  text: "Владелец работает дизайнером.", details: [{ category: "роль", text: "дизайнер", importance: "core" }] });
let prof = byTitle("Профессия владельца");
assert.equal(prof.meta.status, "active", "прямой факт владельца рождается active, а не proposed");
assert.equal(prof.meta.authority, "verified_result", "авторитет — со слов владельца");
assert.equal(prof.meta.summary, "Владелец — дизайнер");
console.log("[1] прямой факт → active (не догадка): OK");

// 2) Обновление: summary РЕФРЕШИТСЯ, старая деталь той же категории → superseded, веха = «что изменилось».
await note({ kind: "fact", title: "Профессия владельца", summary: "Владелец — продакт-менеджер", inferred: false,
  change: "сменил профессию: дизайн → продакт", text: "Теперь владелец — продакт-менеджер, ушёл из дизайна.",
  details: [{ category: "роль", text: "продакт-менеджер", importance: "core" }] });
prof = byTitle("Профессия владельца");
assert.equal(prof.meta.summary, "Владелец — продакт-менеджер", "summary обновился на актуальный (не замёрз на «дизайнер»)");
const roleDetails = prof.meta.details.filter((d) => d.category === "роль");
const active = roleDetails.filter((d) => d.status !== "superseded");
const superseded = roleDetails.filter((d) => d.status === "superseded");
assert(active.some((d) => /продакт/.test(d.text)), "актуальная деталь — продакт");
assert(superseded.some((d) => /дизайнер/.test(d.text)), "старая деталь «дизайнер» помечена superseded");
assert(prof.meta.milestones.some((m) => /сменил профессию/.test(m.title)), "веха несёт «что изменилось»");
console.log("[2] обновление: summary рефреш + supersede старой детали + осмысленная веха: OK");

// 3) Явный ВЫВОД Тимту (inferred=true) → остаётся догадкой (proposed) для проверки.
await note({ kind: "preference", title: "Догадка: любит уединение", summary: "Похоже, ценит тихие форматы", inferred: true, change: "",
  text: "Вывод из нескольких реплик: избегает шумных активностей.", details: [] });
const guess = byTitle("Догадка: любит уединение");
assert.equal(guess.meta.status, "proposed", "вывод Тимту остаётся proposed (догадка)");
assert.equal(guess.meta.authority, "agent_proposal");
console.log("[3] вывод Тимту (inferred) → proposed: OK");

console.log("MEM-ACTIVE OK");
process.exit(0);
