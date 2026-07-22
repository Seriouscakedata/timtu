function idKey(value) {
  return value === undefined || value === null || value === "" ? null : String(value);
}

function idNumber(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
}

function pick(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return null;
}

export function normalizeTelegramOrigin(input = {}, fallback = {}) {
  const source = input?.source || fallback?.source || "telegram";
  const chatId = idKey(pick(input.chatId, input.chat_id, fallback.chatId, fallback.chat_id));
  const updateId = idKey(pick(input.updateId, input.update_id, fallback.updateId, fallback.update_id));
  const messageId = idKey(pick(input.messageId, input.message_id, fallback.messageId, fallback.message_id));
  const messageThreadId = idKey(pick(
    input.messageThreadId,
    input.message_thread_id,
    input.threadId,
    input.thread?.messageThreadId,
    input.thread?.message_thread_id,
    fallback.messageThreadId,
    fallback.message_thread_id,
    fallback.threadId,
    fallback.thread?.messageThreadId,
    fallback.thread?.message_thread_id
  ));
  const replyToMessageId = idKey(pick(
    input.replyToMessageId,
    input.reply_to_message_id,
    input.thread?.replyToMessageId,
    input.thread?.reply_to_message_id,
    fallback.replyToMessageId,
    fallback.reply_to_message_id,
    fallback.thread?.replyToMessageId,
    fallback.thread?.reply_to_message_id
  ));
  return {
    source,
    updateId,
    chatId,
    messageId,
    senderId: idKey(pick(input.senderId, input.sender_id, fallback.senderId, fallback.sender_id)),
    date: pick(input.date, fallback.date),
    receivedAt: pick(input.receivedAt, input.received_at, fallback.receivedAt, fallback.received_at) || new Date().toISOString(),
    thread: {
      messageThreadId,
      replyToMessageId,
    },
  };
}

export function telegramOriginIdempotencyKeys(input = {}, fallback = {}) {
  const normalized = normalizeTelegramOrigin(input || {}, fallback || {});
  const source = idKey(normalized.source || "telegram");
  const chatId = idKey(normalized.chatId);
  const updateId = idKey(normalized.updateId);
  const messageId = idKey(normalized.messageId);
  if (!source || !chatId || (!updateId && !messageId)) return [];
  const prefix = `telegram-origin:v1:source=${source}:chat=${chatId}`;
  const keys = [];
  if (updateId) keys.push(`${prefix}:update=${updateId}`);
  if (messageId) keys.push(`${prefix}:message=${messageId}`);
  return keys;
}

export function telegramOriginIdempotencyKey(input = {}, fallback = {}) {
  return telegramOriginIdempotencyKeys(input, fallback)[0] || null;
}

export function telegramOriginsMatch(left = {}, right = {}) {
  const rightKeys = new Set(telegramOriginIdempotencyKeys(right));
  if (!rightKeys.size) return false;
  return telegramOriginIdempotencyKeys(left).some((key) => rightKeys.has(key));
}

export function originFromTelegramUpdate(update, msg, source = {}) {
  return normalizeTelegramOrigin({
    updateId: update?.update_id,
    chatId: source.chatId ?? msg?.chat?.id,
    senderId: source.senderId ?? msg?.from?.id,
    messageId: msg?.message_id,
    messageThreadId: msg?.message_thread_id,
    replyToMessageId: msg?.reply_to_message?.message_id,
    date: msg?.date,
    receivedAt: new Date().toISOString(),
  });
}

export function validateTelegramOriginContext(origin) {
  const normalized = normalizeTelegramOrigin(origin);
  const missing = [];
  if (normalized.source !== "telegram") missing.push("source");
  if (!normalized.updateId) missing.push("updateId");
  if (!normalized.chatId) missing.push("chatId");
  if (!normalized.messageId) missing.push("messageId");
  if (!normalized.thread || !Object.prototype.hasOwnProperty.call(normalized.thread, "messageThreadId")) {
    missing.push("thread");
  }
  return { ok: missing.length === 0, missing, origin: normalized };
}

export function telegramReplyContext(origin, fallback = {}) {
  const normalized = normalizeTelegramOrigin(origin || {}, fallback || {});
  return {
    chatId: normalized.chatId,
    updateId: normalized.updateId,
    replyToMessageId: normalized.messageId,
    messageThreadId: normalized.thread?.messageThreadId || null,
  };
}

export function applyTelegramReplyContext(body, { origin = null, replyToMessageId = null, messageThreadId = null } = {}) {
  const context = telegramReplyContext(origin || {}, { messageId: replyToMessageId, messageThreadId });
  const out = { ...body };
  const threadId = idNumber(messageThreadId ?? context.messageThreadId);
  const replyId = idNumber(replyToMessageId ?? context.replyToMessageId);
  if (threadId !== null) out.message_thread_id = threadId;
  if (replyId !== null) {
    out.reply_parameters = {
      message_id: replyId,
      allow_sending_without_reply: true,
    };
  }
  return out;
}
