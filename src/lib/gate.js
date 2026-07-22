// Обязательный гейт: рискованные действия ждут решения владельца в Telegram.
// Durable: approvals в SQLite, переживают рестарт; кнопки + текстовая грамматика.
import crypto from "node:crypto";
import { db, recordEvent } from "./db.js";
import { sendText } from "./telegram.js";

const waiters = new Map(); // approvalId -> resolve(status)

function newApprovalId() {
  return `approval-${crypto.randomBytes(5).toString("hex")}`;
}

export function createApproval({ taskId = null, risk = "high", reason = "", summary = "", context = {} }) {
  const id = newApprovalId();
  db.prepare("INSERT INTO approvals(id, task_id, risk, reason, summary, context_json) VALUES(?,?,?,?,?,?)")
    .run(id, taskId, risk, reason, summary.slice(0, 1000), JSON.stringify(context).slice(0, 4000));
  recordEvent(taskId, "approval_created", { id, risk, reason });
  return id;
}

export function approvalKeyboard(id) {
  return [[
    { text: "✅ Разрешаю", callback_data: `apv:${id}:approved` },
    { text: "❌ Запрещаю", callback_data: `apv:${id}:rejected` },
  ]];
}

/** Ожидание решения (с опциональным таймаутом → rejected). */
export function waitForApproval(id, { timeoutMs = null } = {}) {
  const row = db.prepare("SELECT status FROM approvals WHERE id = ?").get(id);
  if (row && row.status !== "pending") return Promise.resolve(row.status);
  return new Promise((resolve) => {
    waiters.set(id, resolve);
    if (timeoutMs) {
      setTimeout(() => {
        if (waiters.has(id)) {
          waiters.delete(id);
          resolveApproval(id, "rejected", "timeout");
          resolve("rejected");
        }
      }, timeoutMs).unref?.();
    }
  });
}

/** Проставить решение (кнопка или текстовая команда). Compare-and-set как у ТИМа. */
export function resolveApproval(id, status, source = "button") {
  const result = db.prepare(
    "UPDATE approvals SET status = ?, resolved_at = datetime('now') WHERE id = ? AND status = 'pending'"
  ).run(status, id);
  if (result.changes === 0) return false;
  recordEvent(null, "approval_resolved", { id, status, source });
  const waiter = waiters.get(id);
  if (waiter) {
    waiters.delete(id);
    waiter(status);
  }
  return true;
}

export function pendingApprovals() {
  return db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at").all();
}

/** Гейт для Claude canUseTool: вопрос владельцу посреди выполнения. 10 минут тишины = запрет. */
export function makeGate(chatId) {
  return {
    async askTask(task, assessment) {
      // Переживание рестарта: если pending-approval этой задачи уже есть — ждём его,
      // не плодя дублей (recover() уже перепослал кнопки).
      const existing = db.prepare(
        "SELECT id FROM approvals WHERE task_id = ? AND status = 'pending' ORDER BY created_at DESC"
      ).get(task.id);
      let id = existing?.id;
      if (!id) {
        id = createApproval({
          taskId: task.id, risk: assessment.risk, reason: assessment.reason,
          summary: task.prompt.slice(0, 300), context: { kind: "task_launch" },
        });
        await sendText(chatId,
          `⚠️ Задача #${task.id} требует подтверждения (${assessment.risk}: ${assessment.reason}):\n«${task.prompt.slice(0, 300)}»\n\nИли текстом: подтверждаю ${id} / отклоняю ${id}`,
          { replyTo: task.message_id, keyboard: approvalKeyboard(id) });
      }
      const status = await waitForApproval(id);
      return status === "approved";
    },
    async askToolUse(task, toolName, summary) {
      const id = createApproval({
        taskId: task.id, risk: "high", reason: `tool:${toolName}`,
        summary, context: { kind: "tool_use", toolName },
      });
      await sendText(chatId,
        `⚠️ Задача #${task.id}: движок хочет выполнить ${toolName}:\n${summary}\n\n10 минут тишины = запрет.`,
        { replyTo: task.message_id, keyboard: approvalKeyboard(id) });
      const status = await waitForApproval(id, { timeoutMs: 10 * 60_000 });
      return status === "approved";
    },
  };
}
