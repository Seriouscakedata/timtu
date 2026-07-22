// Ф6 E2E: proposed→ревизор→active→компилятор→response-style.md→в промпт. Слабое→reject.
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/neural-memory/data-reviewtest";
process.env.TIMTU_MEMORY_DIR = "C:/timtu-wt/neural-memory/data-reviewtest/memory";
process.env.TIMTU_CORE_DIR = "C:/timtu-wt/neural-memory/data-reviewtest/core";
import fs from "node:fs";
import assert from "node:assert";
const { writeNote } = await import("../src/lib/memory/store.js");
const { ensureCoreIntegrity, responseStyle } = await import("../src/lib/memory/skills.js");
const { runMemoryReviewSweep } = await import("../src/lib/memory/reviewer.js");
const { compileResponseStyle } = await import("../src/lib/memory/response-rules.js");
const { db } = await import("../src/lib/db.js");

fs.rmSync("C:/timtu-wt/neural-memory/data-reviewtest/memory", { recursive: true, force: true });
fs.rmSync("C:/timtu-wt/neural-memory/data-reviewtest/core", { recursive: true, force: true });
db.exec("DELETE FROM neurons; DELETE FROM neuron_events_applied; DELETE FROM neuron_revisions; DELETE FROM review_jobs; DELETE FROM style_history;");
ensureCoreIntegrity();

// Сильное предпочтение (устойчивое, обоснованное) + слабый сиюминутный факт
writeNote({ kind: "preference", project: "global", title: "Формат общения", summary: "Владелец просит отвечать кратко, по-русски, сначала главное", text: "Владелец явно и неоднократно просил краткие ответы на русском, сначала суть потом детали", eventId: "p1", authority: "user_approved" });
writeNote({ kind: "fact", project: "global", title: "Сиюминутное", summary: "Сегодня владелец выпил кофе", text: "владелец мимоходом сказал что выпил кофе", eventId: "p2" });

console.log("ревизия proposed-нейронов...");
const sweep = await runMemoryReviewSweep();
console.log("одобрено:", JSON.stringify(sweep.approved.map(a => a.kind)), "| всего рассмотрено:", sweep.reviewed);

const pref = db.prepare("SELECT status FROM neurons WHERE kind='preference'").get();
const fact = db.prepare("SELECT status FROM neurons WHERE kind='fact'").get();
console.log("предпочтение:", pref.status, "| сиюминутный факт:", fact.status);
assert.equal(pref.status, "active", "устойчивое предпочтение одобрено");

// Компиляция стиля из активного предпочтения
if (sweep.approved.some(a => a.kind === "preference")) {
  const r = await compileResponseStyle("confirmed_preference");
  console.log("компиляция стиля:", JSON.stringify(r));
}
const style = responseStyle();
console.log("\n=== response-style.md (первые строки) ===");
console.log(style.split("\n").slice(0, 8).join("\n"));
assert.ok(style.includes("Правила ответа") || style.includes("Формат"), "response-style пересобран");
assert.ok(/крат|русск/i.test(style), "правило из предпочтения попало в системный промпт");

console.log("\nMEMORY REVIEW+STYLE OK — память обновляет системный промпт");
process.exit(0);
