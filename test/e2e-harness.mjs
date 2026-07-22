// E2E-харнесс: задачи проходят ПОЛНЫЙ пайплайн Тимту (intake→роутер→гейт→движок→сдача),
// транспорт TG подменён (TIMTU_FAKE_TG=1): сообщения в tg-log.jsonl, файлы в outbox-fake.
// Запуск: node test/e2e-harness.mjs "задача 1" ["задача 2" ...]
process.env.TIMTU_FAKE_TG = "1";
// Изоляция от боевой БД/воркспейса: тесты живут в data-test (env читается до импортов ниже — они динамические).
process.env.TIMTU_DATA_DIR = process.env.TIMTU_DATA_DIR || "C:/timtu/data-test";
process.env.TIMTU_WORKSPACE_DIR = process.env.TIMTU_WORKSPACE_DIR || "C:/timtu/data-test/workspace";
const { createTask, startTask, getTask } = await import("../src/timtu.js");
const { metaGet, metaSet } = await import("../src/lib/db.js");

if (!metaGet("owner_chat_id")) { metaSet("owner_chat_id", "777000"); metaSet("owner_sender_id", "777000"); }

const prompts = process.argv.slice(2);
if (!prompts.length) { console.error("нужен текст задачи"); process.exit(1); }

const started = Date.now();
const tasks = prompts.map((text, i) => createTask({ text, chatId: "777000", messageId: 100 + i, updateId: null }))
  .filter(Boolean);
console.log("created:", tasks.map((t) => `#${t.id}`).join(", "));

// Честный путь продукта: пул очереди с лимитом конкуренции, как в бою.
const { pumpQueue: pump } = await import("../src/timtu.js");
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
const reported = new Set();
for (;;) {
  pump();
  await new Promise((r) => setTimeout(r, 3000));
  let allDone = true;
  for (const task of tasks) {
    const current = getTask(task.id);
    if (TERMINAL.has(current.status)) {
      if (!reported.has(task.id)) {
        reported.add(task.id);
        console.log(`#${task.id} → ${current.status} | ${String(current.result_summary || current.error || "").slice(0, 200)}`);
      }
    } else {
      allDone = false;
    }
  }
  if (allDone) break;
  if (Date.now() - started > 45 * 60_000) { console.error("харнесс: общий таймаут"); break; }
}
console.log(`ИТОГО: ${Math.round((Date.now() - started) / 1000)}с`);
process.exit(0);
