// Второй мозг — Claude (Фэйбл 5 / Опус 4.8) для сложных мест: независимый аудит,
// доктор при провалах, ревью самоправок, дуэт-брейншторм (сол+фэйбл → синтез).
// ЖЕЛЕЗНОЕ ПРАВИЛО владельца: Claude недоступен (не авторизован/упал) → те же роли
// молча выполняет codex (deep-профиль) — система работает всегда, вторая модель
// лишь усиливает, никогда не блокирует.
import fs from "node:fs";
import path from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { CONFIG } from "./config.js";
import { claudeAvailable } from "../engines/claude.js";
import { codexStructured, runCodexTask } from "../engines/codex.js";
import { db, workFiles, recordEvent } from "./db.js";
import { findNote } from "./memory/store.js";
import { searchMemory } from "./memory/search.js";
import { embedQuery, embeddingsAvailable } from "./memory/embeddings.js";
import { dialogueWindow } from "./dialogue.js";
import { getProject } from "./projects.js";

/** ЧИСТЫЙ выбор исполнителя роли (тестируемо): claude доступен → максимальная модель, иначе codex deep. */
export function pickSecondBrain(available) {
  if (available) return { engine: "claude", model: CONFIG.models.secondBrain?.model || "claude-fable-5", label: "Фэйбл" };
  const deep = CONFIG.models.deep || CONFIG.models.default;
  return { engine: "codex", model: deep.model, effort: deep.effort || "high", label: "Сол" };
}

/** Структурированный вызов Claude без гейта: только чтение (Read/Grep/Glob), схема ответа. */
async function claudeStructured({ prompt, model, schema, cwd, timeoutMs = 240_000 }) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const q = query({
      prompt,
      options: {
        model, cwd: cwd || CONFIG.workspaceDir, maxTurns: 30, abortController: abort,
        jsonSchema: schema, permissionMode: "default",
        allowedTools: ["Read", "Grep", "Glob"],
        canUseTool: async (toolName, input) =>
          ["Read", "Grep", "Glob"].includes(toolName)
            ? { behavior: "allow", updatedInput: input }
            : { behavior: "deny", message: "только чтение" },
      },
    });
    let structured = null; let raw = "";
    for await (const msg of q) {
      if (msg.type === "result") { structured = msg.structured_output ?? null; raw = typeof msg.result === "string" ? msg.result : ""; }
    }
    if (!structured) { try { structured = JSON.parse(raw); } catch {} }
    if (!structured) throw new Error("claude: пустой структурированный ответ");
    return structured;
  } finally { clearTimeout(timer); }
}

/** Вызов роли вторым мозгом с автофолбэком на codex (read-only). */
export async function brainStructured({ prompt, schema, cwd = null, timeoutMs = 240_000 }) {
  const brain = pickSecondBrain(await claudeAvailable());
  try {
    if (brain.engine === "claude") {
      const out = await claudeStructured({ prompt, model: brain.model, schema, cwd, timeoutMs });
      return { ...out, _by: brain.label };
    }
  } catch { /* claude споткнулся → тихо на codex */ }
  const deep = CONFIG.models.deep || CONFIG.models.default;
  const out = await codexStructured({ prompt, schema, model: deep.model, effort: deep.effort || "high", timeoutMs });
  return { ...out, _by: "Сол" };
}

/**
 * КОНТЕКСТ-ПАКЕТ для доктора/аудитора/ревью (требование владельца: они должны знать,
 * ЧТО это, ЗАЧЕМ, ЧТО ЗА ПРОЕКТ и ЧТО БЫЛО РАНЬШЕ). Детерминированно, без LLM.
 */
