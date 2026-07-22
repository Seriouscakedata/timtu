// Сдача результатов владельцу: текст reply'ем + итоговые файлы с durable-дедупом.
// Порт паттернов telegram-delivery.js ТИМа (sha256-ключи, UNIQUE(chat_id, delivery_key)).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { db, recordEvent, recordArtifact } from "./db.js";
import { sendText, sendFile } from "./telegram.js";

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function beginDelivery(chatId, key) {
  const row = db.prepare("SELECT status FROM deliveries WHERE chat_id = ? AND delivery_key = ?").get(String(chatId), key);
  if (row?.status === "succeeded") return { alreadyDelivered: true };
  db.prepare(`INSERT INTO deliveries(chat_id, delivery_key, attempts) VALUES(?,?,1)
    ON CONFLICT(chat_id, delivery_key) DO UPDATE SET attempts = attempts + 1, status = 'pending'`)
    .run(String(chatId), key);
  return { alreadyDelivered: false };
}

function finishDelivery(chatId, key, { ok, messageId = null, error = null }) {
  db.prepare(`UPDATE deliveries SET status = ?, telegram_message_id = ?, error = ?, delivered_at = datetime('now')
    WHERE chat_id = ? AND delivery_key = ?`)
    .run(ok ? "succeeded" : "failed", messageId, error ? String(error).slice(0, 500) : null, String(chatId), key);
}

/** Резолв заявленных движком файлов: только внутри workspace задачи, существующие. */
export function resolveSubmissionFiles(task, submission) {
  const resolved = [];
  const missing = [];
  for (const rel of submission.files || []) {
    const clean = String(rel).replace(/\\/g, "/");
    const abs = path.resolve(task.workspace, clean);
    if (!abs.startsWith(path.resolve(task.workspace))) { missing.push(rel); continue; } // побег из workspace
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { missing.push(rel); continue; }
    resolved.push(abs);
  }
  return { resolved, missing };
}

/** Полная сдача задачи: текстовый отчёт + файлы. Возвращает список недоставленного. */
export async function deliverSubmission(task, submission) {
  const chatId = task.chat_id;
  const { resolved, missing } = resolveSubmissionFiles(task, submission);

  const icon = submission.status === "ok" ? "✅" : "❌";
  let report = `${icon} Задача #${task.id}: ${submission.summary || "(без отчёта)"}`;
  if (submission.notes) report += `\n\n📝 ${submission.notes}`;
  if (submission.risks?.length) report += `\n\n⚠️ Риски: ${submission.risks.join("; ")}`;
  if (missing.length) report += `\n\n(движок заявил, но не создал: ${missing.join(", ")})`;
  await sendText(chatId, report, { replyTo: task.message_id });

  const failures = [];
  for (const filePath of resolved) {
    const key = `task-${task.id}:sha256:${sha256(filePath)}`;
    const { alreadyDelivered } = beginDelivery(chatId, key);
    if (alreadyDelivered) continue; // рестарт не дублирует отправку
    try {
      const result = await sendFile(chatId, filePath, { replyTo: task.message_id, caption: path.basename(filePath) });
      finishDelivery(chatId, key, { ok: true, messageId: result?.message_id });
      // Абсолютный путь — в реестр артефактов: следующая задача знает, где лежит файл.
      recordArtifact({ chatId, taskId: task.id, absPath: filePath, note: String(submission.summary || task.title || "").slice(0, 160) });
      recordEvent(task.id, "artifact_delivered", { file: path.basename(filePath), abs_path: filePath, workspace: task.workspace });
    } catch (error) {
      finishDelivery(chatId, key, { ok: false, error: error.message });
      failures.push({ file: path.basename(filePath), error: error.message });
    }
  }
  if (failures.length) {
    await sendText(chatId, `⚠️ Не доставлены: ${failures.map((f) => `${f.file} (${f.error})`).join("; ")}`, { replyTo: task.message_id });
  }
  return { delivered: resolved.length - failures.length, failures, missing };
}
