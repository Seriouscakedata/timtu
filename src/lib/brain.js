// Мозг Тимту: классификация входящего сообщения (диалог / задача / ответ на уточнение)
// одним дешёвым вызовом (ярус light). Порт intent-гейта и роутера ТИМа.
import { db, workFiles } from "./db.js";
import { CONFIG } from "./config.js";
import { codexStructured } from "../engines/codex.js";
import { dialogueWindow, dialogueDigestBlock } from "./dialogue.js";
import { buildRouterPrompt, ROUTER_SCHEMA } from "../prompts.js";
import { activity, count } from "./telemetry.js";
import { listProjects, slugify } from "./projects.js";
import { memoryGateFromRouting, preparePlannerMemory } from "./memory/gate.js";
import { respondWithMemory } from "./memory/responder.js";
import { resolveWorkReference, humanAge } from "./memory/work-resolve.js";
import { searchMemory } from "./memory/search.js";
import { embedQuery, embeddingsAvailable } from "./memory/embeddings.js";

const CLARIFY_CONFIDENCE = 0.75;

// Страховка от «переспроса на очевидное»: явный императив-действие в начале сообщения.
// Учитывает опечатки первых букв (с[гн]енери — «сгенерируй»/«сненерируй»).
const IMPERATIVE_RX = /^(с[гн]енери|сдела|созда|нарису|напиш|напеч|построй|сверста|свёрста|найди|собери|переведи|переде|отредакт|поменя|измени|запусти|провер|исправ|почини|удали|добав|скача|установ|обнови|generate|make|create|draw|build|write|fix)/i;
export function looksImperative(text) {
  const t = String(text || "").trim();
  return t.length >= 8 && IMPERATIVE_RX.test(t);
}

/** Один вызов классификатора на заданной модели (light по умолчанию, ретрай — default). */
async function classify({ text, history, pendingClarifications, activeTasks, recentTasks, projects, memoryHint, model }) {
  return codexStructured({
    prompt: buildRouterPrompt({ text, history, pendingClarifications, activeTasks, recentTasks, projects, memoryHint }),
    schema: ROUTER_SCHEMA,
    model: model.model,
    effort: model.effort,
    timeoutMs: 150_000,
  });
}

const iterLabel = (it) => `${it.name}${it.note ? ` (${it.note})` : ""}`;

// Урок инцидента с котом-клоуном: на «фото» нельзя подставлять PDF, слабое совпадение —
// это «не нашёл», а ссылка не может резолвиться в ту же работу, которую задача меняет.
const IMAGE_RX = /\.(png|jpe?g|webp|gif|bmp|svg|avif)$/i;
const WANT_IMAGE_RX = /фото|картин|изображ|рисун|снимок|аватар|облож|image|picture|png|jpe?g/i;
const REF_SCORE_FLOOR = 10; // ниже — совпадение мусорное, честнее переспросить

// Инцидент #23 «покажи кота»: тупое исключение работы-цели убило правильный ответ
// (роутер верно назначил проектом самого кота). Исключение цели уместно ТОЛЬКО при
// намерении «вставить внутрь» (вставь X В цель): там ссылка — про ДРУГОЙ объект.
// «покажи/пришли/замени у него» — ссылка и есть цель, исключать нельзя.
const EMBED_INTENT_RX = /(встав|добав|встро|вмонтир|включи)/i;
export const detectEmbedIntent = (text) => EMBED_INTENT_RX.test(String(text || ""));

/** Пересечение значимых слов (≥4 букв, по 4-буквенным основам): «стих…» ≈ «Стих о коте». */
function titleCoversQuery(title, query) {
  const stems = (s) => (String(s).toLocaleLowerCase("ru").match(/[a-zа-яё]{4,}/g) || []).map((w) => w.slice(0, 4));
  const t = new Set(stems(title));
  return stems(query).some((w) => t.has(w));
}

