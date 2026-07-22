const SECRET_PATTERNS = [
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED]" },
  { pattern: /\b(?:Bearer\s+)[A-Za-z0-9._~+\/-]{12,}/gi, replacement: "Bearer [REDACTED]" },
  { pattern: /\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, replacement: "[REDACTED]" },
  { pattern: /((?:api[_-]?key|token|password|secret)\s*[=:]\s*)[^\s,;"']+/gi, replacement: "$1[REDACTED]" },
];

export function redactText(value, maxLength = 20_000) {
  let text = String(value ?? "");
  for (const { pattern, replacement } of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  if (text.length > maxLength) text = text.slice(0, maxLength) + "\n…[truncated]";
  return text;
}

export function sanitizeValue(value, depth = 0) {
  if (depth > 8) return "[depth-limit]";
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.slice(0, 500).map((item) => sanitizeValue(item, depth + 1));
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (/token|password|secret|api[_-]?key|authorization/i.test(key)) out[key] = "[REDACTED]";
    else out[key] = sanitizeValue(item, depth + 1);
  }
  return out;
}
