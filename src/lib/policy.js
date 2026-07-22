// Политика рисков — порт RULES/parseApprovalCommand из lib/policy.js ТИМа.
// Оценивает ТЕКСТ задачи до запуска движка (task-level gate для Codex).

const RULES = [
  {
    id: "money",
    risk: "critical",
    pattern: /(оплат|покуп|купить|перевести деньги|банк|карта|\bpayment\b|\bpurchase\b|\bbuy\b|\bbilling\b)/i,
  },
  {
    id: "external_send",
    risk: "high",
    pattern: /(опубликов|размести|отправь (?:письмо|сообщение|файл)|загрузи (?:в интернет|на сайт)|\bpublish\b|\bdeploy\b|\bsend email\b|\bpost publicly\b|\bupload\b)/i,
  },
  {
    id: "destructive",
    risk: "high",
    pattern: /(удали|стереть|очисти диск|форматир|\breset --hard\b|\bdrop table\b|remove-item.+-recurse|rm\s+-rf)/i,
  },
  {
    id: "credentials",
    risk: "high",
    pattern: /(парол|токен|секрет|api[_ -]?key|\bcredential\b|\bpassword\b)/i,
  },
  {
    id: "system_admin",
    risk: "high",
    pattern: /(администратор|system32|реестр windows|\bregistry\b|служб[ау]|\bwinget\b|\bchoco\b|драйвер)/i,
  },
];

/** Оценка риска текста задачи. requiresApproval=true → кнопки в TG до запуска. */
export function assessTask(text) {
  const value = String(text || "");
  for (const rule of RULES) {
    if (rule.pattern.test(value)) return { risk: rule.risk, reason: rule.id, requiresApproval: true };
  }
  return { risk: "low", reason: "local_reversible", requiresApproval: false };
}

/** Текстовая грамматика approvals (фолбэк к кнопкам): «подтверждаю approval-…» */
export function parseApprovalCommand(text) {
  const value = String(text || "").trim();
  const approved = value.match(/^(?:подтверждаю|одобряю|approve)\s+(approval-[a-z0-9-]+)$/i);
  if (approved) return { id: approved[1], status: "approved" };
  const rejected = value.match(/^(?:отклоняю|не разрешаю|reject)\s+(approval-[a-z0-9-]+)$/i);
  if (rejected) return { id: rejected[1], status: "rejected" };
  return null;
}
