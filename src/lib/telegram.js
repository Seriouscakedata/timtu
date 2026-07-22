// Telegram Bot API клиент: retries, split длинных сообщений, документы, inline-кнопки.
// Порт паттернов из telegram-send.js/telegram-delivery.js ТИМа.
import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "./config.js";
import { redactText } from "./redact.js";

const API = `https://api.telegram.org/bot${CONFIG.telegramToken}`;

// Тестовый транспорт: TIMTU_FAKE_TG=1 — сообщения в лог, файлы в data/outbox-fake.
// Позволяет гонять ПОЛНЫЙ пайплайн (intake→движок→сдача) без живого чата.
// Читается динамически: ESM хойстит импорты, и модульная константа увидела бы env слишком рано.
const isFake = () => process.env.TIMTU_FAKE_TG === "1";
let fakeMessageId = 1000;

async function fakeTg(method, body) {
  const dir = path.join(CONFIG.dataDir, "outbox-fake");
  fs.mkdirSync(dir, { recursive: true });
  const entry = { at: new Date().toISOString(), method, body: body instanceof FormData ? "<form>" : body };
  fs.appendFileSync(path.join(dir, "tg-log.jsonl"), JSON.stringify(entry) + "\n");
  if (body instanceof FormData) {
    const blob = body.get("document") || body.get("photo");
    if (blob && typeof blob.arrayBuffer === "function") {
      const name = `${Date.now()}_${blob.name || "file.bin"}`;
      fs.writeFileSync(path.join(dir, name), Buffer.from(await blob.arrayBuffer()));
    }
  }
  fakeMessageId += 1;
  if (method === "getUpdates") return [];
  return { message_id: fakeMessageId };
}

const _sendFailAt = new Map(); // метод → когда последний раз журналировали (антифлуд событий)