/**
 * ЧИСТОЕ решение по кандидатам-работам (без побочек — тестируемо). Правила владельца:
 * — нет кандидатов → clarify «не нашёл»; несколько близких работ → clarify «какую»;
 * — несколько вариантов в работе → clarify «какой»; старая работа (не эта беседа) → ПОДТВЕРДИТЬ даже одну;
 * — свежая работа + один вариант → proceed (впишем путь).
 * Страховки: слабый score → «не нашёл»; excludeSlug (работа-цель задачи) исключается —
 * ссылка «вставь то, что генерил» указывает на ДРУГОЙ объект, не на редактируемый файл;
 * запрос про фото/картинку → только файлы-изображения (PDF не подставляем).
 * @returns {{ action:'proceed'|'clarify', question?, appendPrompt? }}
 */
export function decideReference(candidates, { freshMin = 240, query = "", excludeSlug = null } = {}) {
  const wantImage = WANT_IMAGE_RX.test(String(query));
  const base = (candidates || []).filter((c) => c.score >= REF_SCORE_FLOOR);
  const isTarget = (c) => excludeSlug && (c.slug === excludeSlug || slugify(c.title || "") === excludeSlug);
  let pool = base.filter((c) => !isTarget(c));
  // Страховка от опустошения: «добавь строфу в стих, который писал» — цель и ссылка
  // суть ОДНО (название цели покрывает слова ссылки) → цель возвращается в кандидаты.
  if (!pool.length && base.length) {
    const target = base.find((c) => isTarget(c) && titleCoversQuery(c.title, query));
    if (target) pool = [target];
  }
  let droppedForType = false;
  if (wantImage) {
    pool = pool
      .map((c) => ({ ...c, iterations: (c.iterations || []).filter((it) => IMAGE_RX.test(String(it.file))) }))
      .filter((c) => c.iterations.length > 0 || (droppedForType = true, false));
  }
  if (!pool.length) {
    const what = wantImage ? "изображение" : "работу";
    const extra = droppedForType ? " Похожие работы есть, но файлов-картинок в них нет." : "";
    return { action: "clarify", question: `Не нашёл ${what} «${String(query).slice(0, 60)}».${extra} Уточни, что именно, или пришли файл.` };
  }
  candidates = pool;
  const top = candidates[0];
  const secondClose = candidates[1] && (top.score - candidates[1].score) < 25;
  const fresh = top.ageMin <= freshMin; // «в этой же беседе»
  const iters = top.iterations || [];

  if (secondClose) {
    return { action: "clarify",
      question: `Какую работу берём: ${candidates.slice(0, 3).map((w) => `«${w.title}» (${humanAge(w.ageMin)})`).join(" или ")}?`,
      appendPrompt: `КАНДИДАТЫ-РАБОТЫ (файлы):\n${candidates.slice(0, 3).map((w) => `— «${w.title}»: ${(w.iterations || []).map(iterLabel).join(" / ") || "(без файлов)"}`).join("\n")}` };
  }
  if (iters.length > 1) {
    return { action: "clarify",
      question: `Какой вариант из «${top.title}»: ${iters.map(iterLabel).join(" / ")}? (можно «последний»)`,
      appendPrompt: `ВАРИАНТЫ работы «${top.title}» (пути):\n${iters.map((it) => `— ${it.file}${it.note ? ` (${it.note})` : ""}${it.current ? "" : " [старее]"}`).join("\n")}` };
  }
  if (iters.length === 1 && !fresh) {
    return { action: "clarify",
      question: `Нашёл «${top.title}» (${humanAge(top.ageMin)}), файл ${iterLabel(iters[0])}. Это оно?`,
      appendPrompt: `ПРЕДПОЛАГАЕМЫЙ ФАЙЛ (подтверди): ${iters[0].file}` };
  }
  if (iters.length === 1 && fresh) {
    return { action: "proceed", appendPrompt: `ИСПОЛЬЗУЙ ФАЙЛ из прошлой работы «${top.title}»: ${iters[0].file}${iters[0].note ? ` (${iters[0].note})` : ""}` };
  }
  return { action: "clarify", question: `Нашёл работу «${top.title}», но готовых файлов в ней нет. Что взять?` };
}

