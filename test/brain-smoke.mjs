// Живая проверка мозга: реальный luna-вызов классифицирует 4 типа сообщений.
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = process.env.TIMTU_DATA_DIR || "C:/timtu/data-braintest";
process.env.TIMTU_WORKSPACE_DIR = process.env.TIMTU_WORKSPACE_DIR || "C:/timtu/data-braintest/ws";
const { routeMessage } = await import("../src/lib/brain.js");
const { logTurn } = await import("../src/lib/dialogue.js");

const CHAT = "555";
const cases = [
  ["Привет! Как ты вообще, что умеешь?", "dialogue"],
  ["Сделай мне картинку с котом-космонавтом", "task"],
  ["Сделай красиво", "clarify (ожидаем вопросы)"],
  ["Слушай, а сложно было бы прикрутить тебе память?", "dialogue"],
];

for (const [text, expect] of cases) {
  const t0 = Date.now();
  const v = await routeMessage(CHAT, text);
  logTurn(CHAT, "owner", text);
  if (v.reply) logTurn(CHAT, "timtu", v.reply);
  const extra = v.kind === "dialogue" ? `reply="${(v.reply || "").slice(0, 70)}"`
    : v.kind === "clarify" ? `вопросы=${JSON.stringify(v.task.questions)} conf=${v.task.confidence}`
    : v.kind === "task" ? `title="${v.task.title}" tier=${v.task.tier} conf=${v.task.confidence}` : "";
  console.log(`\n[${Math.round((Date.now() - t0) / 1000)}с] «${text}»\n  → ${v.kind} (ждали: ${expect})\n  ${extra}`);
}
process.exit(0);
