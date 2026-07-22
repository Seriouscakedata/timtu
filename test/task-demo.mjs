// Прогоняет реальную задачу, чтобы заполнить время/токены/шаги для показа в дашборде.
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/task-telemetry/data-taskdemo";
process.env.TIMTU_MEMORY_DIR = "C:/timtu-wt/task-telemetry/data-taskdemo/memory";
process.env.TIMTU_CORE_DIR = "C:/timtu-wt/task-telemetry/data-taskdemo/core";
process.env.TIMTU_WORKSPACE_DIR = "C:/timtu-wt/task-telemetry/data-taskdemo/ws";
process.env.TIMTU_MEMORY_NO_SWEEP = "1";
const { createTask, startTask, getTask } = await import("../src/timtu.js");
const { metaSet } = await import("../src/lib/db.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

const tasks = [
  "Напиши файл out/hello.py с программой, печатающей 'Привет', и запусти её",
  "Сделай файл out/facts.md с тремя фактами о Марсе на русском",
];
let mid = 200;
const ids = tasks.map((t) => createTask({ text: t, chatId: "9", messageId: ++mid, updateId: null, tier: "default" }).id);
console.log("запущены задачи:", ids.join(", "));
await Promise.all(ids.map((id) => startTask(id)));
for (const id of ids) {
  const t = getTask(id);
  console.log(`#${id} ${t.status} | ${Math.round((t.duration_ms || 0) / 1000)}с | токены ${t.tokens_total || 0} (вход ${t.tokens_input} / выход ${t.tokens_output}) | шагов ${t.steps_count}`);
}
process.exit(0);
