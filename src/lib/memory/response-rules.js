// Компилятор правил ответа — порт response-rules.js ТИМа. Активные предпочтения о ОБЩЕНИИ
// → LLM компилирует в core/response-style.md (5 секций), который ВСЕГДА в промпте мозга.
// Так память обновляет системный промпт. Идемпотентно + снимок в style_history (откат).
import fs from "node:fs";
import { codexStructured } from "../../engines/codex.js";
import { CONFIG } from "../config.js";
import { db, recordEvent } from "../db.js";
import { findNote } from "./store.js";
import { RESPONSE_STYLE_FILE } from "./paths.js";
import { atomicWrite } from "./serialize.js";

const STYLE_SCHEMA = {
  type: "object",
  properties: {
    addressing: { type: "string", description: "ОБРАЩЕНИЕ И ЯЗЫК: как звать владельца, ты/вы, язык общения. Единственная секция, где уместен факт о владельце (его имя)." },
    structure: { type: "string", description: "СТРУКТУРА ОТВЕТА: порядок подачи (итог→детали), краткость, чего избегать в построении." },
    tone: { type: "string", description: "ТОН: манера общения, как объяснять техническое." },
    format: { type: "string", description: "ФОРМАТ РЕЗУЛЬТАТОВ: форматы файлов и стилистика работ (напр. «презентации только PDF» — с причиной, если известна)." },
    boundaries: { type: "string", description: "ГРАНИЦЫ: что НЕ делать (не менять непрошенное, не выдумывать факты, не трогать персонажей/стиль без просьбы)." },
    clarification: { type: "string", description: "УТОЧНЕНИЯ: когда переспросить, а когда действовать без вопросов." },
    initiative: { type: "string", description: "ИНИЦИАТИВА: что предлагать самому, а что нет." },
  },
  required: ["addressing", "structure", "tone", "format", "boundaries", "clarification", "initiative"],
  additionalProperties: false,
};

/** Источники стиля: активные предпочтения о ФОРМЕ ответов/выдачи + паспорт (имя). */
// Детерминированный пре-фильтр (fail-closed): вкусы о жизни («тёмная тема», еда, быт)
// в компилятор НЕ попадают вовсе — слабую модель нельзя просить «игнорировать» их
// (эффект «не думай о слоне»: отсеянное просачивается мета-комментариями).
// Отсеянные предпочтения продолжают работать через припоминание по релевантности.
const RESPONSE_RX = /ответ|отвеча|обращ|зовут|имя|тон|стил[ье]\s+(ответ|общени)|общени|язык|кратк|формат|презентац|документ|выдач|сдава|отчет|отчёт|уточн|переспр|вопрос|инициатив|эмодзи|юмор|длин/i;
function gatherStyleSources() {
  const rows = db.prepare("SELECT id, kind, title, summary FROM neurons WHERE status='active' AND kind IN ('preference','passport') ORDER BY updated_at DESC LIMIT 40").all()
    .filter((r) => r.kind === "passport" || RESPONSE_RX.test(`${r.title} ${r.summary || ""}`));
  return rows.map((r) => {
    const note = findNote(r.id);
    return { title: r.title, summary: r.summary, details: (note?.meta?.details || []).map((d) => d.text).slice(0, 3) };
  });
}

function renderStyleMarkdown(v) {
  return `# Правила ответа владельцу (всегда в силе, при любом режиме памяти)

## 1. Обращение и язык
${v.addressing}

## 2. Структура ответа
${v.structure}

## 3. Тон
${v.tone}

## 4. Формат результатов
${v.format}

## 5. Границы
${v.boundaries}

## 6. Уточнения
${v.clarification}

## 7. Инициатива
${v.initiative}
`;
}

/** Пересобрать core/response-style.md из активных предпочтений. Идемпотентно. */
export async function compileResponseStyle(reason = "manual") {
  const sources = gatherStyleSources();
  if (!sources.length) return { skipped: "no_sources" };
  const light = CONFIG.models.light;
  let out;
  try {
    out = await codexStructured({
      prompt: `Ты — компилятор ПОСТОЯННЫХ правил общения ассистента Тимту с владельцем (это системный промпт каждого ответа). Собери правила ТОЛЬКО из переданных подтверждённых предпочтений/паспорта. Верни 7 секций.

ЖЁСТКИЙ ФИЛЬТР — что брать, что нет:
- БЕРИ только то, что влияет на ФОРМУ ответов и результатов: как обращаться, как строить ответ, тон, форматы файлов, что не делать, когда уточнять, какую инициативу проявлять.
- БЕРИ только правила о том, КАК ассистенту отвечать и оформлять сдачу (пример: «презентации сдавать в PDF» — форма выдачи). Факты о жизни владельца не включай; имя/обращение — в секцию 1. В секциях только сами правила, без мета-комментариев. Каждое правило клади в СВОЮ секцию по смыслу (формат файлов — в «Формат результатов», не в «Структуру ответа»). Если для секции правил нет — напиши разумный краткий дефолт (например для Уточнений: «неоднозначную задачу уточни одним коротким вопросом, очевидную — делай сразу»).
- Устойчивое и общее — да; сиюминутное и контекстное — нет. Более новое/конкретное побеждает.

КАЧЕСТВО ПРАВИЛ:
- Каждое правило по возможности С ПРИЧИНОЙ («презентации только PDF — владелец смотрит с телефона»): причина делает правило переносимым на новые случаи. Причины ищи в деталях предпочтений; не выдумывай.
- Для 1-2 САМЫХ важных правил добавь микропример «Плохо: … / Хорошо: …» (коротко, одна строка) — примерам следуют лучше, чем описаниям.
- Пиши сжато: каждая секция — 1-4 строки, без воды.

ПОДТВЕРЖДЁННЫЕ ПРЕДПОЧТЕНИЯ И ПАСПОРТ:
${sources.map((s) => `- ${s.title}: ${s.summary}${s.details.length ? " (" + s.details.join("; ") + ")" : ""}`).join("\n")}`,
      schema: STYLE_SCHEMA, model: light.model, effort: light.effort, timeoutMs: 150_000,
    });
  } catch (error) {
    recordEvent(null, "style_compile_failed", { error: error.message });
    return { error: error.message };
  }
  const markdown = renderStyleMarkdown(out);
  // Идемпотентность: не переписываем, если контент тот же.
  const current = (() => { try { return fs.readFileSync(RESPONSE_STYLE_FILE, "utf8"); } catch { return ""; } })();
  if (current.trim() === markdown.trim()) return { unchanged: true };
  // Снимок предыдущего в историю (откат).
  if (current) db.prepare("INSERT INTO style_history(reason, by, content) VALUES(?,?,?)").run("before:" + reason, "compiler", current);
  atomicWrite(RESPONSE_STYLE_FILE, markdown);
  recordEvent(null, "response_style_recompiled", { reason, sources: sources.length });
  return { recompiled: true, sources: sources.length };
}

/** Откат правил ответа к предыдущему снимку. */
export function revertResponseStyle() {
  const prev = db.prepare("SELECT content FROM style_history ORDER BY revision DESC LIMIT 1").get();
  if (!prev) return { skipped: "no_history" };
  atomicWrite(RESPONSE_STYLE_FILE, prev.content);
  return { reverted: true };
}