export async function tg(method, body = {}, { attempts = 3, timeoutMs = 120_000 } = {}) {
  if (isFake()) return fakeTg(method, body);
  let lastError = null;
  let fatal = false;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const isForm = body instanceof FormData;
      const response = await fetch(`${API}/${method}`, {
        method: "POST",
        headers: isForm ? undefined : { "Content-Type": "application/json" },
        body: isForm ? body : JSON.stringify(body),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => ({}));
      if (data.ok) return data.result;
      // 429 — уважаем retry_after
      const retryAfter = data?.parameters?.retry_after;
      lastError = new Error(`TG ${method}: ${data.error_code} ${redactText(String(data.description || ""))}`);
      if (retryAfter && attempt < attempts) {
        await sleep((retryAfter + 1) * 1000);
        continue;
      }
      // Не ретраим 4xx: флагом, НЕ throw изнутри try — свой же catch глотал его,
      // и «постоянная» ошибка вроде 400 can't parse reply markup крутила все попытки.
      if (data.error_code >= 400 && data.error_code < 500 && data.error_code !== 429) fatal = true;
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
    if (fatal) break;
    if (attempt < attempts) await sleep(attempt * 700);
  }
  // Слепых зон нет: исчерпали попытки → след в журнале событий, ДО того как вызывающий
  // проглотит ошибку своим .catch(()=>{}) (инцидент «❌ о провале #33 утонул бесследно»).
  // getUpdates не журналируем (рутинные обрывы long-poll залили бы журнал за ночь оффлайна);
  // остальные методы — не чаще раза в минуту на метод.
  if (method !== "getUpdates" && Date.now() - (_sendFailAt.get(method) || 0) > 60_000) {
    _sendFailAt.set(method, Date.now());
    try {
      const { recordEvent } = await import("./db.js");
      recordEvent(null, "tg_send_failed", { method, error: redactText(String(lastError?.message || "unknown")).slice(0, 300) });
    } catch {}
  }
  throw lastError || new Error(`TG ${method}: неизвестная ошибка`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Разбивка длинного текста ≤limit с переносом по абзацам/строкам/предложениям (порт из telegram-send.js). */
export function splitMessage(text, limit = 3800) {
  const value = String(text || "").trim();
  if (value.length <= limit) return [value];
  const parts = [];
  let rest = value;
  while (rest.length > limit) {
    let cut = -1;
    for (const sep of ["\n\n", "\n", ". ", " "]) {
      cut = rest.lastIndexOf(sep, limit);
      if (cut > limit * 0.5) { cut += sep === ". " ? 1 : 0; break; }
      cut = -1;
    }
    if (cut <= 0) cut = limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts.map((part, i) => parts.length > 1 ? `${part}\n[${i + 1}/${parts.length}]` : part);
}

/** Текст в чат (reply на message_id задачи), с разбивкой. Возвращает id последнего сообщения. */
export async function sendText(chatId, text, { replyTo = null, keyboard = null, silent = false } = {}) {
  const parts = splitMessage(text);
  let lastId = null;
  for (const [i, part] of parts.entries()) {
    const body = { chat_id: chatId, text: part, disable_notification: silent };
    if (replyTo && i === 0) body.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
    if (keyboard && i === parts.length - 1) body.reply_markup = { inline_keyboard: keyboard };
    const result = await tg("sendMessage", body);
    lastId = result.message_id;
  }
  return lastId;
}

export async function editText(chatId, messageId, text, { keyboard = null } = {}) {
  const body = { chat_id: chatId, message_id: messageId, text: String(text).slice(0, 4000) };
  if (keyboard) body.reply_markup = { inline_keyboard: keyboard };
  try {
    return await tg("editMessageText", body, { attempts: 1 });
  } catch (error) {
    if (String(error.message).includes("message is not modified")) return null;
    throw error;
  }
}

const PHOTO_EXT = new Set([".jpg", ".jpeg", ".png", ".webp"]);

/** Файл в чат: фото — sendPhoto с фолбэком в sendDocument (порт из telegram-delivery.js). */
export async function sendFile(chatId, filePath, { replyTo = null, caption = null } = {}) {
  const size = fs.statSync(filePath).size;
  if (size > CONFIG.telegramArtifactMaxBytes) {
    throw new Error(`Файл ${path.basename(filePath)} больше лимита Telegram (${Math.round(size / 1e6)}MB)`);
  }
  const name = path.basename(filePath);
  const buffer = fs.readFileSync(filePath);
  const asForm = (method, field) => {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (caption) form.append("caption", String(caption).slice(0, 900));
    if (replyTo) form.append("reply_parameters", JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
    form.append(field, new Blob([buffer]), name);
    return tg(method, form);
  };
  if (PHOTO_EXT.has(path.extname(name).toLowerCase())) {
    try {
      return await asForm("sendPhoto", "photo");
    } catch {
      return await asForm("sendDocument", "document"); // фолбэк как у ТИМа
    }
  }
  return asForm("sendDocument", "document");
}

export async function answerCallback(callbackId, text = "") {
  try {
    await tg("answerCallbackQuery", { callback_query_id: callbackId, text: String(text).slice(0, 190) }, { attempts: 1 });
  } catch { /* не критично */ }
}

/** Long-poll getUpdates. */
export async function getUpdates(offset, { timeoutSec = 50 } = {}) {
  return tg("getUpdates", { offset, timeout: timeoutSec, allowed_updates: ["message", "callback_query"] },
    { attempts: 1, timeoutMs: (timeoutSec + 15) * 1000 });
}

/** Скачать файл Telegram (голосовое и т.п.) во временный каталог. Возвращает путь. */
export async function downloadTgFile(fileId, destDir) {
  if (isFake()) throw new Error("fake-tg: файлов нет");
  // tg() уже возвращает data.result — БЕЗ повторной распаковки .result
  // (двойная распаковка ломала скачивание всех файлов: «getFile: нет file_path»).
  const info = await tg("getFile", { file_id: fileId });
  const filePath = info?.file_path;
  if (!filePath) throw new Error("getFile: нет file_path");
  const url = `https://api.telegram.org/file/bot${CONFIG.telegramToken}/${filePath}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`скачивание файла: HTTP ${r.status}`);
  const fs = await import("node:fs");
  const path = await import("node:path");
  fs.mkdirSync(destDir, { recursive: true });
  const out = path.join(destDir, path.basename(filePath));
  fs.writeFileSync(out, Buffer.from(await r.arrayBuffer()));
  return out;
}