/**
 * Разрешить ссылку на прошлую работу: поиск + чистое решение.
 * @returns clarify-объект ИЛИ null (тогда task.prompt уже дополнен путём — продолжаем как task).
 */
async function resolveReference(verdict, task) {
  const { candidates } = await resolveWorkReference({ query: verdict.reference_query, timeHint: verdict.time_hint });
  // Работа-цель исключается ТОЛЬКО при намерении «вставить внутрь» («добавь В презентацию
  // кота»): там ссылка — про другой объект, не про редактируемый файл (инцидент PDF-кота).
  // При «покажи/пришли/поправь его» цель и есть ответ — не исключаем (инцидент #23).
  const embed = detectEmbedIntent(`${task.title} ${task.prompt}`);
  const excludeSlug = embed && task.project ? slugify(task.project) : null;
  const d = decideReference(candidates, { freshMin: CONFIG.workFreshMin, query: verdict.reference_query, excludeSlug });
  if (d.appendPrompt) task.prompt += `\n\n${d.appendPrompt}`;
  if (d.action === "clarify") { task.questions = [d.question]; return { kind: "clarify", task }; }
  return null; // proceed
}

// Сжатая память для РОУТЕРА: топ релевантных нейронов к сообщению (локальный поиск,
// ~10мс, без LLM). Роутер классифицирует, ЗНАЯ контекст («продолжи мурлампу» →
// он видит, что Мурлампа — проект лампы). Только заголовок+суть, без деталей.
const ROUTER_MEM_FLOOR = 24; // калибровка: реальные совпадения ≥26-35, шум смолтока ≈18
export async function routerMemoryHint(text) {
  if (!embeddingsAvailable()) return "";
  try {
    const qv = await embedQuery(String(text).slice(0, 500));
    const hits = searchMemory(text, { project: "global", limit: 10, queryVector: qv })
      .filter((h) => h.score >= ROUTER_MEM_FLOOR && h.kind !== "worklog")
      .slice(0, 4);
    if (!hits.length) return "";
    return `\n=== ИЗ ПАМЯТИ (сжато, релевантное сообщению — для понимания контекста) ===\n${hits.map((h) => `- [${h.kind}] ${h.title}${h.summary ? `: ${String(h.summary).slice(0, 120)}` : ""}`).join("\n")}\n`;
  } catch { return ""; }
}

/** Вердикт «пустой»: классификатор не дал ни ответа, ни задачи — доверять нечему. */
function verdictEmpty(verdict) {
  if (!verdict || typeof verdict !== "object") return true;
  if (verdict.kind === "dialogue" && !String(verdict.reply || "").trim()) return true;
  if (verdict.kind === "task" && !String(verdict.task_prompt || verdict.task_title || "").trim()) return true;
  return false;
}

/**
 * Маршрутизация сообщения владельца.
 * @returns {Promise<{kind, reply?, task?, targetTaskId?}>}
 *   kind: dialogue | task | clarify | clarify_answer | error
 */
