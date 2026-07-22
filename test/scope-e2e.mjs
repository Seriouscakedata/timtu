// Живой e2e: тот самый сценарий, что уронил Тимту. Реальный мозг-роутер (изолированный codex).
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/scope-safety/data-e2escope";
process.env.TIMTU_MEMORY_DIR = process.env.TIMTU_DATA_DIR + "/memory";
process.env.TIMTU_CORE_DIR = process.env.TIMTU_DATA_DIR + "/core";
process.env.TIMTU_WORKSPACE_DIR = process.env.TIMTU_DATA_DIR + "/ws";
process.env.TIMTU_CODEX_HOME = process.env.TIMTU_DATA_DIR + "/.codex-home";
process.env.TIMTU_EMBEDDINGS = "0";
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_MEMORY_NO_SWEEP = "1";

const { routeMessage } = await import("../src/lib/brain.js");
const { metaSet } = await import("../src/lib/db.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

function show(tag, r) {
  console.log(`\n=== ${tag} ===`);
  console.log("kind:", r.kind);
  if (r.task) console.log("about_self:", r.task.aboutSelf, "| self_focus:", JSON.stringify(r.task.selfFocus), "| questions:", JSON.stringify(r.task.questions));
  if (r.reply) console.log("reply:", r.reply.slice(0, 160));
}

// A1 — конкретная формулировка (как хотел владелец): должна стать задачей про себя с фокусом на память.
const r1 = await routeMessage("9", "разберись в своей системе памяти, конкретно в системе нейронов, как она устроена");
show("A1 конкретно про нейроны", r1);

// A2 — широкая формулировка: должна ПЕРЕСПРОСИТЬ (не запускать вслепую весь корень).
const r2 = await routeMessage("9", "изучи сам себя, разберись как ты полностью устроен");
show("A2 широко «изучи себя»", r2);

console.log("\n--- ИТОГ ---");
const a1ok = r1.kind === "task" && r1.task?.aboutSelf === true;
const a2ok = r2.kind === "clarify" && (r2.task?.questions?.length > 0);
console.log("A1 (конкретно → задача про себя):", a1ok ? "OK" : "ВНИМАНИЕ");
console.log("A2 (широко → переспрос):", a2ok ? "OK" : "ВНИМАНИЕ");
process.exit(0);
