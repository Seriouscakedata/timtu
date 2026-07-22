// Ф5: извлечение знаний из диалога. Прямые слова владельца → active-память (не догадка).
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/neural-memory/data-extracttest";
process.env.TIMTU_MEMORY_DIR = "C:/timtu-wt/neural-memory/data-extracttest/memory";
process.env.TIMTU_CORE_DIR = "C:/timtu-wt/neural-memory/data-extracttest/core";
import fs from "node:fs";
const { logTurn } = await import("../src/lib/dialogue.js");
const { runCurator } = await import("../src/lib/memory/curator.js");
const { emitEvent, processPendingEvents } = await import("../src/lib/memory/events.js");
const { warmupEmbeddings } = await import("../src/lib/memory/local-embeddings.js");
const { db } = await import("../src/lib/db.js");
import assert from "node:assert";

fs.rmSync("C:/timtu-wt/neural-memory/data-extracttest/memory", { recursive: true, force: true });
db.exec("DELETE FROM neurons; DELETE FROM neuron_events_applied; DELETE FROM neuron_revisions; DELETE FROM memory_events; DELETE FROM dialogue; DELETE FROM meta WHERE key LIKE 'curator%';");
await warmupEmbeddings();

// Диалог с устойчивыми фактами о владельце
const turns = [
  ["owner", "Кстати, запомни: я работаю фронтенд-разработчиком в стартапе"],
  ["timtu", "Понял, учту."],
  ["owner", "И ещё — я терпеть не могу длинные ответы, пиши коротко"],
  ["timtu", "Хорошо, буду краток."],
  ["owner", "Люблю тёмную тему во всех интерфейсах"],
  ["timtu", "Запомнил про тёмную тему."],
];
for (const [role, text] of turns) logTurn("9", role, text);

console.log("запускаю куратора над диалогом...");
const res = await runCurator("9");
console.log("извлечено кандидатов:", res.extracted);
await processPendingEvents();

const neurons = db.prepare("SELECT kind, title, status FROM neurons").all();
console.log("нейроны в памяти:");
for (const n of neurons) console.log(`  [${n.kind}/${n.status}] ${n.title}`);
assert.ok(neurons.length >= 1, "куратор извлёк хотя бы один durable-факт");
// НОВОЕ поведение: то, что владелец ПРЯМО сказал о себе — это память (active), а не догадка (proposed).
assert.ok(neurons.some(n => n.kind !== "worklog" && n.status === "active"), "прямой факт владельца → active-память (не догадка)");
assert.ok(!neurons.some(n => n.kind !== "worklog" && n.status === "proposed"), "прямые слова владельца НЕ должны застревать в proposed");

// task_completion → worklog
emitEvent({ type: "task_completion", payload: { title: "Сделал сайт", summary: "Собрал одностраничный сайт-визитку", project: "global" } });
await processPendingEvents();
const worklog = db.prepare("SELECT COUNT(*) n FROM neurons WHERE kind='worklog'").get().n;
assert.ok(worklog >= 1, "task_completion создал worklog");

console.log("\nMEMORY EXTRACT OK — прямые слова владельца становятся active-памятью (не догадкой)");
process.exit(0);