export async function routeMessage(chatId, text) {
  const history = dialogueWindow(chatId) + dialogueDigestBlock(chatId);
  const pendingClarifications = db.prepare(
    "SELECT id, title, clarify_questions FROM tasks WHERE chat_id = ? AND status = 'awaiting_clarification' ORDER BY id DESC LIMIT 5"
  ).all(String(chatId));
  const activeTasks = db.prepare(
    "SELECT id, status, title FROM tasks WHERE chat_id = ? AND status IN ('queued','claimed','running','awaiting_approval') ORDER BY id DESC LIMIT 8"
  ).all(String(chatId));
  // Зрячий диалог: мозг видит и НЕДАВНО ЗАВЕРШЁННЫЕ (включая упавшие) — иначе на
  // «Где результат?» он галлюцинирует «ещё делаю» про задачу, упавшую ночью (инцидент #33).
  const recentTasks = db.prepare(
    "SELECT id, status, title, substr(COALESCE(error,''),1,160) error, substr(COALESCE(result_summary,''),1,120) summary, COALESCE(finished_at, updated_at) done_at FROM tasks WHERE chat_id = ? AND status IN ('succeeded','failed','interrupted','cancelled') ORDER BY id DESC LIMIT 5"
  ).all(String(chatId));
  // Работы с их файлами: роутер резолвит «поменяй ту картинку» в КОНКРЕТНУЮ работу, а не в последнюю задачу.
  const projects = listProjects(20).map((p) => ({ ...p, files: workFiles(p.slug, 3) }));

  activity("мозг", `классифицирую: ${text.slice(0, 60)}`);
  count("router:call");
  // Сжатая память к сообщению (локально, ~10мс): роутер понимает контекст ДО вердикта.
  const memoryHint = await routerMemoryHint(text);
  let verdict;
  try {
    verdict = await classify({ text, history, pendingClarifications, activeTasks, recentTasks, projects, memoryHint, model: CONFIG.models.light });
    // Пустой/невнятный вердикт дешёвой модели — один ретрай на основной, и только потом фолбэк.
    if (verdictEmpty(verdict)) {
      count("router:retry");
      activity("мозг", "лёгкая модель не справилась — переклассифицирую основной");
      verdict = await classify({ text, history, pendingClarifications, activeTasks, recentTasks, projects, memoryHint, model: CONFIG.models.default });
    }
  } catch (error) {
    count("router:error");
    return { kind: "error", error: error.message };
  }

  // «Запомни как навык …» — слова владельца оформляются в навык-кандидат (approve в TG/пульте).
  if (verdict?.teach_skill === true) {
    return { kind: "teach_skill", text: String(verdict.skill_text || text).slice(0, 2000) };
  }
  if (verdict?.kind === "dialogue") {
    // Брейншторм — отдельный путь: думают ДВЕ сильные модели (дуэт в timtu.js), обычный ответчик не нужен.
    if (verdict.brainstorm === true) return { kind: "dialogue", brainstorm: true, reply: verdict.reply || "", text };
    // ВСЕГДА тихо сверяемся с памятью (локально, ~10мс). Модель больше не решает «смотреть/не смотреть» —
    // подмешиваем ТОЛЬКО при реальном совпадении (strict-порог sem≥0.84 / lex≥8). memory_mode роутера
    // теперь управляет лишь ГЛУБИНОЙ: явное «вспомни всё про…» (deep+query) — инклюзивно; иначе строго.
    const gate = memoryGateFromRouting(verdict);
    const explicitDeep = gate.mode === "deep" && !!gate.query;
    const mode = explicitDeep ? "deep" : "focused";
    const query = gate.query || text; // запрос: фраза роутера ИЛИ само сообщение владельца
    activity("память", `сверяюсь: ${String(query).slice(0, 50)}`);
    const ctx = await preparePlannerMemory({ mode, query, project: "global", strict: !explicitDeep });
    if (ctx.used.length) {
      const reply = await respondWithMemory({ text, history, memoryText: ctx.text });
      if (reply) return { kind: "dialogue", reply, memoryUsed: ctx.used };
    }
    if (verdict.reply) return { kind: "dialogue", reply: verdict.reply, brainstorm: verdict.brainstorm === true, text };
  }
  // ПРАВКА К АКТИВНОЙ ЗАДАЧЕ: не параллельная задача, а вмешательство в идущую.
  if (Number(verdict?.amend_task_id) > 0) {
    const t = db.prepare("SELECT id, status, title FROM tasks WHERE id=? AND chat_id=?")
      .get(Number(verdict.amend_task_id), String(chatId));
    if (t && ["queued", "claimed", "running", "awaiting_approval"].includes(t.status)) {
      return {
        kind: "amend", taskId: t.id, taskStatus: t.status, title: t.title,
        urgency: verdict.amend_urgency === "soft" ? "soft" : "critical",
        text: String(verdict.amend_text || text).slice(0, 2000),
      };
    }
    // задача уже завершилась — обычный путь (продолжение работы через reference/works)
  }
  if (verdict?.kind === "clarify_answer" && verdict.target_task_id > 0) {
    const target = db.prepare("SELECT * FROM tasks WHERE id = ? AND status = 'awaiting_clarification'").get(verdict.target_task_id);
    if (target) return { kind: "clarify_answer", targetTaskId: target.id };
    // цель не нашлась — считаем задачей/диалогом по остальным полям
  }
  if (verdict?.kind === "task" || (verdict?.kind === "clarify_answer" && verdict.task_prompt)) {
    const task = {
      title: (verdict.task_title || text.slice(0, 80)).slice(0, 80),
      prompt: verdict.task_prompt || text,
      tier: ["default", "deep", "supervised"].includes(verdict.tier) ? verdict.tier : "default",
      confidence: Number(verdict.confidence) || 0,
      questions: (verdict.questions || []).slice(0, 3),
      project: (verdict.project || "").trim() || null,
      targetPath: (verdict.target_path || "").trim() || null,
      selfEdit: verdict.self_edit === true,
      aboutSelf: verdict.about_self === true,
      selfFocus: (verdict.self_focus || "").trim() || null,
      memoryMode: memoryGateFromRouting(verdict).mode,
      memoryQuery: memoryGateFromRouting(verdict).query,
      needsGrill: verdict.needs_grill === true,
      research: verdict.research === true,
    };
    // ССЫЛКА НА ПРОШЛУЮ РАБОТУ: ищем по памяти (смысл+время), решаем — выполнить/подтвердить/уточнить.
    if (String(verdict.reference_query || "").trim()) {
      const ref = await resolveReference(verdict, task);
      if (ref) return ref; // clarify/подтверждение; иначе путь уже вписан в task.prompt — продолжаем
    }
    // Широкое самоизучение без конкретной части = «прочитать весь мой код» — долго и затратно.
    // Такое НЕ запускаем молча: переспрашиваем, что именно изучить.
    const broadSelfStudy = task.aboutSelf && !task.selfFocus;
    if (broadSelfStudy && !task.questions.length) {
      task.questions = ["Что именно изучить: память/нейроны, телеметрию, движки или роутер/мозг — либо весь мой код целиком (это долго и затратно)?"];
    }
    // Self-edit — всегда уверенно в маршруте (правим себя), но исполняется под approval.
    if (!task.selfEdit && (broadSelfStudy || (task.confidence < CLARIFY_CONFIDENCE && task.questions.length))) {
      return { kind: "clarify", task };
    }
    return { kind: "task", task };
  }
  // Классификатор невнятен, но сообщение — явный императив («сгенерируй/сделай/нарисуй…»):
  // очевидное действие выполняем, а не переспрашиваем (жалоба владельца на дежурный переспрос).
  if (looksImperative(text)) {
    count("router:imperative_fallback");
    return { kind: "task", task: {
      title: text.slice(0, 80), prompt: text, tier: "default",
      confidence: 0.5, questions: [], project: null, targetPath: null,
      selfEdit: false, aboutSelf: false, selfFocus: null,
      memoryMode: "none", memoryQuery: "",
    } };
  }
  // Действительно непонятное сообщение — честно переспрашиваем.
  return { kind: "dialogue", reply: verdict?.reply || "Я не до конца понял: это задача для меня или мы обсуждаем? Сформулируй, что сделать, — возьму в работу." };
}