export async function buildRepairContext(task, { errorText = "" } = {}) {
  const parts = [];
  parts.push(`ЗАДАЧА #${task.id} «${task.title}» [${task.tier || "default"}${task.needs_grill ? ", после гриль-интервью" : ""}]:\n${String(task.prompt || "").slice(0, 1500)}`);
  if (task.project_slug) {
    const proj = getProject(task.project_slug);
    const wNote = findNote(`project.global.work-${task.project_slug}`);
    if (wNote) {
      const stages = (wNote.meta.milestones || []).filter((m) => String(m.source_event || "").endsWith(":stage")).map((m) => m.title);
      parts.push(`ПРОЕКТ «${proj?.title || task.project_slug}»: ${wNote.meta.summary || ""}${stages.length ? `\nВехи: ${stages.join(" → ")}` : ""}`);
    }
    const wf = workFiles(task.project_slug, 5);
    if (wf.length) parts.push(`Файлы проекта:\n${wf.map((f) => `- ${f.abs_path}`).join("\n")}`);
    try {
      const map = fs.readFileSync(path.join(task.workspace || proj?.path || "", "AGENTS.md"), "utf8").slice(0, 4000);
      if (map) parts.push(`КАРТА ПРОЕКТА:\n${map}`);
    } catch {}
  }
  // Решения/инварианты — ГАРАНТИРОВАННО прямым запросом (свежие решения проекта и глобальные),
  // семантический поиск — только добивка похожими уроками. «№40 обязана знать решения №10».
  const seen = new Set();
  const lines = [];
  for (const r of db.prepare(`SELECT id, kind, title, summary FROM neurons
      WHERE status='active' AND kind IN ('decision','invariant') ORDER BY updated_at DESC LIMIT 6`).all()) {
    seen.add(r.id);
    lines.push(`- [${r.kind}] ${r.title}: ${String(r.summary || "").slice(0, 140)}`);
  }
  if (embeddingsAvailable()) {
    try {
      const qv = await embedQuery(`${task.title} ${String(task.prompt).slice(0, 200)}`);
      for (const h of searchMemory(task.title, { project: "global", limit: 10, queryVector: qv })
        .filter((h) => ["lesson", "risk"].includes(h.kind) && !seen.has(h.id)).slice(0, 3)) {
        lines.push(`- [${h.kind}] ${h.title}: ${String(h.summary || "").slice(0, 140)}`);
      }
    } catch {}
  }
  if (lines.length) parts.push(`РЕШЕНИЯ/УРОКИ ИЗ ПАМЯТИ (уважай их):\n${lines.join("\n")}`);
  const dlg = dialogueWindow(task.chat_id, { maxTurns: 8, maxChars: 1500 });
  if (dlg) parts.push(`НЕДАВНИЙ ДИАЛОГ С ВЛАДЕЛЬЦЕМ:\n${dlg}`);
  if (errorText) parts.push(`ЧТО ПОШЛО НЕ ТАК:\n${String(errorText).slice(0, 1200)}`);
  return parts.join("\n\n");
}

// ── Роли ──
const DOCTOR_SCHEMA = {
  type: "object",
  properties: {
    diagnosis: { type: "string", description: "Причина провала своими словами, 1-3 предложения" },
    plan: { type: "string", description: "Конкретный пошаговый план починки для исполнителя (он продолжит ту же сессию). Пусто, если починка невозможна/не нужна." },
  },
  required: ["diagnosis", "plan"], additionalProperties: false,
};

/** Доктор: диагноз провала + план починки (второй взгляд другой моделью). */
export async function runDoctor(task, errorText) {
  const ctx = await buildRepairContext(task, { errorText });
  return brainStructured({
    cwd: task.workspace || null, schema: DOCTOR_SCHEMA,
    prompt: `Ты — ДОКТОР: независимый диагност провалившейся задачи ассистента. Исполнитель (другая модель) попробовал и не смог. Твоя ценность — ДРУГОЙ взгляд: не повторяй его подход, найди настоящую причину. Можешь читать файлы рабочего каталога (Read/Grep/Glob).\n\n${ctx}\n\nПоставь диагноз и дай исполнителю конкретный план (он продолжит ТУ ЖЕ сессию в том же каталоге).`,
  });
}

const AUDIT_SCHEMA = {
  type: "object",
  properties: {
    pass: { type: "boolean", description: "true — результат принят" },
    issues: { type: "array", items: { type: "string" }, description: "Конкретные проблемы, требующие доработки (пусто при pass)" },
    note: { type: "string", description: "Однострочный вердикт для владельца" },
  },
  required: ["pass", "issues", "note"], additionalProperties: false,
};

