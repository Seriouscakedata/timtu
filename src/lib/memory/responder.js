// Ответчик диалога с контекстом памяти — второй дешёвый вызов, когда роутер решил,
// что нужна память. Персона + правила ответа + блок памяти + окно диалога.
import { codexStructured } from "../../engines/codex.js";
import { CONFIG } from "../config.js";
import { timtuPersona, responseRules } from "../../prompts.js";


const REPLY_SCHEMA = {
  type: "object",
  properties: { reply: { type: "string" } },
  required: ["reply"],
  additionalProperties: false,
};

/** Ответить владельцу с учётом памяти. memoryText — собранный контекст (из gate). */
export async function respondWithMemory({ text, history, memoryText }) {
  const light = CONFIG.models.light;
  const prompt = `=== ЯДРО ===
${timtuPersona()}

=== КАК ОТВЕЧАТЬ ВЛАДЕЛЬЦУ ===
${responseRules()}
${memoryText || ""}

КОНТЕКСТ ДИАЛОГА (старые → новые):
${history || "(диалог только начинается)"}

Ответь владельцу на его сообщение, опираясь на память выше, если она релевантна. Не выдумывай факты, которых нет ни в памяти, ни в диалоге.

СООБЩЕНИЕ ВЛАДЕЛЬЦА:
${text}`;
  try {
    const out = await codexStructured({ prompt, schema: REPLY_SCHEMA, model: light.model, effort: light.effort, timeoutMs: 150_000 });
    return out?.reply || null;
  } catch {
    return null;
  }
}
