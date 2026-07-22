// Живое выполнение задачи «про себя»: должна идти по карте, БЕЗ codebase-memory-mcp, без обхода корня.
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/scope-safety/data-execscope";
process.env.TIMTU_MEMORY_DIR = process.env.TIMTU_DATA_DIR + "/memory";
process.env.TIMTU_CORE_DIR = process.env.TIMTU_DATA_DIR + "/core";
process.env.TIMTU_WORKSPACE_DIR = process.env.TIMTU_DATA_DIR + "/ws";
process.env.TIMTU_PROJECTS_DIR = process.env.TIMTU_DATA_DIR + "/projects";
process.env.TIMTU_CODEX_HOME = process.env.TIMTU_DATA_DIR + "/.codex-home";
process.env.TIMTU_EMBEDDINGS = "0";
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_MEMORY_NO_SWEEP = "1";

const { createTask, startTask, getTask } = await import("../src/timtu.js");
const { db, metaSet } = await import("../src/lib/db.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

const t = createTask({
  text: "Разберись, как устроена система нейронов памяти Тимту: перечисли ключевые модули в src/lib/memory/ и что каждый делает. Ответь кратко списком.",
  chatId: "9", messageId: 1001, updateId: null,
  aboutSelf: true, selfFocus: "память/нейроны",
});
console.log("создана задача #" + t.id + " (about_self=" + t.about_self + ", focus=" + t.self_focus + ", " + t.engine + " " + t.model + "/" + t.effort + ")");

const started = Date.now();
await startTask(t.id);
const el = Math.round((Date.now() - started) / 1000);

const f = getTask(t.id);
const ev = db.prepare("SELECT payload FROM events WHERE task_id=? AND kind='step'").all(t.id);
const cbm = ev.filter((e) => (e.payload || "").includes("codebase-memory")).length;
console.log("\n--- РЕЗУЛЬТАТ ---");
console.log("статус:", f.status, "| время:", el + "с", "| шагов:", f.steps_count, "| токены:", f.tokens_total);
console.log("session_id:", f.session_id ? f.session_id.slice(0, 18) : "(нет)");
console.log("codebase-memory-mcp вызовов:", cbm, cbm === 0 ? "(изоляция работает)" : "(ВНИМАНИЕ: чужой MCP всё ещё тянется)");
console.log("итог:", (f.result_summary || f.error || "").slice(0, 300));
process.exit(0);