/** Аудитор: независимая приёмка сложной работы (кросс-модельная страховка). */
export async function runAudit(task, submission, workspace) {
  const ctx = await buildRepairContext(task);
  const files = (submission.files || []).join("; ") || "(файлы в каталоге)";
  return brainStructured({
    cwd: workspace, schema: AUDIT_SCHEMA,
    prompt: `Ты — независимый АУДИТОР результата (другая модель, чем исполнитель — твоя ценность в свежем взгляде). АДВЕРСАРИАЛЬНО проверь работу: открой и прочитай результат (Read/Grep/Glob в каталоге), сверь с постановкой и решениями памяти. Ищи: несоответствие задаче, битые/пустые файлы, противоречия принятым решениям, очевидные ошибки содержания. НЕ придирайся к вкусовщине — только реальные проблемы.\n\n${ctx}\n\nОТЧЁТ ИСПОЛНИТЕЛЯ: ${String(submission.summary || "").slice(0, 600)}\nЗАЯВЛЕННЫЕ ФАЙЛЫ: ${files}\n\nВердикт: pass или конкретные issues для доработки.`,
  });
}

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["safe", "risky"], description: "safe — можно показывать владельцу; risky — есть серьёзные риски" },
    risks: { type: "array", items: { type: "string" }, description: "Главные риски/упущения диффа (≤3, конкретно)" },
  },
  required: ["verdict", "risks"], additionalProperties: false,
};

/** Ревью самоправки: вторая пара глаз на дифф ДО показа владельцу. */
export async function reviewSelfEdit(task, diffText) {
  return brainStructured({
    cwd: CONFIG.selfDir, schema: REVIEW_SCHEMA, timeoutMs: 180_000,
    prompt: `Ты — ревьюер САМОПРАВКИ ассистента Тимту (он правит собственный код; другая модель писала дифф — твоя ценность в независимом взгляде). Задача правки: «${task.title}»: ${String(task.prompt).slice(0, 500)}\n\nДИФФ:\n${String(diffText).slice(0, 12000)}\n\nОцени: что может сломаться, что упущено, не ослаблены ли предохранители. Только серьёзное (вердикт risky) — стилистику не считаем.`,
  });
}

// ── Дуэт-брейншторм: две сильные модели параллельно → синтез (хитрость владельца) ──
const IDEA_SCHEMA = {
  type: "object",
  properties: { reply: { type: "string", description: "Развёрнутый вклад в обсуждение: идеи/критика/ходы мысли. По-русски." } },
  required: ["reply"], additionalProperties: false,
};

// ── ДУО-ИССЛЕДОВАНИЕ: бриф → два параллельных исследователя → синтез ──
// Задумка владельца: гриль собирает бриф, затем ПАРАЛЛЕЛЬНО ищут сол (xhigh) и
// Опус 4.8 (xhigh), а сол (medium) сводит оба взгляда в один отчёт + краткое
// пояснение (оно же — основа нейрона-исследования с evidence-файлом).
// Claude недоступен → честный одноголовый режим (железное правило: вторая
// модель усиливает, но никогда не блокирует).

function researcherPrompt(brief, outFile) {
  return `Ты — независимый ИССЛЕДОВАТЕЛЬ. Проведи исследование по брифу: ищи в сети (встроенный веб-поиск), сверяй факты по независимым источникам, не выдумывай цифры и рейтинги — чего нет в источниках, того нет и в отчёте.
Результат запиши в файл ${outFile} (Markdown, по-русски): структура из брифа; у каждого важного факта — ссылка на источник; в конце раздел «Что проверить/что не удалось выяснить».
Сдача: status="ok", files=["${outFile}"], summary — 3-5 фраз главных выводов.

БРИФ ИССЛЕДОВАНИЯ:
${brief}`;
}

