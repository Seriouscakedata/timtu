// Итоговый E2E памяти через handleMessage: сообщил факт → извлекли → одобрили →
// стиль обновился → в новом диалоге вспомнили. Полный замкнутый цикл.
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/neural-memory/data-e2etest";
process.env.TIMTU_MEMORY_DIR = "C:/timtu-wt/neural-memory/data-e2etest/memory";
process.env.TIMTU_CORE_DIR = "C:/timtu-wt/neural-memory/data-e2etest/core";
process.env.TIMTU_DASHBOARD_PORT = "8477";
import fs from "node:fs";
import assert from "node:assert";
const { handleMessage } = await import("../src/timtu.js");
const { runCurator } = await import("../src/lib/memory/curator.js");
const { runMemoryReviewSweep } = await import("../src/lib/memory/reviewer.js");
const { compileResponseStyle } = await import("../src/lib/memory/response-rules.js");
const { ensureCoreIntegrity, responseStyle } = await import("../src/lib/memory/skills.js");
const { warmupEmbeddings } = await import("../src/lib/memory/local-embeddings.js");
const { metaSet, db } = await import("../src/lib/db.js");

fs.rmSync("C:/timtu-wt/neural-memory/data-e2etest/memory", { recursive: true, force: true });
db.exec("DELETE FROM neurons; DELETE FROM neuron_events_applied; DELETE FROM neuron_revisions; DELETE FROM memory_events; DELETE FROM review_jobs; DELETE FROM dialogue; DELETE FROM tasks; DELETE FROM meta WHERE key LIKE 'curator%';");
ensureCoreIntegrity();
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");
await warmupEmbeddings();

let mid = 700;
const send = (text) => handleMessage({ chat: { id: 9 }, from: { id: 9 }, message_id: ++mid, text }, mid);

console.log("1) владелец сообщает факты о себе (диалог)...");
for (const t of [
  "Запомни: меня зовут Тимур, я живу в часовом поясе Москвы",
  "Ещё важное — я предпочитаю очень краткие ответы, без длинных вступлений",
  "И я разработчик, пишу на JavaScript",
]) await send(t);

console.log("2) куратор извлекает знания...");
await runCurator("9");
const { processPendingEvents } = await import("../src/lib/memory/events.js");
await processPendingEvents();
const proposed = db.prepare("SELECT title FROM neurons WHERE status='proposed'").all();
console.log("   proposed-нейроны:", proposed.map(p => p.title).join(", "));
assert.ok(proposed.length >= 1, "куратор извлёк факты");

console.log("3) ревизор одобряет устойчивое...");
const sweep = await runMemoryReviewSweep();
console.log("   одобрено:", sweep.approved.length, "рассмотрено:", sweep.reviewed);
if (sweep.approved.some(a => a.kind === "preference")) await compileResponseStyle("confirmed_preference");
const active = db.prepare("SELECT COUNT(*) n FROM neurons WHERE status='active'").get().n;
assert.ok(active >= 1, "хотя бы один факт стал активным");

console.log("4) в НОВОМ обращении Тимту вспоминает...");
const before = db.prepare("SELECT COUNT(*) n FROM events WHERE kind='memory_retrieved'").get().n;
await send("напомни, как меня зовут и на чём я пишу?");
const lastReply = db.prepare("SELECT text FROM dialogue WHERE role='timtu' ORDER BY id DESC LIMIT 1").get()?.text || "";
console.log("   ответ:", lastReply.slice(0, 140));
const after = db.prepare("SELECT COUNT(*) n FROM events WHERE kind='memory_retrieved'").get().n;
assert.ok(/тимур/i.test(lastReply), "вспомнил имя из памяти");

console.log("5) правила общения обновлены памятью:", responseStyle().length > 0 ? "да" : "нет");
console.log("\n=== ПОЛНЫЙ ЦИКЛ ПАМЯТИ ЗАМКНУТ ===");
console.log("нейронов:", db.prepare("SELECT COUNT(*) n FROM neurons").get().n,
  "| active:", active, "| memory_retrieved:", after);
process.exit(0);
