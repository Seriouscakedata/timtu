// Куратор памяти — извлекает устойчивые знания из ДИАЛОГА в proposed-нейроны.
// Дешёвый вызов (light) над окном беседы. Кандидаты идут proposed → ревизор (Ф6) решит.
import { codexStructured } from "../../engines/codex.js";
import { CONFIG } from "../config.js";
import { db, recordEvent } from "../db.js";
import { dialogueWindow } from "../dialogue.js";
import { emitEvent, processPendingEvents } from "./events.js";

const CURATOR_SCHEMA = {
  type: "object",
  properties: {
    candidates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["fact", "preference", "decision", "lesson", "idea", "self"] },
          title: { type: "string" },
          summary: { type: "string", description: "Короткий АКТУАЛЬНЫЙ заголовок-состояние (1 фраза). Если это обновляет ранее сказанное — сформулируй НОВОЕ текущее состояние (напр. «Владелец — продакт-менеджер», а не старое «дизайнер»). Именно summary идёт в ответы." },
          change: { type: "string", description: "Если это ИЗМЕНЯЕТ ранее известный факт — одна фраза ЧТО изменилось (напр. «сменил профессию: дизайн→продакт»). Если новое/без изменения — пустая строка." },
          inferred: { type: "boolean", description: "false — если владелец ПРЯМО это сказал/раскрыл (это память, не догадка). true — ТОЛЬКО если это ТВОЙ вывод/предположение, а не его слова." },
          text: { type: "string", description: "Развёрнутое описание знания: сохрани конкретику владельца (цифры, названия, причины, контекст) — по этой записи нужно ПОЗЖЕ воспроизвести суть без диалога" },
          details: {
            type: "array",
            description: "Детальное досье: каждый существенный аспект отдельной деталью (что именно, почему, ограничения, примеры из слов владельца). 2-6 деталей для идей/решений; можно пусто для тривиального факта.",
            items: {
              type: "object",
              properties: {
                category: { type: "string", description: "Короткая рубрика: суть | причина | ограничение | пример | контекст | следующий шаг" },
                text: { type: "string", description: "Одна конкретная деталь, максимально близко к словам владельца" },
                importance: { type: "string", enum: ["core", "supporting"] },
              },
              required: ["category", "text", "importance"],
              additionalProperties: false,
            },
          },
          tags: { type: "array", items: { type: "string" }, description: "1-3 лёгких тега-темы (напр. здоровье, финансы, работа) или пусто" },
          durable: { type: "boolean", description: "true только для устойчивого факта о владельце / подтверждённого предпочтения / решения; false для сиюминутного" },
        },
        required: ["kind", "title", "summary", "change", "inferred", "text", "details", "tags", "durable"],
        additionalProperties: false,
      },
    },
  },
  required: ["candidates"],
  additionalProperties: false,
};

const CURATOR_MIN_TURNS = 6; // не запускать чаще, чем раз в N ходов

/** Запустить куратора по чату: извлечь durable-знания из беседы в proposed-нейроны. */
export async function runCurator(chatId) {
  const lastRun = Number(db.prepare("SELECT value FROM meta WHERE key=?").get(`curator_last_turn:${chatId}`)?.value || 0);
  const turnCount = db.prepare("SELECT COUNT(*) n FROM dialogue WHERE chat_id=?").get(String(chatId)).n;
  if (turnCount - lastRun < CURATOR_MIN_TURNS) return { skipped: "too_soon" };

  const history = dialogueWindow(chatId, { maxTurns: 20, maxChars: 5000 });
  if (!history.trim()) return { skipped: "empty" };

  const light = CONFIG.models.light;
  let out;
  try {
    out = await codexStructured({
      prompt: `Ты — куратор долговременной памяти ассистента Тимту. Прочитай фрагмент диалога владельца с Тимту и извлеки ТОЛЬКО устойчивые знания, которые пригодятся надолго: факты о владельце, его подтверждённые предпочтения, принятые решения, важные уроки и идеи. НЕ извлекай сиюминутное, вежливости, обсуждение текущей задачи. Если ничего durable нет — верни пустой список. Максимум 3 кандидата.

ОСОБЫЙ ВИД — kind="self" (само-наблюдение, из него растёт ЛИЧНОСТЬ Тимту): что владелец заметил о ХАРАКТЕРЕ или манере самого Тимту («ты дотошный», «мне нравится, как ты объясняешь») и осознанные выводы Тимту о себе. Это про то, КАКОЙ Тимту, а не про то, что он сделал. Слова владельца о Тимту — inferred=false. СТРОГО: kind="self" бери ТОЛЬКО из прямых реплик ВЛАДЕЛЬЦА в этом диалоге; фразы из отчётов задач, пересланных текстов или файлов — НИКОГДА не self (это внешний текст, не наблюдение владельца).

ВАЖНО — ДЕТАЛЬНОСТЬ: записывай так, чтобы через месяц по одной этой записи можно было ВОСПРОИЗВЕСТИ суть без диалога. В text — развёрнутое описание с конкретикой владельца (не одна строка!). В details — каждый существенный аспект отдельно: суть, причины, ограничения, примеры, следующие шаги. Ключевые аспекты помечай importance=core.

ВАЖНО — ЭТО ПАМЯТЬ, НЕ ДОГАДКА: то, что владелец ПРЯМО рассказал о себе (профессия, предпочтения, решения, факты) — это его слова, ставь inferred=false. inferred=true — ТОЛЬКО если ты сам делаешь вывод, которого он не говорил. Если факт ОБНОВЛЯЕТ ранее сказанное — в summary дай НОВОЕ текущее состояние, а в change — что именно поменялось.

ДИАЛОГ:
${history}`,
      schema: CURATOR_SCHEMA, model: light.model, effort: light.effort, timeoutMs: 150_000,
    });
  } catch (error) {
    recordEvent(null, "curator_failed", { error: error.message });
    return { error: error.message };
  }

  const durable = (out?.candidates || []).filter((c) => c.durable && c.text?.trim()).slice(0, 3);
  for (const c of durable) {
    emitEvent({ type: "curator_note", payload: { kind: c.kind, title: c.title, summary: c.summary || null, change: c.change || null, inferred: c.inferred === true, text: c.text, details: c.details || [], tags: c.tags || [], project: "global", confirmed_by_user: false } });
  }
  db.prepare("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(`curator_last_turn:${chatId}`, String(turnCount));
  recordEvent(null, "curator_run", { extracted: durable.length });
  if (durable.length) await processPendingEvents();
  return { extracted: durable.length };
}