async function claudeResearch({ brief, cwd, signal, onProgress, timeoutMs = 20 * 60_000 }) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const onAbort = () => abort.abort();
  if (signal) signal.addEventListener("abort", onAbort, { once: true });
  const TOOLS = ["WebSearch", "WebFetch", "Read", "Write", "Edit"];
  // ТОЛЬКО абсолютный путь: SDK-сессия может резолвить относительные пути НЕ от options.cwd
  // (инцидент второго прогона: полный отчёт уехал в C:\Users\<home>\out\ и «потерялся»).
  const absOut = path.join(cwd, "out", "research-opus.md").replace(/\\/g, "/");
  try {
    const q = query({
      // Файл — С ПЕРВОГО ХОДА: сначала скелет отчёта, дописывать по ходу исследования.
      // Иначе модель копит всё «в голове», упирается в лимит ходов и уходит без файла
      // (инцидент первого прогона: 14 минут работы, файла нет).
      prompt: researcherPrompt(brief, absOut) + `\nДИСЦИПЛИНА ФАЙЛА: ПЕРВЫМ ЖЕ действием создай ${absOut} со скелетом отчёта (заголовки разделов из брифа) и ДОПОЛНЯЙ его после каждых 2-3 поисков. Файл важнее полноты: лучше неполный отчёт на диске, чем полный в голове. Пиши ТОЛЬКО по этому АБСОЛЮТНОМУ пути — никаких относительных путей.`,
      options: {
        model: "claude-opus-4-8", cwd, maxTurns: 150, abortController: abort,
        permissionMode: "default",
        allowedTools: TOOLS, // bare-имена автоапрувятся (canUseTool ими затеняется — прогресс снимаем со стрима)
      },
    });
    let raw = "";
    for await (const msg of q) {
      if (msg.type === "assistant") {
        for (const b of msg.message?.content || []) {
          if (b.type === "tool_use") onProgress?.({ phase: "started", text: `опус: ${b.name}${b.input?.query ? " " + String(b.input.query).slice(0, 60) : ""}`, itemType: "tool" });
        }
      }
      if (msg.type === "result") raw = typeof msg.result === "string" ? msg.result : "";
    }
    const file = path.join(cwd, "out", "research-opus.md");
    if (!fs.existsSync(file)) {
      recordEvent(null, "opus_research_no_file", { tail: raw.slice(-400) }); // диагноз: чем он закончил
      throw new Error(`опус не записал отчёт (финал: ${raw.slice(-120) || "пусто"})`);
    }
    return { file, summary: raw.slice(0, 800) };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Полный конвейер после брифа. Возвращает submission-совместимый объект синтеза
 * (files/summary/notes/memory_candidates) + mode ("duo"/"solo") + usage-токены codex-ветки.
 */
export async function runDuoResearch({ brief, workspace, signal, onProgress = () => {} }) {
  const deep = CONFIG.models.deep || CONFIG.models.default;
  onProgress({ phase: "started", text: "дуо-исследование: запускаю двух исследователей", itemType: "research" });
  const claudeUp = await claudeAvailable();
  const codexOut = path.join(workspace, "out", "research-codex.md");
  const codexP = runCodexTask({
    prompt: researcherPrompt(brief, "out/research-codex.md"),
    cwd: workspace, model: deep.model, effort: "xhigh",
    maxItems: CONFIG.deepTaskItems, timeoutMs: 25 * 60_000, signal, onProgress,
  }).catch((e) => ({ error: e }));
  const opusP = claudeUp
    ? claudeResearch({ brief, cwd: workspace, signal, onProgress }).catch((e) => ({ error: e }))
    : Promise.resolve(null);
  let [codexR, opusR] = await Promise.all([codexP, opusP]);
  // Спасение исследователя: обрыв по предохранителю при живой сессии → «сведи и сдай» (1 раз).
  if (codexR?.error && /лимит шагов|лимит времени|застрял/.test(String(codexR.error.message)) && codexR.error.sessionId && !signal?.aborted) {
    onProgress({ phase: "started", text: "исследователь упёрся в предохранитель — прошу сдать собранное", itemType: "research" });
    codexR = await runCodexTask({
      prompt: `СТОП: предохранитель. НЕ продолжай поиск. Сведи УЖЕ собранное в out/research-codex.md как есть (с пометкой, чего не успел) и сдай status="ok", files=["out/research-codex.md"].`,
      cwd: workspace, model: deep.model, effort: "medium", resumeSessionId: codexR.error.sessionId,
      maxItems: 40, timeoutMs: 10 * 60_000, signal, onProgress,
    }).catch((e) => ({ error: e }));
  }
  // Файл — единственная правда: fallback-сдача codex могла прочитать чужой .timtu-last.json.
  const codexOk = codexR && !codexR.error && codexR.submission?.status === "ok" && fs.existsSync(codexOut);
  const opusOk = opusR && !opusR.error;
  if (!codexOk && !opusOk) {
    const err = codexR?.error || new Error("оба исследователя не сдали результат");
    delete err.sessionId; // НЕ затирать сессию брифа в task.session_id сессией исследователя (ретрай/доктор целятся в бриф)
    err.usage = codexR?.usage || err.usage;
    throw err;
  }
  // Отмена владельцем между исследователями и синтезом — не доставлять втихую.
  if (signal?.aborted) { const e = new Error("Задача отменена владельцем"); throw e; }
  const usage = codexR?.usage || null;

  // Синтез: сол medium читает оба отчёта и сводит в один + нейрон-кандидат.
  const views = [
    codexOk ? "out/research-codex.md" : null,
    opusOk ? "out/research-opus.md" : null,
  ].filter(Boolean);
  const mode = views.length === 2 ? "duo" : "solo";
  const synthesis = await runCodexTask({
    prompt: `Ты — СИНТЕЗАТОР исследования. В каталоге лежат ${views.length === 2 ? "ДВА независимых отчёта двух исследователей" : "отчёт исследователя"}: ${views.join(", ")}.
Сведи в ОДИН итоговый отчёт out/research.md (Markdown, по-русски): объедини находки, противоречия источников отметь явно (это ценно), убери повторы, сохрани ссылки на источники, структура — из брифа. НЕ выдумывай ничего сверх отчётов.
Сдача строго: status="ok"; files=["out/research.md"]; summary = КРАТКОЕ ПОЯСНЕНИЕ (5-8 фраз: главные выводы и рекомендация — владелец прочтёт это в чате); notes = чего не хватило/что проверить; memory_candidates = РОВНО ОДИН кандидат: kind="fact", title «Исследование: <тема коротко>», text = выводы исследования развёрнуто (чтобы через месяц воспроизвести суть без файла), details по главным находкам, evidence_file "out/research.md", tags по теме.

БРИФ (для структуры и темы):
${brief.slice(0, 2000)}`,
    cwd: workspace, model: deep.model, effort: "medium",
    maxItems: 80, timeoutMs: 15 * 60_000, signal, onProgress,
  });
  if (synthesis.submission?.status !== "ok") {
    const e = new Error(`синтез не сдал отчёт: ${synthesis.submission?.notes || synthesis.submission?.summary || "?"}`);
    e.usage = synthesis.usage || null;
    throw e;
  }
  return {
    submission: synthesis.submission, mode, usage, synthUsage: synthesis.usage || null,
    synthSessionId: synthesis.sessionId || null, // followups/правки продолжают СИНТЕЗ-сессию (она знает отчёт), не бриф
    heads: { codex: codexOk, opus: opusOk }, claudeUp,
  };
}

export async function duoBrainstorm({ text, history }) {
  const deep = CONFIG.models.deep || CONFIG.models.default;
  const base = `Владелец хочет ПОДУМАТЬ ВМЕСТЕ (брейншторм/критика/генерация идей). Дай сильный самостоятельный вклад: неожиданные углы, честную критику, конкретные идеи. Без воды и поддакивания.\n\nКОНТЕКСТ ДИАЛОГА:\n${history || "(начало)"}\n\nСООБЩЕНИЕ ВЛАДЕЛЬЦА:\n${text}`;
  const solP = codexStructured({ prompt: base, schema: IDEA_SCHEMA, model: deep.model, effort: "high", timeoutMs: 240_000 }).catch(() => null);
  const claudeUp = await claudeAvailable();
  const fabP = claudeUp
    ? claudeStructured({ prompt: base, model: CONFIG.models.secondBrain?.model || "claude-fable-5", schema: IDEA_SCHEMA, cwd: CONFIG.workspaceDir, timeoutMs: 240_000 }).catch(() => null)
    : Promise.resolve(null);
  const [sol, fab] = await Promise.all([solP, fabP]);
  if (!sol && !fab) throw new Error("оба мозга недоступны");
  if (!sol || !fab) {
    // одна голова — отдаём её вклад как есть (честно подписываем)
    return { reply: (sol || fab).reply, mode: sol ? "solo:Сол" : "solo:Фэйбл" };
  }
  // Синтез: доступен Claude → синтезирует Фэйбл, иначе сол.
  const synthPrompt = `Два сильных ассистента независимо подумали над сообщением владельца. СИНТЕЗИРУЙ лучший единый ответ: объедини сильные идеи, отметь противоречия взглядов (это ценно!), убери повторы. Ответ владельцу по-русски, живой и структурированный, БЕЗ упоминания «модель А/Б» — просто цельный результат совместного мышления.\n\nСООБЩЕНИЕ ВЛАДЕЛЬЦА:\n${text}\n\n=== ВЗГЛЯД ПЕРВЫЙ ===\n${sol.reply}\n\n=== ВЗГЛЯД ВТОРОЙ ===\n${fab.reply}`;
  const synth = claudeUp
    ? await claudeStructured({ prompt: synthPrompt, model: CONFIG.models.secondBrain?.model || "claude-fable-5", schema: IDEA_SCHEMA, cwd: CONFIG.workspaceDir, timeoutMs: 240_000 }).catch(() => null)
    : await codexStructured({ prompt: synthPrompt, schema: IDEA_SCHEMA, model: deep.model, effort: "high", timeoutMs: 240_000 }).catch(() => null);
  if (!synth) return { reply: fab.reply, mode: "duo-nosynth" };
  return { reply: synth.reply, mode: "duo" };
}
