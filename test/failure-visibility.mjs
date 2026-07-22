// Регрессия видимости провалов: зрячий роутер-промпт, формат inline-кнопок (двойная
// обёртка давала TG 400 «can't parse reply markup»), таблица pending_notices.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-failvis");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_FAKE_TG = "1";
import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(DATA, { recursive: true });

const { buildRouterPrompt } = await import("../src/prompts.js");
const { sendText } = await import("../src/lib/telegram.js");
const { db } = await import("../src/lib/db.js");

// [1] Роутер-промпт видит недавно завершённые задачи с причиной провала.
const recentTasks = [
  { id: 33, status: "failed", title: "Проверить навыки и телеметрию", error: "Codex: превышен лимит времени задачи (20 мин)", summary: "", done_at: "2026-07-20 00:23" },
  { id: 30, status: "succeeded", title: "Проверка навыков", error: "", summary: "всё на месте", done_at: "2026-07-19 19:40" },
];
const p = buildRouterPrompt({ text: "Где результат?", history: "", pendingClarifications: [], activeTasks: [], recentTasks, projects: [], memoryHint: "" });
assert(p.includes("НЕДАВНО ЗАВЕРШЁННЫЕ ЗАДАЧИ"), "блок недавних задач в промпте");
assert(p.includes("#33 [failed") && p.includes("превышен лимит времени"), "упавшая задача с причиной видна мозгу");
assert(p.includes("отвечай ЧЕСТНО"), "инструкция честности на месте");
const p2 = buildRouterPrompt({ text: "привет", history: "", pendingClarifications: [], activeTasks: [], projects: [], memoryHint: "" });
assert(!p2.includes("НЕДАВНО ЗАВЕРШЁННЫЕ"), "без недавних задач блока нет (recentTasks опционален)");
console.log("[1] зрячий роутер-промпт: OK");

// [2] Конвенция клавиатур: keyboard = МАССИВ РЯДОВ; в теле запроса reply_markup.inline_keyboard — массив.
await sendText("42", "тест кнопки", { keyboard: [[{ text: "🔁 Повторить #33", callback_data: "rty:33" }]] });
const log = fs.readFileSync(path.join(DATA, "outbox-fake", "tg-log.jsonl"), "utf8").trim().split("\n");
const last = JSON.parse(log[log.length - 1]);
assert(Array.isArray(last.body.reply_markup.inline_keyboard), "inline_keyboard — массив рядов");
assert(last.body.reply_markup.inline_keyboard[0][0].callback_data === "rty:33", "кнопка повтора в теле");
assert(!last.body.reply_markup.inline_keyboard.inline_keyboard, "двойной обёртки нет (TG 400 регрессия)");
console.log("[2] формат inline-кнопок: OK");

// [3] pending_notices: таблица есть, вставка/чтение работают (канал недоставленных уведомлений).
db.prepare("INSERT INTO pending_notices(chat_id, text, keyboard_json) VALUES(?,?,?)").run("42", "❌ Задача #33 не завершена", JSON.stringify([[{ text: "🔁", callback_data: "rty:33" }]]));
const notice = db.prepare("SELECT * FROM pending_notices WHERE delivered_at IS NULL").get();
assert(notice && notice.text.includes("#33") && JSON.parse(notice.keyboard_json)[0][0].callback_data === "rty:33", "уведомление с клавиатурой в очереди");
db.prepare("UPDATE pending_notices SET delivered_at = datetime('now') WHERE id=?").run(notice.id);
assert(!db.prepare("SELECT 1 FROM pending_notices WHERE delivered_at IS NULL").get(), "после доставки очередь пуста");
console.log("[3] очередь недоставленных уведомлений: OK");

try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
console.log("FAILURE-VISIBILITY OK");
process.exit(0);
