// E2E мозга через handleMessage: полный путь сообщений владельца.
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu/data-diatest";
process.env.TIMTU_WORKSPACE_DIR = "C:/timtu/data-diatest/ws";
const { handleMessage, getTask } = await import("../src/timtu.js");
const { metaGet, metaSet, db } = await import("../src/lib/db.js");
if (!metaGet("owner_chat_id")) { metaSet("owner_chat_id", "555"); metaSet("owner_sender_id", "555"); }

let mid = 500;
const send = (text, reply_to = null) => handleMessage({
  chat: { id: 555 }, from: { id: 555 }, message_id: ++mid, text,
  ...(reply_to ? { reply_to_message: { message_id: reply_to } } : {}),
}, mid);

const tasksCount = () => db.prepare("SELECT COUNT(*) n FROM tasks").get().n;
const lastReply = () => {
  const rows = db.prepare("SELECT text FROM dialogue WHERE role='timtu' ORDER BY id DESC LIMIT 1").all();
  return rows[0]?.text || "";
};

console.log("1) ДИАЛОГ (не должен создать задачу):");
await send("Привет, расскажи что ты за ассистent");
console.log("   задач:", tasksCount(), "| ответ:", lastReply().slice(0, 90));

console.log("\n2) НЕЯСНАЯ ЗАДАЧА (ждём уточняющие вопросы):");
const before = tasksCount();
await send("сделай программу");
const clarTask = db.prepare("SELECT * FROM tasks WHERE status='awaiting_clarification' ORDER BY id DESC").get();
console.log("   создана задача:", clarTask ? `#${clarTask.id} [${clarTask.status}]` : "НЕТ",
  "| вопросы:", clarTask?.clarify_questions?.slice(0, 120));

console.log("\n3) ОТВЕТ НА УТОЧНЕНИЕ (задача уходит в очередь):");
if (clarTask) {
  await send("простой калькулятор на python, консольный, +-*/", clarTask.message_id);
  const after = getTask(clarTask.id);
  console.log("   статус задачи #" + clarTask.id + ":", after.status, "| промпт дополнен:", after.prompt.includes("калькулятор"));
}

console.log("\n4) ЯВНАЯ ЗАДАЧА (сразу в очередь, без вопросов):");
await send("Напиши файл out/hi.txt со словом Привет");
const direct = db.prepare("SELECT * FROM tasks WHERE status IN ('queued','claimed','running') ORDER BY id DESC").get();
console.log("   задача:", direct ? `#${direct.id} [${direct.status}] «${direct.title}»` : "НЕТ");

console.log("\nИтог: всего задач =", tasksCount(), "(диалоги задач не создавали)");
process.exit(0);
