// Ф4 E2E: мозг решает нужду в памяти, вспоминает факт в диалоге (реальные вызовы).
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/neural-memory/data-recalltest";
process.env.TIMTU_MEMORY_DIR = "C:/timtu-wt/neural-memory/data-recalltest/memory";
process.env.TIMTU_CORE_DIR = "C:/timtu-wt/neural-memory/data-recalltest/core";
import fs from "node:fs";
const { writeNote, setNoteStatus } = await import("../src/lib/memory/store.js");
const { allActiveRows } = await import("../src/lib/memory/index-db.js");
const { ensureNoteVectors } = await import("../src/lib/memory/embeddings.js");
const { warmupEmbeddings } = await import("../src/lib/memory/local-embeddings.js");
const { routeMessage } = await import("../src/lib/brain.js");
const { db } = await import("../src/lib/db.js");

fs.rmSync("C:/timtu-wt/neural-memory/data-recalltest/memory", { recursive: true, force: true });
db.exec("DELETE FROM neurons; DELETE FROM neuron_events_applied; DELETE FROM neuron_revisions; DELETE FROM events; DELETE FROM dialogue;");
await warmupEmbeddings();

// Память знает имя владельца и его кота
for (const [kind, title, text, ev] of [
  ["fact", "Имя владельца", "Владельца зовут Тимур", "n1"],
  ["fact", "Питомец", "У владельца есть кот Барсик", "n2"],
]) { const r = writeNote({ kind, project: "global", title, text, eventId: ev, authority: "user_approved" }); setNoteStatus(r.id, "active"); }
await ensureNoteVectors(allActiveRows({ project: "global" }));

async function ask(text) {
  const v = await routeMessage("9", text);
  console.log(`\n? «${text}»\n  → ${v.kind}${v.memoryUsed ? " [память: " + v.memoryUsed.length + "]" : ""}\n  reply: ${(v.reply || "").slice(0, 120)}`);
  return v;
}

const имя = await ask("напомни, как меня зовут?");
const смолток = await ask("привет, как настроение?");

import assert from "node:assert";
assert.ok(/тимур/i.test(имя.reply || ""), "вспомнил имя из памяти");
// смолток не должен лезть в память (memoryUsed отсутствует)
assert.ok(!смолток.memoryUsed, "смолток не тронул память");
const skipped = db.prepare("SELECT COUNT(*) n FROM events WHERE kind='memory_skipped'").get().n;
const retrieved = db.prepare("SELECT COUNT(*) n FROM events WHERE kind='memory_retrieved'").get().n;
console.log(`\nтелеметрия: memory_retrieved=${retrieved}, memory_skipped=${skipped}`);
assert.ok(retrieved >= 1, "память подтягивалась хотя бы раз");
console.log("\nMEMORY RECALL OK — мозг вспоминает факты и не тратит память на смолток");
process.exit(0);
