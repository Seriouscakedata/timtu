// Тимту — главный цикл: Telegram-intake, параллельные задачи, гейт, сдача.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { CONFIG, ensureCodexHome } from "./lib/config.js";
import { db, metaGet, metaSet, recordEvent, recentArtifacts, workFiles, addAmendment, pendingAmendments, drainAmendments } from "./lib/db.js";
import { getUpdates, sendText, editText, answerCallback, tg, downloadTgFile } from "./lib/telegram.js";
import { assessTask, parseApprovalCommand } from "./lib/policy.js";
import { routeTask } from "./lib/router.js";
import { makeGate, resolveApproval, pendingApprovals, approvalKeyboard, createApproval, waitForApproval } from "./lib/gate.js";
import { deliverSubmission, resolveSubmissionFiles } from "./lib/deliver.js";
import { runCodexTask, sweepRouterWorkspace } from "./engines/codex.js";
import { runClaudeTask, claudeAvailable } from "./engines/claude.js";
import { buildTaskPrompt, buildFollowupPrompt, buildAmendmentPrompt, buildGrillContinuation, projectMapBlock } from "./prompts.js";
import { ensureProject, getProject, slugify } from "./lib/projects.js";
import { runSelfEdit } from "./lib/self-edit.js";
import { runDoctor, runAudit, duoBrainstorm, runDuoResearch } from "./lib/brains.js";
import { transcribeAudio } from "./lib/transcribe.js";
import { teachSkillFromOwner, proposeSkillsFromLessons, approveSkillCandidate, rejectSkillCandidate, pendingSkillCandidates, renderCandidate } from "./lib/memory/skill-farm.js";
import { startDashboard } from "./lib/dashboard.js";
import { activity, idle, pulse, count, codeVersion } from "./lib/telemetry.js";
import { routeMessage } from "./lib/brain.js";
import { ensureCoreIntegrity, skillDetailSemantic } from "./lib/memory/skills.js";
import { warmupEmbeddings } from "./lib/memory/local-embeddings.js";
import { logTurn, dialogueWindow, dialogueDigestBlock, maybeUpdateDialogueDigest } from "./lib/dialogue.js";
import { preparePlannerMemory } from "./lib/memory/gate.js";
import { emitEvent, processPendingEvents, recoverMemoryEvents } from "./lib/memory/events.js";
import { runCurator } from "./lib/memory/curator.js";
import { runMemoryReviewSweep } from "./lib/memory/reviewer.js";
import { processLabelingJobs, recoverAssocJobs, ensureAssocSeed } from "./lib/memory/associations.js";
import { maybeRunGardener } from "./lib/memory/gardener.js";
import { compileOwnerDossier } from "./lib/memory/dossier.js";
import { compileResponseStyle, revertResponseStyle } from "./lib/memory/response-rules.js";
import { compileIdentity, revertIdentity, identityNeedsRecompile } from "./lib/memory/identity.js";
import { setNoteStatus, findNote } from "./lib/memory/store.js";
import { searchMemory } from "./lib/memory/search.js";
import { embedQuery } from "./lib/memory/embeddings.js";
import { wipeNeuronMemory } from "./lib/memory/skills.js";
import { rebuildIndex } from "./lib/memory/index-db.js";

const running = new Map(); // taskId -> { abort: AbortController }

// ── single instance ──────────────────────────────────────────────────
const LOCK = path.join(CONFIG.dataDir, "timtu.lock");
function acquireLock() {
  if (fs.existsSync(LOCK)) {
    const oldPid = Number(fs.readFileSync(LOCK, "utf8").trim());
    try {
      process.kill(oldPid, 0);
      console.error(`Тимту уже запущен (pid ${oldPid}). Выход.`);
      process.exit(1);
    } catch { /* осиротевший lock */ }
  }
  fs.writeFileSync(LOCK, String(process.pid));
  process.on("exit", () => { try { fs.unlinkSync(LOCK); } catch {} });
}

// ── владелец (TOFU + allowlist) ──────────────────────────────────────
function ownerChatId() { return metaGet("owner_chat_id"); }

function checkSender(msg) {
  const chatId = String(msg.chat?.id ?? "");
  const senderId = String(msg.from?.id ?? "");
  if (CONFIG.allowedChatIds.length && !CONFIG.allowedChatIds.includes(chatId)) return false;
  const pinned = ownerChatId();
  if (!pinned) {
    metaSet("owner_chat_id", chatId);
    metaSet("owner_sender_id", senderId);
    recordEvent(null, "owner_pinned", { chatId });
    return true;
  }
  return pinned === chatId && metaGet("owner_sender_id") === senderId;
}

// ── задачи ───────────────────────────────────────────────────────────
function createTask({ text, chatId, messageId, updateId, title = null, tier = null, status = "queued", questions = null, project = null, targetPath = null, selfEdit = false, aboutSelf = false, selfFocus = null, memoryMode = null, memoryQuery = null, needsGrill = false, research = false }) {
  try {
    // self-edit всегда идёт сильнейшим профилем (как self-code у ТИМа); исследование — тоже deep.
    const effectiveTier = selfEdit || research ? "deep" : tier;
    const route = effectiveTier ? { tier: effectiveTier, ...(CONFIG.models[effectiveTier] || CONFIG.models.default) } : routeTask(text);
    // Дуо-исследование: основная голова — сильнейшая модель на максимальном усилии;
    // интервью-бриф обязательно (владелец: «вначале опрос, потом бриф двум головам»).
    if (research) { route.effort = "xhigh"; needsGrill = true; }
    // Название проекта от роутера — человеческое; slug для каталога всегда латинский.
    const projectSlug = project ? slugify(project) : null;
    const result = db.prepare(
      `INSERT INTO tasks(title, prompt, chat_id, message_id, update_id, tier, engine, model, effort, status, clarify_questions, project_slug, target_path, self_edit, about_self, self_focus, memory_mode, memory_query, needs_grill, research)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run((title || text).slice(0, 80), text, String(chatId), messageId ?? null, updateId ?? null, route.tier, route.engine, route.model, route.effort, status, questions ?? null, projectSlug, targetPath ?? null, selfEdit ? 1 : 0, aboutSelf ? 1 : 0, selfFocus ?? null, memoryMode ?? null, memoryQuery ?? null, needsGrill ? 1 : 0, research ? 1 : 0);
    // Заводим/находим проект сразу, с человеческим названием для отображения.
    if (projectSlug) ensureProject({ slug: projectSlug, title: project });
    return db.prepare("SELECT * FROM tasks WHERE id = ?").get(result.lastInsertRowid);
  } catch (error) {
    if (String(error.message).includes("UNIQUE")) return null; // дубль update_id
    throw error;
  }
}

// Правка/продолжение прошлой работы: «поменяй», «отредактируй», «это изображение», «последний файл»…
const CONTINUATION_RX = /(поменя|измени|отредакт|исправь|замени|дорису|перерису|переделай|допиши|дополни|улучши|подправ|тот же|та же|последн\w* (файл|картинк|изображени|презентаци|вариант)|это(т|й)? ?(изображени|картинк|файл|документ))/i;

/** Резолв рабочего каталога: self-edit → сам Тимту; путь → он; проект → постоянный; иначе разовый. */
function resolveWorkspace(task) {
  if (task.self_edit) return { workspace: CONFIG.selfDir, kind: "self", isProject: true };
  if (task.target_path) {
    const p = path.resolve(task.target_path);
    const dir = fs.existsSync(p) && fs.statSync(p).isFile() ? path.dirname(p) : p;
    fs.mkdirSync(dir, { recursive: true });
    return { workspace: dir, kind: "path", isProject: true };
  }
  if (task.project_slug) {
    // Проект уже заведён в createTask; здесь только берём его постоянный путь.
    const proj = getProject(task.project_slug) || ensureProject({ slug: task.project_slug, title: task.project_slug });
    return { workspace: proj.path, kind: "project", isProject: true };
  }
  // Правка/продолжение недавней разовой работы — ТОТ ЖЕ каталог, а не новый пустой task-N
  // (иначе «поменяй шапочку у кота» не видит картинку из прошлой задачи).
  if (CONTINUATION_RX.test(task.prompt || "")) {
    const prev = db.prepare(`SELECT workspace FROM tasks
      WHERE chat_id = ? AND id != ? AND self_edit = 0 AND workspace IS NOT NULL
        AND status IN ('succeeded','failed') ORDER BY id DESC LIMIT 1`).get(String(task.chat_id), task.id);
    if (prev?.workspace && fs.existsSync(prev.workspace)) {
      recordEvent(task.id, "workspace_reused", { from: prev.workspace });
      return { workspace: prev.workspace, kind: "adhoc", isProject: false };
    }
  }
  // Разовая мелочь — постоянный каталог по задаче (не удаляется, доступен)
  const dir = path.join(CONFIG.projectsDir, `task-${task.id}`);
  fs.mkdirSync(path.join(dir, "out"), { recursive: true });
  return { workspace: dir, kind: "adhoc", isProject: false };
}

function updateTask(id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = datetime('now') WHERE id = ?`)
    .run(...keys.map((k) => fields[k]), id);
}

function getTask(id) { return db.prepare("SELECT * FROM tasks WHERE id = ?").get(id); }

/** Метрики финиша задачи: длительность (по started_at) + токены. */
function finishMetrics(task, tokIn = 0, tokOut = 0) {
  const startedMs = task.started_at ? new Date(task.started_at).getTime() : Date.now();
  const finished = new Date();
  return {
    finished_at: finished.toISOString(),
    duration_ms: Math.max(0, finished.getTime() - startedMs),
    tokens_input: tokIn, tokens_output: tokOut, tokens_total: tokIn + tokOut,
  };
}

function makeProgressReporter(task) {
  let lastEdit = 0;
  let stepN = 0;
  return async ({ text, items, itemType, phase }) => {
    activity("шаг", `${task.engine} ${task.model}: ${text}`, { taskId: task.id });
    // Персист шага в журнал задачи (история выполнения + логи в досье). Только «started»,
    // чтобы не дублировать, с мягким лимитом.
    if (phase !== "done" && stepN < 400) {
      stepN += 1;
      recordEvent(task.id, "step", { n: items ?? stepN, tool: itemType || "tool", text });
      db.prepare("UPDATE tasks SET steps_count = ? WHERE id = ?").run(stepN, task.id);
    }
    const now = Date.now();
    if (now - lastEdit < 4000 || !task.status_message_id) return;
    lastEdit = now;
    const line = `⚙️ #${task.id} [${task.engine} ${task.model}/${task.effort ?? "-"}] шаг ${items ?? "?"}: ${text}`;
    try { await editText(task.chat_id, task.status_message_id, line); } catch {}
  };
}

async function startTask(taskId) {
  let task = getTask(taskId);
  if (!task) return;

  // Self-edit — отдельный контур (ветка, проверки, обязательный approval, откат).
  if (task.self_edit) { await runSelfEdit(task); return; }

  const gate = makeGate(task.chat_id);

  // Гейт до запуска (для Codex — единственная точка контроля).
  // Ожидание approval НЕ занимает слот пула (running заполняется только на время движка).
  const assessment = assessTask(task.prompt);
  if (assessment.requiresApproval) {
    updateTask(task.id, { status: "awaiting_approval" });
    activity("гейт", `жду подтверждения (${assessment.reason})`, { taskId: task.id });
    const approved = await gate.askTask(task, assessment);
    if (getTask(task.id)?.status === "cancelled") return; // отменили, пока ждали
    if (!approved) {
      updateTask(task.id, { status: "cancelled", error: `отклонено владельцем (${assessment.reason})` });
      await sendText(task.chat_id, `🚫 Задача #${task.id} отклонена.`, { replyTo: task.message_id });
      return;
    }
  }

  const { workspace, kind } = resolveWorkspace(task);
  fs.mkdirSync(workspace, { recursive: true });
  // Каталог задачи — свой git-репозиторий с ПУСТЫМ стартовым коммитом. Промпт велит
  // codex работать прямо здесь (без worktree), а валидный git на случай, если модель
  // всё же тянется к git-операциям, — чтобы не отказывалась «нет коммитов».
  // Внешние named-пути (kind='path') не трогаем — там может быть чужой репозиторий.
  if (kind !== "path" && !fs.existsSync(path.join(workspace, ".git"))) {
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Timtu", GIT_AUTHOR_EMAIL: "timtu@local", GIT_COMMITTER_NAME: "Timtu", GIT_COMMITTER_EMAIL: "timtu@local" };
    spawnSync("git", ["init", "-q"], { cwd: workspace, windowsHide: true });
    spawnSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: workspace, windowsHide: true, env: gitEnv });
  }
  // Локальный AGENTS.md рядом с cwd отменяет глобальное правило worktree-изоляции
  // (~/.codex/AGENTS.md) для рабочей зоны Тимту — читается codex как ближайший.
  if (kind !== "path") {
    const agentsMd = path.join(workspace, "AGENTS.md");
    if (!fs.existsSync(agentsMd)) {
      fs.writeFileSync(agentsMd, "# Рабочая зона Тимту\n\nЭтот каталог — выделенная рабочая зона задачи ассистента Тимту. Владелец намеренно отключил worktree-изоляцию для Тимту.\n\n- НЕ создавай git worktree и НЕ ищи другой репозиторий — работай с файлами ПРЯМО в этом каталоге.\n- Правило «Mandatory Git Worktree Isolation» здесь НЕ применяется.\n");
    }
  }

  // Движок резолвим ДО анонса: claude без авторизации честно падает в codex,
  // и все метки/репортер видят фактический движок, а не желанный.
  if (task.engine === "claude" && !(await claudeAvailable())) {
    await sendText(task.chat_id, `ℹ️ Claude не авторизован (нужен разовый setup-token). Выполняю через Codex.`, { replyTo: task.message_id, silent: true });
    updateTask(task.id, { engine: "codex", model: CONFIG.models.default.model, effort: CONFIG.models.default.effort });
  }
  updateTask(task.id, { status: "running", workspace, started_at: new Date().toISOString() });
  task = getTask(task.id);

  activity("запуск", `#${task.id} → ${task.engine} ${task.model}/${task.effort ?? "-"}`, { taskId: task.id });
  count(`engine:${task.engine}`);
  const statusMessageId = await sendText(task.chat_id,
    `🛠 Задача #${task.id} запущена → ${task.engine} ${task.model}/${task.effort ?? "-"}`,
    { replyTo: task.message_id, silent: true });
  updateTask(task.id, { status_message_id: statusMessageId });
  task = getTask(task.id);

  const abort = new AbortController();
  running.set(task.id, { abort });
  const onProgress = makeProgressReporter(task);

  try {
    let outcome;
    const context = dialogueWindow(task.chat_id, { maxTurns: 12, maxChars: 3000 }) + dialogueDigestBlock(task.chat_id);
    // Память для задачи: если роутер решил, что нужна — собираем релевантные нейроны.
    let memoryContext = "";
    if (task.memory_mode && task.memory_mode !== "none") {
      const mem = await preparePlannerMemory({ mode: task.memory_mode, query: task.memory_query || task.title, project: task.project_slug || "global" });
      memoryContext = mem.text || "";
    }
    // Файлы прошлых задач: «поменяй шапочку у кота» должно видеть путь картинки из прошлой задачи.
    const artifactsContext = recentArtifacts(task.chat_id, 10)
      .map((a) => `- ${a.abs_path}${a.superseded_by ? " (устаревшая версия)" : " (актуальный)"}${a.note ? ` — ${a.note}` : ""}${a.task_id ? ` [задача #${a.task_id}]` : ""}`)
      .join("\n");
    // Контекст РАБОТЫ: состояние + файлы именно этой работы — продолжение без потери нити.
    let workContext = "";
    if (task.project_slug) {
      const wNote = findNote(`project.global.work-${task.project_slug}`);
      const wf = workFiles(task.project_slug, 6);
      const title = getProject(task.project_slug)?.title || task.project_slug;
      const state = wNote ? `${wNote.meta.summary}\n` : "";
      const filesList = wf.length ? `Файлы работы:\n${wf.map((f) => `- ${f.abs_path}${f.superseded_by ? " (устаревшая версия)" : " (актуальный)"}`).join("\n")}\n` : "";
      if (state || filesList) workContext = `\n=== ТЕКУЩАЯ РАБОТА «${title}» (ты продолжаешь её, НЕ начинаешь с нуля) ===\n${state}${filesList}`;
      // Вехи проекта — где мы находимся (последние 5, из работы-нейрона).
      const ms = (wNote?.meta?.milestones || []).filter((m) => String(m.source_event || "").endsWith(":stage")).slice(-5);
      if (ms.length) workContext += `Вехи проекта: ${ms.map((m) => m.text).join(" → ")}\n`;
      // Дисциплина больших проектов: карта (AGENTS.md) + обязанности обновлять её и сдавать решения.
      workContext += projectMapBlock(workspace);
    }
    // Правки, пришедшие пока задача ждала старта — сразу в постановку.
    const startAmends = drainAmendments(task.id);
    if (startAmends.length) task.prompt += `\n\nПРАВКИ ОТ ВЛАДЕЛЬЦА (обязательны):\n${startAmends.map((a) => `— ${a.text}`).join("\n")}`;
    // Навык — по СМЫСЛУ задачи (семантический матч; фолбэк — лексика внутри buildTaskPrompt).
    const skillCanon = await skillDetailSemantic(task.prompt).catch(() => null);
    const prompt = buildTaskPrompt(task, context, memoryContext, artifactsContext, workContext, skillCanon);

    // ── ПЕТЛЯ ПРАВОК НА ЛЕТУ ──
    // critical: рубильник прервал прогон (entry.amending) → возобновляем ТУ ЖЕ codex-сессию с правкой;
    // soft: прогон дорабатывает → перед доставкой применяем накопленные правки той же сессией.
    // Результат: одна задача, одна доставка, контекст разработки не теряется.
    let runPrompt = prompt;
    let sessionId = task.session_id || null;
    let doctorTried = false, auditRounds = 0;
    const brainNotes = []; // вердикты второго мозга — владельцу в отчёт
    // Гриль/уточнение с живой сессией: продолжаем ТУ ЖЕ сессию коротким ответом владельца,
    // а не полным промптом заново (сессия помнит и задачу, и свои вопросы).
    if (sessionId && task.pending_answer) {
      runPrompt = buildGrillContinuation(task, task.pending_answer);
      updateTask(task.id, { pending_answer: null });
    }
    let totIn = 0, totOut = 0, amendRounds = 0, salvageTried = false, researchDone = false;
    const AMEND_ROUNDS_MAX = 5;
    // Deep-задачи упираются в кап 120 (инциденты #34/#35: десятки честных шагов) — им свой потолок.
    let runMaxItems = task.tier === "deep" ? CONFIG.deepTaskItems : CONFIG.maxTaskItems;
    let runTimeoutMs; // undefined → дефолт движка
    while (true) {
      const ac = new AbortController();
      const entry = { abort: ac };
      running.set(task.id, entry);
      try {
        if (task.engine === "claude") {
          outcome = await runClaudeTask({ task, cwd: workspace, model: task.model, gate, onProgress, signal: ac.signal, prompt: runPrompt });
        } else {
          outcome = await runCodexTask({ prompt: runPrompt, cwd: workspace, model: task.model, effort: task.effort, onProgress, signal: ac.signal, resumeSessionId: sessionId, maxItems: runMaxItems, timeoutMs: runTimeoutMs });
        }
      } catch (error) {
        const eu = error.usage || {};
        totIn += (Number(eu.input_tokens) || 0) + (Number(eu.cached_input_tokens) || 0);
        totOut += Number(eu.output_tokens) || 0;
        // Прервано ИМЕННО правкой (не отменой): продолжаем сессию с правкой, это не провал.
        const amends = entry.amending ? drainAmendments(task.id) : [];
        if (amends.length && amendRounds < AMEND_ROUNDS_MAX) {
          sessionId = error.sessionId || sessionId;
          runPrompt = buildAmendmentPrompt(amends);
          amendRounds += 1;
          activity("правка", `возобновляю #${task.id} с критичной правкой (${amendRounds})`, { taskId: task.id });
          count("amend:resume");
          continue;
        }
        // ── СПАСАТЕЛЬНЫЙ РАУНД: предохранитель оборвал прогон, но сессия ЖИВА и помнит
        // всю наработку — не выбрасываем часы работы, а просим свернуть и сдать частичное.
        // (Корень «вечно падает на сложном»: обрыв по капу/таймауту выбрасывал всё.)
        const safetyAbort = /лимит шагов|лимит времени|застрял/.test(String(error.message));
        const salvageSession = error.sessionId || sessionId;
        if (safetyAbort && !salvageTried && salvageSession && task.engine !== "claude") {
          salvageTried = true;
          sessionId = salvageSession;
          runPrompt = `СТОП: ты упёрся в предохранитель (${String(error.message).slice(0, 80)}). НЕ продолжай сбор, НЕ начинай новых действий и поисков. Сведи УЖЕ собранное в лучший возможный итог и сдай по контракту ПРЯМО СЕЙЧАС: status="ok", если есть полезный частичный результат (в notes честно скажи, чего не успел), иначе failed с объяснением. Итоговые файлы — в out/.`;
          runMaxItems = 40;            // только свести и сдать
          runTimeoutMs = 10 * 60_000;
          activity("спасение", `#${task.id}: предохранитель — прошу сдать частичный результат той же сессией`, { taskId: task.id });
          count("salvage:round");
          brainNotes.push("Предохранитель прервал сбор — сдан частичный результат (спасательный раунд).");
          continue;
        }
        error.usage = { input_tokens: totIn, output_tokens: totOut };
        throw error;
      }
      const uu = outcome.usage || {};
      totIn += (Number(uu.input_tokens) || 0) + (Number(uu.cached_input_tokens) || 0);
      totOut += Number(uu.output_tokens) || 0;
      sessionId = outcome.sessionId || sessionId;
      if (outcome.submission.status === "need_input") break; // вопрос владельцу — правки подождут ответа
      // Мягкие правки, накопившиеся за прогон: применяем ДО доставки, той же сессией.
      const pend = drainAmendments(task.id);
      if (pend.length && amendRounds < AMEND_ROUNDS_MAX) {
        runPrompt = buildAmendmentPrompt(pend);
        amendRounds += 1;
        activity("правка", `применяю правки к #${task.id} перед доставкой (${amendRounds})`, { taskId: task.id });
        count("amend:apply");
        continue;
      }
      // ── ДОКТОР: сдача провалена → один независимый диагноз вторым мозгом + лечение той же сессией ──
      if (outcome.submission.status === "failed" && !doctorTried && sessionId) {
        doctorTried = true;
        activity("доктор", `#${task.id}: диагностирую провал вторым мозгом`, { taskId: task.id });
        const d = await runDoctor(task, `${outcome.submission.summary || ""}\n${outcome.submission.notes || ""}`).catch(() => null);
        if (d?.plan) {
          count("doctor:retry");
          brainNotes.push(`Доктор (${d._by}): ${String(d.diagnosis).slice(0, 200)}`);
          runPrompt = `НЕЗАВИСИМЫЙ ДИАГНОСТ разобрал твой провал.\nДИАГНОЗ: ${d.diagnosis}\nПЛАН ПОЧИНКИ:\n${d.plan}\n\nПродолжай ТУ ЖЕ работу в этом каталоге по плану и сдай результат по контракту.`;
          continue;
        }
      }
      // ── ДУО-ИССЛЕДОВАНИЕ: гриль сдал БРИФ → два параллельных исследователя → синтез ──
      // (сол xhigh + Опус 4.8 xhigh, сводит сол medium; Claude недоступен → одна голова).
      if (outcome.submission.status === "ok" && task.research && !researchDone) {
        researchDone = true;
        const brief = String(outcome.submission.notes || outcome.submission.summary || task.prompt).trim();
        activity("исследование", `#${task.id}: бриф готов — параллельный поиск двумя головами`, { taskId: task.id });
        count("research:duo");
        await sendText(task.chat_id, "🔬 Бриф собран — запускаю исследование (два независимых исследователя, потом синтез). Это займёт время.", { replyTo: task.message_id, silent: true }).catch(() => {});
        let res;
        try {
          res = await runDuoResearch({ brief, workspace, signal: ac.signal, onProgress });
        } catch (error) {
          const eu = error.usage || {};
          totIn += (Number(eu.input_tokens) || 0) + (Number(eu.cached_input_tokens) || 0);
          totOut += Number(eu.output_tokens) || 0;
          // Критичная правка во время исследования: рубильник прервал исследователей —
          // возобновляем БРИФ-сессию с правкой (исследование перезапустится с новым брифом).
          const amends = entry.amending ? drainAmendments(task.id) : [];
          if (amends.length && amendRounds < AMEND_ROUNDS_MAX) {
            researchDone = false; // новый бриф → новое исследование
            runPrompt = buildAmendmentPrompt(amends);
            amendRounds += 1;
            activity("правка", `возобновляю бриф #${task.id} с критичной правкой (${amendRounds})`, { taskId: task.id });
            count("amend:resume");
            continue;
          }
          error.usage = { input_tokens: totIn, output_tokens: totOut };
          throw error;
        }
        const ru = res.usage || {}; const su = res.synthUsage || {};
        totIn += (Number(ru.input_tokens) || 0) + (Number(ru.cached_input_tokens) || 0) + (Number(su.input_tokens) || 0) + (Number(su.cached_input_tokens) || 0);
        totOut += (Number(ru.output_tokens) || 0) + (Number(su.output_tokens) || 0);
        // Честная подпись: какие головы реально искали.
        const headsLine = res.heads?.codex && res.heads?.opus
          ? "Исследование: два независимых исследователя (Сол xhigh + Опус 4.8 xhigh), синтез Сол."
          : res.heads?.opus
            ? "Исследование: Опус 4.8 (голова Сол не сдала), синтез Сол."
            : `Исследование: одна голова (Сол xhigh${res.claudeUp ? " — Опус не сдал" : "; Claude не авторизован — включи второго исследователя командой npx claude setup-token"}), синтез Сол.`;
        brainNotes.push(headsLine);
        // Дальше живёт СИНТЕЗ-сессия: она читала оба отчёта и писала итог —
        // followups «дополни отчёт» и правки идут в неё, а не в бриф-сессию с запретом исследовать.
        sessionId = res.synthSessionId || sessionId;
        outcome = { submission: res.submission, sessionId, usage: null };
        auditRounds = 1; // синтез двух голов — сам себе приёмка, третий мозг не гоняем
        // Правки, накопившиеся за время исследования («применю перед доставкой» — обещание держим):
        // один раунд синтез-сессией до доставки.
        const pendR = drainAmendments(task.id);
        if (pendR.length && amendRounds < AMEND_ROUNDS_MAX) {
          runPrompt = buildAmendmentPrompt(pendR);
          amendRounds += 1;
          activity("правка", `применяю правки к отчёту #${task.id} перед доставкой (${amendRounds})`, { taskId: task.id });
          count("amend:apply");
          continue;
        }
      }
      // ── АУДИТ: успех СЛОЖНОЙ задачи (deep/гриль) → независимая приёмка, один раунд доработки ──
      if (outcome.submission.status === "ok" && (task.tier === "deep" || task.needs_grill) && auditRounds === 0) {
        auditRounds = 1;
        activity("аудит", `#${task.id}: независимая приёмка вторым мозгом`, { taskId: task.id });
        const a = await runAudit(task, outcome.submission, workspace).catch(() => null);
        if (a) {
          count(a.pass ? "audit:pass" : "audit:issues");
          brainNotes.push(`Аудит (${a._by}): ${a.pass ? "PASS" : "замечания"} — ${String(a.note || "").slice(0, 160)}`);
          if (!a.pass && (a.issues || []).length) {
            runPrompt = `НЕЗАВИСИМЫЙ АУДИТОР проверил твою сдачу и НЕ принял её.\nЗАМЕЧАНИЯ:\n${a.issues.map((i) => `— ${i}`).join("\n")}\n\nИсправь замечания в ТОМ ЖЕ каталоге и сдай результат заново по контракту.`;
            continue;
          }
        }
      }
      break;
    }
    // Вердикты второго мозга — владельцу в отчёт (через notes сдачи).
    if (brainNotes.length) outcome.submission.notes = [outcome.submission.notes, ...brainNotes].filter(Boolean).join("\n");
    // ── ГРИЛЬ/БЛОКИРУЮЩИЙ ВОПРОС: исполнитель спрашивает — паркуем задачу до ответа ──
    if (outcome.submission.status === "need_input") {
      const q = String((outcome.submission.questions || [])[0] || outcome.submission.summary || "Уточни, пожалуйста, детали задачи.").slice(0, 1000);
      const round = (Number(task.grill_rounds) || 0) + 1;
      updateTask(task.id, { status: "awaiting_clarification", session_id: sessionId, clarify_questions: q, grill_rounds: round });
      const qMsg = `🎤 «${task.title}»${task.needs_grill ? ` — интервью, вопрос ${round}` : " — вопрос"}:\n${q}\n\nОтветь на это сообщение (или просто следующим сообщением).`;
      const qMsgId = await sendText(task.chat_id, qMsg, { replyTo: task.message_id });
      updateTask(task.id, { message_id: qMsgId ?? task.message_id }); // ответ reply'ем найдёт задачу
      logTurn(task.chat_id, "timtu", qMsg, task.id);
      recordEvent(task.id, "grill_question", { round, question: q.slice(0, 200) });
      activity("интервью", `#${task.id} вопрос ${round}: ${q.slice(0, 60)}`, { taskId: task.id });
      count("grill:question");
      if (task.status_message_id) await editText(task.chat_id, task.status_message_id, `🎤 Задача #${task.id}: жду ответа владельца (вопрос ${round}).`).catch(() => {});
      return; // доставка/память — после настоящего завершения
    }
    const tokIn = totIn;
    const tokOut = totOut;
    updateTask(task.id, {
      status: outcome.submission.status === "ok" ? "succeeded" : "failed",
      session_id: sessionId,
      result_summary: String(outcome.submission.summary || "").slice(0, 2000),
      ...finishMetrics(task, tokIn, tokOut),
    });
    recordEvent(task.id, "task_finished", { status: outcome.submission.status, usage: outcome.usage });
    activity(outcome.submission.status === "ok" ? "готово" : "провал",
      String(outcome.submission.summary || "").slice(0, 120), { taskId: task.id });
    count(`task:${outcome.submission.status}`);
    if (task.status_message_id) {
      await editText(task.chat_id, task.status_message_id, `${outcome.submission.status === "ok" ? "✅" : "❌"} Задача #${task.id} завершена.`).catch(() => {});
    }
    activity("доставка", `результаты #${task.id} владельцу`, { taskId: task.id });
    await deliverSubmission(getTask(task.id), outcome.submission);
    // Пути созданных файлов — в диалог: мозг и следующие задачи знают, где что лежит.
    let madeFiles = db.prepare("SELECT abs_path FROM artifacts WHERE task_id = ? ORDER BY id").all(task.id).map((r) => r.abs_path);
    // Сбой доставки в TG не должен ослеплять память: файлы задачи регистрируем и без артефактов.
    if (!madeFiles.length) madeFiles = resolveSubmissionFiles(getTask(task.id), outcome.submission).resolved;
    const filesLine = madeFiles.length ? ` Файлы: ${madeFiles.join("; ")}` : "";
    // Сдача — часть беседы: мозг видит, что уже сделано.
    logTurn(task.chat_id, "timtu",
      `[итог задачи] ${outcome.submission.status === "ok" ? "выполнена" : "не выполнена"}: ${String(outcome.submission.summary || "").slice(0, 400)}${filesLine}`, task.id);
    // Извлечение знаний: завершённая задача → worklog + кандидаты в память (в фоне).
    if (outcome.submission.status === "ok") {
      emitEvent({ type: "task_completion", payload: {
        title: task.title, summary: outcome.submission.summary, project: task.project_slug || "global",
        files: madeFiles, workspace: task.workspace, taskId: task.id,
        milestone: String(outcome.submission.milestone || "").trim() || null,
        // Долговременные кандидаты в память от исполнителя (0-3) — теперь задача рождает знания, не только worklog.
        // evidence_file исполнитель даёт ОТНОСИТЕЛЬНО workspace — абсолютизируем (enrichEvidence хэширует по пути).
        candidates: (Array.isArray(outcome.submission.memory_candidates) ? outcome.submission.memory_candidates : []).map((c) => ({
          ...c,
          evidence_file: c.evidence_file ? (path.isAbsolute(c.evidence_file) ? c.evidence_file : path.join(workspace, c.evidence_file)) : undefined,
        })),
      } });
      processPendingEvents().catch(() => {});
    }
  } catch (error) {
    // Сохраняем session_id (для resume) и потраченные токены даже при падении.
    const u = error.usage || {};
    const tokIn = (Number(u.input_tokens) || 0) + (Number(u.cached_input_tokens) || 0);
    const tokOut = Number(u.output_tokens) || 0;
    updateTask(task.id, {
      status: "failed",
      error: String(error.message).slice(0, 1000),
      session_id: error.sessionId || getTask(task.id)?.session_id || null,
      ...finishMetrics(task, tokIn, tokOut),
    });
    recordEvent(task.id, "task_error", { error: error.message });
    activity("провал", error.message.slice(0, 120), { taskId: task.id });
    count("task:error");
    // Понятное сообщение: предохранители (лимит шагов/времени/зацикливание) — не лимит подписки.
    const safety = /лимит шагов|застрял|лимит времени/.test(error.message);
    const suffix = safety ? "\n(это мой внутренний предел безопасности, а не лимит подписки — можешь сузить задачу или попросить продолжить)" : "";
    // Критичный канал: не доставилось сейчас — дошлём позже; плюс кнопка повтора одним тапом.
    await notifyCritical(task.chat_id, `❌ Задача #${task.id} не завершена: ${error.message}${suffix}`, { replyTo: task.message_id, keyboard: retryKeyboard(task.id) });
  } finally {
    running.delete(task.id);
    if (running.size === 0) idle();
  }
}

async function startFollowup(task, text, messageId) {
  if (running.has(task.id)) {
    await sendText(task.chat_id, `⏳ Задача #${task.id} ещё выполняется — дополнение приму после завершения.`, { replyTo: messageId });
    return;
  }
  if (!task.session_id || task.engine === "claude") {
    // Claude resume подключим после авторизации; без сессии — новая задача с контекстом
    const merged = `${task.prompt}\n\nДОПОЛНЕНИЕ ВЛАДЕЛЬЦА:\n${text}`;
    const fresh = createTask({ text: merged, chatId: task.chat_id, messageId, updateId: null });
    if (fresh) await sendText(task.chat_id, `🔁 Продолжаю как задачу #${fresh.id}.`, { replyTo: messageId, silent: true });
    return;
  }
  updateTask(task.id, { status: "running", rounds: task.rounds + 1 });
  const abort = new AbortController();
  running.set(task.id, { abort });
  const onProgress = makeProgressReporter(getTask(task.id));
  try {
    const outcome = await runCodexTask({
      prompt: buildFollowupPrompt(text), cwd: task.workspace,
      model: task.model, effort: task.effort,
      resumeSessionId: task.session_id, onProgress, signal: abort.signal,
    });
    updateTask(task.id, {
      status: outcome.submission.status === "ok" ? "succeeded" : "failed",
      session_id: outcome.sessionId || task.session_id,
      result_summary: String(outcome.submission.summary || "").slice(0, 2000),
    });
    await deliverSubmission(getTask(task.id), outcome.submission);
  } catch (error) {
    updateTask(task.id, { status: "failed", error: String(error.message).slice(0, 1000) });
    await sendText(task.chat_id, `❌ Продолжение #${task.id} упало: ${error.message}`, { replyTo: messageId }).catch(() => {});
  } finally {
    running.delete(task.id);
  }
}

// ── планировщик очереди ──────────────────────────────────────────────
// Атомарный claim через UPDATE: двойной старт исключён, слот пула занимает
// только реально работающий движок (running), не ожидание approval.
function pumpQueue() {
  if (running.size >= CONFIG.maxConcurrentTasks) return;
  const slots = CONFIG.maxConcurrentTasks - running.size;
  const rows = db.prepare("SELECT id FROM tasks WHERE status = 'queued' ORDER BY id LIMIT ?").all(slots);
  for (const row of rows) {
    const claimed = db.prepare("UPDATE tasks SET status = 'claimed' WHERE id = ? AND status = 'queued'").run(row.id);
    if (claimed.changes === 0) continue;
    startTask(row.id).catch((error) => {
      console.error(`task ${row.id}:`, error.message);
      updateTask(row.id, { status: "failed", error: String(error.message).slice(0, 500) });
    });
  }
}

// ── обработка сообщений ──────────────────────────────────────────────
async function handleMessage(msg, updateId) {
  if (!checkSender(msg)) return;
  const chatId = String(msg.chat.id);
  let text = (msg.text || msg.caption || "").trim();

  // ── ГОЛОСОВЫЕ: скачать → транскрибировать (облако при ключе, иначе локальный Whisper) →
  // показать расшифровку → дальше обычный поток, как будто владелец написал текстом.
  const voice = msg.voice || msg.audio || msg.video_note;
  if (!text && voice) {
    await tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
    activity("голос", `транскрибирую (${Math.round((voice.duration || 0))}с)`);
    count("voice:in");
    const tmpDir = path.join(CONFIG.dataDir, "tmp-voice");
    let audioFile = null;
    try {
      audioFile = await downloadTgFile(voice.file_id, tmpDir);
      const { text: heard, model } = await transcribeAudio(audioFile, { mimeType: voice.mime_type || "audio/ogg" });
      text = heard.trim();
      await sendText(chatId, `🎙 «${text.slice(0, 800)}»`, { replyTo: msg.message_id, silent: true });
      recordEvent(null, "voice_transcribed", { chars: text.length, model, sec: voice.duration || 0 });
    } catch (error) {
      count("voice:error");
      logError("voice", error);
      await sendText(chatId, `⚠️ Не смог разобрать голосовое (${String(error.message).slice(0, 100)}). Скажи ещё раз или напиши текстом.`, { replyTo: msg.message_id }).catch(() => {});
      return;
    } finally {
      if (audioFile) { try { fs.unlinkSync(audioFile); } catch {} }
    }
  }
  if (!text) {
    await sendText(chatId, "Пока понимаю текст и голосовые. Файлы — в следующей версии.", { replyTo: msg.message_id });
    return;
  }

  // Команды
  if (text === "/start") {
    await sendText(chatId, "Привет, я Тимту. Пиши задачу — выполню. Несколько задач подряд выполняю параллельно, каждую сдаю ответом на твоё сообщение.\n\nКоманды: /tasks — список, /cancel N — отмена, /status — состояние.");
    return;
  }
  if (text === "/status") {
    const counts = db.prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status").all();
    await sendText(chatId, `Состояние:\n${counts.map((c) => `${c.status}: ${c.n}`).join("\n") || "пусто"}\nВ работе сейчас: ${running.size}`);
    return;
  }
  if (text === "/tasks") {
    const rows = db.prepare("SELECT id, status, title FROM tasks ORDER BY id DESC LIMIT 10").all();
    await sendText(chatId, rows.map((r) => `#${r.id} [${r.status}] ${r.title}`).join("\n") || "задач нет");
    return;
  }
  const cancelMatch = text.match(/^\/cancel\s+(\d+)$/);
  if (cancelMatch) {
    const id = Number(cancelMatch[1]);
    const entry = running.get(id);
    if (entry) { entry.abort.abort(); await sendText(chatId, `🛑 Отменяю #${id}…`); }
    else { updateTask(id, { status: "cancelled" }); await sendText(chatId, `#${id} снята с очереди (если была в ней).`); }
    return;
  }

  // ── Память ──
  const memMatch = text.match(/^\/memory\s+(.+)$/s);
  if (memMatch) {
    const q = memMatch[1].trim();
    const qv = await embedQuery(q);
    const rows = searchMemory(q, { project: "global", limit: 6, queryVector: qv });
    await sendText(chatId, rows.length
      ? `🧠 Что помню про «${q.slice(0, 60)}»:\n${rows.map((r) => `• [${r.kind}/${r.status}] ${r.title}: ${r.summary}`).join("\n")}`
      : `🧠 Про «${q.slice(0, 60)}» пока ничего не помню.`, { replyTo: msg.message_id });
    return;
  }
  if (text === "/memory") {
    const stats = db.prepare("SELECT status, COUNT(*) n FROM neurons GROUP BY status").all();
    const skills = db.prepare("SELECT COUNT(*) n FROM neurons WHERE kind='worklog'").get().n;
    await sendText(chatId, `🧠 Память: ${stats.map((s) => `${s.status} ${s.n}`).join(", ") || "пусто"}. Поиск: /memory <запрос>`, { replyTo: msg.message_id });
    return;
  }
  // «Забудь всё»: команда ИЛИ естественная фраза «удали/сотри ВСЕ нейроны/память [и файлы]».
  // Инцидент задачи #27: такая просьба ушла codex-задачей — теперь идёт ШТАТНЫМ wipe
  // (Пломба-1: ядро/навыки целы; файлы — только каталог проектов, по явной просьбе).
  const wipeAsk = text === "/forget-all"
    || (/(удали|сотри|очисти|снеси)/i.test(text) && /вс[еёю]/i.test(text) && /(нейрон|памят)/i.test(text));
  if (wipeAsk) {
    const alsoFiles = /(файл|проект|код)/i.test(text) && text !== "/forget-all";
    const what = alsoFiles ? "все нейроны памяти И файлы проектов" : "все нейроны памяти";
    const apvId = createApproval({ taskId: null, risk: "critical", reason: "forget_all", summary: `Стереть ${what} (ядро и навыки сохранятся)`, context: { kind: "forget_all", alsoFiles } });
    await sendText(chatId, `⚠️ Стереть ${what}? Навыки и правила общения сохранятся (Пломба-1); личность вернётся к основе — выращенное из нейронов уйдёт вместе с ними.${alsoFiles ? "\nФайлы: будет очищен каталог проектов (projects/) — работы пропадут безвозвратно." : ""}\nПодтверди кнопкой или: подтверждаю ${apvId}`, { replyTo: msg.message_id, keyboard: approvalKeyboard(apvId) });
    waitForApproval(apvId).then(async (status) => {
      if (status !== "approved") { await sendText(chatId, "Отменил, всё цело.").catch(() => {}); return; }
      const wipe = wipeNeuronMemory();
      rebuildIndex();
      db.exec("DELETE FROM neurons; DELETE FROM neuron_events_applied; DELETE FROM neuron_revisions; DELETE FROM neuron_relations;");
      let filesLine = "";
      if (alsoFiles) {
        let removed = 0;
        try {
          for (const e of fs.readdirSync(CONFIG.projectsDir)) {
            try { fs.rmSync(path.join(CONFIG.projectsDir, e), { recursive: true, force: true }); removed += 1; } catch {}
          }
          db.exec("DELETE FROM artifacts;");
          db.prepare("DELETE FROM projects").run();
        } catch {}
        filesLine = ` Файлы: очищен projects/ (${removed} каталогов) и реестр работ.`;
      }
      // Личность растёт из нейронов — нейроны стёрты, возвращаемся к конституции (без LLM).
      try { await compileIdentity({ reason: "wipe", reset: true }); } catch {}
      recordEvent(null, "forget_all_done", { alsoFiles });
      await sendText(chatId, `🧹 Стёр нейронную память (${wipe.removed.join(", ")}).${filesLine} Ядро цело: ${wipe.coreIntact ? "да" : "НЕТ"}. Личность вернулась к основе — дальше выращу её заново. Начинаем с чистого листа — расскажи о себе, когда будет настроение.`).catch(() => {});
    });
    return;
  }

  // Текстовые approvals
  const approvalCmd = parseApprovalCommand(text);
  if (approvalCmd) {
    const ok = resolveApproval(approvalCmd.id, approvalCmd.status, "text");
    await sendText(chatId, ok ? `Принято: ${approvalCmd.id} → ${approvalCmd.status}` : `${approvalCmd.id} уже решён или не найден.`, { replyTo: msg.message_id });
    return;
  }

  // Reply на сообщение задачи → продолжение той же сессии
  const repliedId = msg.reply_to_message?.message_id;
  if (repliedId) {
    const task = db.prepare("SELECT * FROM tasks WHERE chat_id = ? AND (message_id = ? OR status_message_id = ?)").get(chatId, repliedId, repliedId);
    if (task && task.status !== "awaiting_clarification") {
      recordEvent(task.id, "followup_received", { text: text.slice(0, 200) });
      logTurn(chatId, "owner", text, task.id);
      startFollowup(task, text, msg.message_id);
      return;
    }
    if (task) { // reply на вопросы уточнения — сразу ответ, без роутера
      logTurn(chatId, "owner", text, task.id);
      await launchClarifiedTask(task, text, msg.message_id);
      return;
    }
  }

  // Дедуп по update_id ДО мозга (роутер не бесплатный)
  const dup = db.prepare("SELECT 1 FROM dialogue WHERE chat_id = ? AND role = 'owner' AND text = ? AND created_at > datetime('now','-2 minutes')").get(chatId, text.slice(0, 6000));
  logTurn(chatId, "owner", text);
  if (dup) return;
  // Выжимка старой беседы — В ФОНЕ (троттлинг раз в ~10 реплик); ответ не ждёт.
  maybeUpdateDialogueDigest(chatId).catch(() => {});

  // ── МОЗГ: диалог / задача / ответ на уточнение ──
  await tg("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
  const verdict = await routeMessage(chatId, text);

  if (verdict.kind === "error") {
    await sendText(chatId, `⚠️ Не смог обработать сообщение (${verdict.error}). Повтори, пожалуйста.`, { replyTo: msg.message_id });
    return;
  }

  // ── ОБУЧЕНИЕ НАВЫКУ: слова владельца → черновик-кандидат → его же approve (пломба ядра) ──
  if (verdict.kind === "teach_skill") {
    await sendText(chatId, "🌱 Оформляю это в навык — покажу черновик на подтверждение…", { replyTo: msg.message_id, silent: true });
    try {
      const cand = await teachSkillFromOwner(verdict.text);
      if (!cand) { await sendText(chatId, "Похожий навык-кандидат уже ждёт решения — посмотри пульт (Навыки).", { replyTo: msg.message_id }); return; }
      // МАССИВ РЯДОВ, без обёртки inline_keyboard — её добавляет sendText (двойная обёртка
      // давала TG 400 can't parse reply markup → «⚠️ Не смог оформить навык», fake-TG это не ловил).
      const kb = [[{ text: "✅ В ядро", callback_data: `skl:${cand.id}:ok` }, { text: "❌ Не надо", callback_data: `skl:${cand.id}:no` }]];
      const body = renderCandidate(cand);
      logTurn(chatId, "timtu", body, null);
      activity("навык", `кандидат из слов владельца: ${cand.title}`);
      count("skill:candidate_owner");
      await sendText(chatId, `${body}\n\nВлить в ядро навыков?`, { replyTo: msg.message_id, keyboard: kb });
    } catch (e) {
      logError("teach-skill", e);
      await sendText(chatId, `⚠️ Не смог оформить навык (${String(e.message).slice(0, 120)}). Скажи иначе или повтори позже.`, { replyTo: msg.message_id }).catch(() => {});
    }
    // Правило правилом, а ДЕЛО не глотаем: пожелание упоминает сбой/провал → тут же
    // честный разбор последней упавшей задачи (детерминированно, без LLM) + кнопка повтора.
    // Инцидент: на «поясняй причину ошибки» Тимту оформил бумажку, а причину #33 так и не назвал.
    if (/ошибк|провал|прерв|упал|сбо[йя]|не сработ|не работает|разбер|почин/i.test(text)) {
      const lastFail = db.prepare("SELECT id, title, error, COALESCE(finished_at, updated_at) at FROM tasks WHERE chat_id = ? AND status = 'failed' ORDER BY id DESC LIMIT 1").get(String(chatId));
      if (lastFail) {
        await sendText(chatId, `К делу: последняя упавшая задача — #${lastFail.id} «${lastFail.title}» (${String(lastFail.at || "").slice(0, 16)}).\nПричина: ${String(lastFail.error || "неизвестна").slice(0, 300)}\nМогу повторить кнопкой.`, { keyboard: retryKeyboard(lastFail.id) }).catch(() => {});
      }
    }
    return;
  }

  if (verdict.kind === "dialogue") {
    // ── ДУЭТ-БРЕЙНШТОРМ: две сильные модели параллельно → синтез (хитрость владельца) ──
    if (verdict.brainstorm) {
      await sendText(chatId, "🧠 Хороший повод подумать как следует — совещаюсь двумя головами, минуту-другую…", { replyTo: msg.message_id, silent: true });
      try {
        const duo = await duoBrainstorm({ text, history: dialogueWindow(chatId) + dialogueDigestBlock(chatId) });
        const sig = duo.mode === "duo" ? "\n\n_(синтез двух моделей)_" : "";
        logTurn(chatId, "timtu", duo.reply);
        activity("брейншторм", `${duo.mode}: ${duo.reply.slice(0, 60)}`);
        count(`brainstorm:${duo.mode.split(":")[0]}`);
        await sendText(chatId, duo.reply + sig, { replyTo: msg.message_id });
      } catch (error) {
        // оба мозга легли — след в журнале + честный обычный ответ роутера
        logError("brainstorm", error);
        if (verdict.reply) { logTurn(chatId, "timtu", verdict.reply); await sendText(chatId, verdict.reply, { replyTo: msg.message_id }).catch(() => {}); }
      }
      runCurator(chatId).catch(() => {});
      return;
    }
    logTurn(chatId, "timtu", verdict.reply);
    activity("диалог", verdict.reply.slice(0, 80));
    count("dialogue:reply");
    await sendText(chatId, verdict.reply, { replyTo: msg.message_id });
    // Извлечь durable-знания из беседы в память (в фоне, дросселируется по числу ходов).
    runCurator(chatId).catch(() => {});
    return;
  }

  // ── ПРАВКА К АКТИВНОЙ ЗАДАЧЕ: critical — рубильник + продолжение сессии; soft — после прогона ──
  if (verdict.kind === "amend") {
    addAmendment(verdict.taskId, verdict.text, verdict.urgency);
    count(`amend:${verdict.urgency}`);
    activity("правка", `#${verdict.taskId} [${verdict.urgency}] ${verdict.text.slice(0, 60)}`, { taskId: verdict.taskId });
    if (verdict.taskStatus === "queued") {
      // ещё не стартовала — правка вливается в постановку прямо сейчас
      const rows = drainAmendments(verdict.taskId);
      const upd = db.prepare("UPDATE tasks SET prompt = prompt || ? WHERE id=? AND status='queued'")
        .run(`\n\nПРАВКИ ОТ ВЛАДЕЛЬЦА (внесены до старта — обязательны):\n${rows.map((r) => `— ${r.text}`).join("\n")}`, verdict.taskId);
      if (upd.changes === 0) for (const r of rows) addAmendment(verdict.taskId, r.text, r.urgency); // успела стартовать — вернуть в очередь правок
      await sendText(chatId, `✏️ Принял правку к задаче #${verdict.taskId} («${verdict.title}») — она вошла в постановку, задача ещё не стартовала.`, { replyTo: msg.message_id });
    } else if (verdict.urgency === "critical") {
      const entry = running.get(verdict.taskId);
      if (entry) {
        entry.amending = true; // это правка, НЕ отмена — воркер продолжит сессию с правкой
        entry.abort.abort();
        await sendText(chatId, `⛔✏️ Критичная правка: останавливаю сборку #${verdict.taskId} и продолжаю её с учётом правки (контекст не теряется).`, { replyTo: msg.message_id });
      } else {
        await sendText(chatId, `✏️ Принял правку к #${verdict.taskId} — применю перед доставкой результата.`, { replyTo: msg.message_id });
      }
    } else {
      await sendText(chatId, `✏️ Принял правку к #${verdict.taskId} («${verdict.title}») — текущий прогон доработает, затем применю правку и отдам уже готовый результат с ней.`, { replyTo: msg.message_id });
    }
    return;
  }

  if (verdict.kind === "clarify_answer") {
    const target = getTask(verdict.targetTaskId);
    if (target) { await launchClarifiedTask(target, text, msg.message_id); return; }
  }

  // Профили: самоправка меняет ОБЩИЙ код всех контуров — привилегия главного владельца.
  if (verdict.task?.selfEdit && !CONFIG.isMainProfile) {
    await sendText(chatId, "⛔ Правка моего кода доступна только главному владельцу — код общий для всех контуров. Передай запрос ему, а я пока могу всё остальное.", { replyTo: msg.message_id });
    logTurn(chatId, "timtu", "⛔ Самоправка недоступна в этом контуре (код общий, правит главный владелец).");
    count("selfedit:denied-profile");
    return;
  }

  if (verdict.kind === "clarify") {
    const task = createTask({
      text: verdict.task.prompt, chatId, messageId: msg.message_id, updateId,
      title: verdict.task.title, tier: verdict.task.tier,
      status: "awaiting_clarification", questions: verdict.task.questions.join(" | "),
      project: verdict.task.project, targetPath: verdict.task.targetPath, selfEdit: verdict.task.selfEdit,
      aboutSelf: verdict.task.aboutSelf, selfFocus: verdict.task.selfFocus,
      memoryMode: verdict.task.memoryMode, memoryQuery: verdict.task.memoryQuery,
      needsGrill: verdict.task.needsGrill, research: verdict.task.research, // уточнение НЕ теряет конвейер исследования
    });
    if (!task) return;
    recordEvent(task.id, "clarification_requested", { questions: verdict.task.questions });
    activity("уточняю", verdict.task.title, { taskId: task.id });
    count("task:clarify");
    const questionText = `🤔 Прежде чем взять «${task.title}» в работу, уточню:\n${verdict.task.questions.map((q, i) => `${i + 1}. ${q}`).join("\n")}\n\nОтветь на это сообщение (или просто следующим сообщением).`;
    const qMsgId = await sendText(chatId, questionText, { replyTo: msg.message_id });
    updateTask(task.id, { message_id: qMsgId ?? msg.message_id }); // ответ reply'ем найдёт задачу
    logTurn(chatId, "timtu", questionText, task.id);
    return;
  }

  // Уверенная задача
  const task = createTask({
    text: verdict.task.prompt, chatId, messageId: msg.message_id, updateId,
    title: verdict.task.title, tier: verdict.task.tier,
    project: verdict.task.project, targetPath: verdict.task.targetPath, selfEdit: verdict.task.selfEdit,
    aboutSelf: verdict.task.aboutSelf, selfFocus: verdict.task.selfFocus,
    memoryMode: verdict.task.memoryMode, memoryQuery: verdict.task.memoryQuery,
    needsGrill: verdict.task.needsGrill, research: verdict.task.research,
  });
  if (task) {
    recordEvent(task.id, "task_created", { tier: task.tier, selfEdit: task.self_edit });
    activity(task.self_edit ? "самоправка" : "принял", task.title, { taskId: task.id });
    count(task.self_edit ? "task:self_edit" : "task:created");
    const where = task.self_edit ? "🔧 правка самого себя" : task.project_slug ? `проект «${task.project_slug}»` : task.target_path ? `в ${task.target_path}` : "разовая";
    const note = `📌 Взял в работу: «${task.title}» — задача #${task.id} (${where}, ${task.tier} → ${task.engine}).`;
    logTurn(chatId, "timtu", note, task.id);
    await sendText(chatId, note, { replyTo: msg.message_id, silent: true });
    pumpQueue();
  }
}

/** Ответ владельца на уточняющие вопросы → дополняем формулировку и запускаем. */
async function launchClarifiedTask(task, answerText, messageId) {
  const merged = `${task.prompt}\n\nУТОЧНЕНИЯ ВЛАДЕЛЬЦА (ответ на вопросы: ${task.clarify_questions || "—"}):\n${answerText}`;
  // pending_answer: при живой сессии воркер продолжит её КОРОТКОЙ довводной (гриль-раунды),
  // полный merged-промпт — только для первого запуска без сессии.
  db.prepare("UPDATE tasks SET prompt = ?, pending_answer = ?, status = 'queued', updated_at = datetime('now') WHERE id = ? AND status = 'awaiting_clarification'").run(merged, answerText.slice(0, 3000), task.id);
  recordEvent(task.id, "clarification_received", { text: answerText.slice(0, 200) });
  activity("уточнено", `#${task.id} → в очередь`, { taskId: task.id });
  const grilling = task.needs_grill && task.session_id;
  const note = grilling ? `👌 Принял. Продолжаю интервью по «${task.title}»…` : `👌 Понял, беру «${task.title}» в работу (задача #${task.id}).`;
  logTurn(task.chat_id, "timtu", note, task.id);
  await sendText(task.chat_id, note, { replyTo: messageId, silent: true });
  pumpQueue();
}

async function handleCallback(cb) {
  // Любое падение обработчика кнопок — след в журнале + честный ответ, не немой спиннер.
  try {
    await handleCallbackInner(cb);
  } catch (error) {
    logError("callback", error, { data: String(cb.data || "").slice(0, 60) });
    await answerCallback(cb.id, "⚠️ Ошибка — записал в журнал").catch(() => {});
  }
}

async function handleCallbackInner(cb) {
  // Кнопка «Повторить #N»: ПЕРЕПОСТАНОВКА ТОЙ ЖЕ задачи в очередь — не клон по тексту
  // (клон терял self_edit/проект/ярус: повторённая самоправка шла бы МИМО защитного
  // контура, проектная — в пустой каталог). Все поля целы, роутинг не переигрывается.
  const rty = String(cb.data || "").match(/^rty:(\d+)$/);
  if (rty) {
    const pinned = ownerChatId();
    if (pinned && String(cb.message?.chat?.id) !== pinned) { await answerCallback(cb.id, "Не твоя задача"); return; }
    const orig = getTask(Number(rty[1]));
    if (!orig) { await answerCallback(cb.id, "Задачи больше нет"); return; }
    // Двойной тап / повторно доставленный callback: статус уже не терминальный → честный отказ.
    if (!["failed", "interrupted", "cancelled"].includes(orig.status)) { await answerCallback(cb.id, `Уже в работе (статус: ${orig.status})`); return; }
    updateTask(orig.id, { status: "queued", error: null, rounds: (orig.rounds || 0) + 1 });
    recordEvent(orig.id, "task_retried", { by: "button" });
    await answerCallback(cb.id, "🔁 Перезапустил");
    await sendText(orig.chat_id, `🔁 Повторяю задачу #${orig.id} «${orig.title}».`, { silent: true }).catch(() => {});
    Promise.resolve(pumpQueue()).catch(() => {});
    return;
  }
  // Кнопки навыка-кандидата: ✅ в ядро / ❌ отклонить.
  const skl = String(cb.data || "").match(/^skl:(\d+):(ok|no)$/);
  if (skl) {
    const pinned = ownerChatId();
    if (pinned && String(cb.message?.chat?.id) !== pinned) { await answerCallback(cb.id, "Не твой навык"); return; }
    if (skl[2] === "ok") {
      const res = approveSkillCandidate(Number(skl[1]));
      await answerCallback(cb.id, res ? "✅ Навык в ядре" : "Уже решён");
      if (res && cb.message) await sendText(String(cb.message.chat.id), `✅ Навык «${res.title}» добавлен в ядро — буду применять в подходящих задачах.`);
    } else {
      const ok = rejectSkillCandidate(Number(skl[1]));
      await answerCallback(cb.id, ok ? "Отклонён" : "Уже решён");
    }
    return;
  }
  const match = String(cb.data || "").match(/^apv:(approval-[a-z0-9-]+):(approved|rejected)$/);
  if (!match) { await answerCallback(cb.id); return; }
  const pinned = ownerChatId();
  if (pinned && String(cb.message?.chat?.id) !== pinned) { await answerCallback(cb.id, "Не твой гейт"); return; }
  const ok = resolveApproval(match[1], match[2], "button");
  await answerCallback(cb.id, ok ? (match[2] === "approved" ? "✅ Разрешено" : "🚫 Запрещено") : "Уже решён");
  if (ok && cb.message) {
    await editText(cb.message.chat.id, cb.message.message_id,
      `${cb.message.text}\n\n→ ${match[2] === "approved" ? "✅ РАЗРЕШЕНО" : "🚫 ЗАПРЕЩЕНО"}`).catch(() => {});
  }
}

// ── восстановление после рестарта ────────────────────────────────────
// Фоновый планировщик памяти: обработать события, ревизия proposed→active,
// при одобрении предпочтения — пересобрать правила ответа (память → системный промпт).
// ── Журнал ошибок без слепых зон: любой сбой оставляет след в events (виден на пульте). ──
function logError(scope, error, extra = {}) {
  try { recordEvent(null, "error", { scope, message: String(error?.message || error).slice(0, 300), ...extra }); } catch {}
  console.error(`[${scope}]`, error?.message || error);
}

/**
 * Критичное уведомление владельцу (провал, рестарт): не доставилось — НЕ глотаем,
 * кладём в pending_notices и дошлём при старте/следующим sweep (инцидент: «❌ по #33
 * ушёл в ночь и утонул», владелец узнал о провале, только спросив сам).
 */
async function notifyCritical(chatId, text, { keyboard = null, replyTo = null } = {}) {
  try {
    await sendText(chatId, text, { keyboard, replyTo });
  } catch (error) {
    logError("notify", error, { deferred: true });
    try { db.prepare("INSERT INTO pending_notices(chat_id, text, keyboard_json) VALUES(?,?,?)").run(String(chatId), text, keyboard ? JSON.stringify(keyboard) : null); } catch {}
  }
}

async function drainPendingNotices() {
  let rows = [];
  try { rows = db.prepare("SELECT * FROM pending_notices WHERE delivered_at IS NULL ORDER BY id LIMIT 10").all(); } catch { return; }
  for (const n of rows) {
    try {
      await sendText(n.chat_id, `📬 (не смог доставить раньше)\n${n.text}`, { keyboard: n.keyboard_json ? JSON.parse(n.keyboard_json) : null });
      db.prepare("UPDATE pending_notices SET delivered_at = datetime('now') WHERE id=?").run(n.id);
    } catch { break; } // связи всё ещё нет — попробуем следующим проходом
  }
}

// Конвенция sendText: keyboard = МАССИВ РЯДОВ (обёртку inline_keyboard добавляет сам sendText).
const retryKeyboard = (taskId) => [[{ text: `🔁 Повторить #${taskId}`, callback_data: `rty:${taskId}` }]];

let memorySweeping = false;
async function memorySweep() {
  if (memorySweeping) return;
  memorySweeping = true;
  try {
    // Недоставленные критичные уведомления — дослать в первую очередь.
    await drainPendingNotices().catch(() => {});
    // Сироты router-workspace (краш до finally в codexStructured): дешёвая детерминированная уборка.
    try { sweepRouterWorkspace(); } catch {}
    await processPendingEvents();
    // Ассоциативная разметка новых нейронов (двухфазный классификатор, ≤6 за проход).
    await processLabelingJobs({ limit: 6 });
    // Садовник таксономии (раз в ~20ч; детерминированный, без LLM).
    await maybeRunGardener();
    // Ферма навыков (раз в ~20ч): повторяющиеся уроки → кандидат-навык → кнопки владельцу.
    try {
      const farm = await proposeSkillsFromLessons();
      if (farm?.proposed) {
        const owner = ownerChatId();
        if (owner) {
          const kb = [[{ text: "✅ В ядро", callback_data: `skl:${farm.proposed.id}:ok` }, { text: "❌ Не надо", callback_data: `skl:${farm.proposed.id}:no` }]];
          await sendText(owner, `${renderCandidate(farm.proposed)}\n\nЗаметил повторяющийся опыт — оформить как навык?`, { keyboard: kb }).catch(() => {});
        }
      }
    } catch {}
    const sweep = await runMemoryReviewSweep();
    // Досье владельца: детерминированная пересборка из атомарных нейронов (дёшево).
    try { compileOwnerDossier(); } catch {}
    // Одобрено предпочтение/паспорт → пересобрать response-style.md (обновление промпта).
    if (sweep.approved.some((a) => a.kind === "preference" || a.kind === "passport")) {
      const r = await compileResponseStyle("confirmed_preference");
      if (r.recompiled) {
        pulse("style-recompiled");
        const owner = ownerChatId();
        if (owner) await sendText(owner, "🧠 Обновил правила общения из подтверждённых предпочтений.").catch(() => {});
      }
    }
    // Личность: пересобрать, если множество активных self-нейронов ИЗМЕНИЛОСЬ (отпечаток).
    // Не sweep.approved: слова владельца о Тимту рождают нейрон сразу-active МИМО ревизора
    // (inferred=false), и путь через approved их бы никогда не увидел.
    if (identityNeedsRecompile()) {
      const idn = await compileIdentity({ reason: "self_neurons_changed" });
      if (idn.recompiled) {
        pulse("identity-recompiled");
        const owner = ownerChatId();
        if (owner) await sendText(owner, "🌱 Я немного вырос: обновил представление о себе.").catch(() => {});
      }
    }
    if (sweep.reviewed) pulse("memory-review");
  } catch (error) {
    console.error("memorySweep:", error.message);
  } finally {
    memorySweeping = false;
  }
}
function startMemoryScheduler() {
  if (process.env.TIMTU_MEMORY_NO_SWEEP === "1") return; // демо/тест: не трогать догадки
  // Раз в 10 минут: обработка событий + ревизия + компиляция стиля.
  setInterval(() => { memorySweep(); }, 10 * 60_000).unref?.();
  setTimeout(() => { memorySweep(); }, 20_000).unref?.(); // первый прогон вскоре после старта
}

async function recover() {
  const interrupted = db.prepare("SELECT * FROM tasks WHERE status = 'running'").all();
  for (const task of interrupted) {
    updateTask(task.id, { status: "interrupted", error: "рестарт Тимту во время выполнения" });
    recordEvent(task.id, "task_interrupted", {});
  }
  // claimed (не успели запуститься) и awaiting_approval → обратно в очередь;
  // askTask переиспользует pending-approval, дублей не будет.
  db.prepare("UPDATE tasks SET status = 'queued' WHERE status IN ('claimed', 'awaiting_approval')").run();
  const owner = ownerChatId();
  if (owner) {
    if (interrupted.length) {
      const kb = interrupted.slice(0, 3).map((t) => [{ text: `🔁 Повторить #${t.id}`, callback_data: `rty:${t.id}` }]);
      await notifyCritical(owner, `♻️ Тимту перезапущен. Прерваны задачи: ${interrupted.map((t) => `#${t.id} «${t.title}»`).join(", ")}. Повтори кнопкой или ответь на сообщение задачи.`, { keyboard: kb });
    }
    await drainPendingNotices().catch(() => {}); // недоставленное с прошлой жизни — сразу
    for (const approval of pendingApprovals()) {
      await sendText(owner, `⏳ Ожидает решения: ${approval.id} (${approval.reason})\n«${approval.summary}»`,
        { keyboard: approvalKeyboard(approval.id) }).catch(() => {});
    }
  }
}

// ── главный цикл ─────────────────────────────────────────────────────
async function main() {
  acquireLock();
  // Изолированный codex-home готов ДО первого вызова codex (мозг-роутер зовёт его сразу).
  ensureCodexHome();
  // Первый удар «сердца» — чтобы супервизор не счёл только что стартовавший процесс зависшим.
  metaSet("last_heartbeat", new Date().toISOString());
  const dashboard = startDashboard({
    runningMap: running,
    onCancelTask: async (id) => {
      const entry = running.get(id);
      if (entry) { entry.abort.abort(); return { ok: true, note: "останавливаю" }; }
      updateTask(id, { status: "cancelled" });
      return { ok: true, note: "снята с очереди" };
    },
    // Владелец вручную решает судьбу догадки с пульта; при одобрении предпочтения — пересбор стиля.
    onMemoryStatus: async (noteId, status) => {
      setNoteStatus(noteId, status, { authority: status === "active" ? "user_approved" : null, reason: "решение владельца с пульта" });
      const row = db.prepare("SELECT kind FROM neurons WHERE id=?").get(noteId);
      if (status === "active" && row && (row.kind === "preference" || row.kind === "passport")) await compileResponseStyle("owner_confirmed");
      if (status === "active" && row && row.kind === "self") await compileIdentity({ reason: "owner_confirmed" });
      return { ok: true, status };
    },
    onStyleRecompile: async () => { const r = await compileResponseStyle("manual_dashboard"); return { ok: !r.error, ...r }; },
    onStyleRevert: () => revertResponseStyle(),
    onIdentityRecompile: async () => { const r = await compileIdentity({ reason: "manual_dashboard" }); return { ok: !r.error, ...r }; },
    onIdentityRevert: () => revertIdentity(),
  });
  const version = codeVersion();
  // Ядро и навыки: засеять отсутствующее из genesis (Пломба-4), не трогая правки владельца.
  try {
    const seeded = ensureCoreIntegrity();
    console.log(`Ядро памяти: навыков ${seeded.skillCount}${seeded.seeded.length ? `, засеяно: ${seeded.seeded.join(", ")}` : ""}`);
  } catch (error) { console.error("ensureCoreIntegrity:", error.message); }
  // Прогреть локальную модель эмбеддингов в фоне (первый раз качает ~120МБ).
  warmupEmbeddings().then((ok) => console.log(`Эмбеддинги памяти: ${ok ? "модель готова" : "лексический режим"}`)).catch(() => {});
  console.log(`Тимту запущен (версия ${version}). Владелец: ${ownerChatId() || "не закреплён (TOFU)"}`);
  console.log(`Пульт: ${dashboard.url}`);
  // Уведомить владельца об обновлении версии на проде (но не при рестарте самоправки —
  // там своё сообщение, и не при первом запуске без прошлой версии).
  const prevVersion = metaGet("code_version");
  metaSet("code_version", version);
  if (prevVersion && prevVersion !== version && !metaGet("self_edit_pending_health")) {
    const owner = ownerChatId();
    if (owner) await sendText(owner, `🔄 Обновился до версии ${version} — работаю на актуальном коде.`).catch(() => {});
  }
  // Health-подтверждение после self-edit рестарта: раз мы дошли до сюда и мост поднялся —
  // новый код жив. Снимаем флаг (супервизор его использует для отката, если бы упали).
  const healed = metaGet("self_edit_pending_health");
  if (healed) {
    metaSet("self_edit_pending_health", "");
    const owner = ownerChatId();
    if (owner) await sendText(owner, `♻️ Перезапустился после самоправки #${healed} — всё поднялось, работаю на новом коде.`).catch(() => {});
    recordEvent(Number(healed) || null, "self_edit_health_ok", {});
  }
  await recover();
  recoverMemoryEvents();
  recoverAssocJobs();  // зависшие running-разметки → pending
  ensureAssocSeed();   // базовые сферы L1 (идемпотентно)
  startMemoryScheduler();
  let offset = Number(metaGet("tg_offset") || 0);
  for (;;) {
    try {
      pulse("telegram-poll");
      // Сердцебиение для внешнего watchdog (супервизора): пока цикл жив — метка свежая.
      // Заблокированный event loop перестаёт её обновлять → супервизор перезапустит.
      metaSet("last_heartbeat", new Date().toISOString());
      const updates = await getUpdates(offset + 1);
      for (const update of updates) {
        offset = Math.max(offset, update.update_id);
        try {
          if (update.message) await handleMessage(update.message, update.update_id);
          else if (update.callback_query) await handleCallback(update.callback_query);
        } catch (error) {
          console.error(`update ${update.update_id}:`, error.message);
          recordEvent(null, "update_error", { updateId: update.update_id, error: error.message });
        }
        metaSet("tg_offset", offset);
      }
      pulse("queue");
      pumpQueue();
      // Пустой ответ (обычно fake-режим) — уступить event loop macrotask-фазе,
      // иначе libuv (bind дашборда, таймеры) голодает на микротасках.
      if (!updates.length) await new Promise((r) => setTimeout(r, 300));
    } catch (error) {
      console.error("poll:", error.message);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

// Экспорт для тестового харнесса; main — только при прямом запуске.
export { createTask, startTask, startFollowup, pumpQueue, handleMessage, handleCallback, getTask, updateTask, running, resolveWorkspace };

import { pathToFileURL } from "node:url";
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error("FATAL:", error); process.exit(1); });
}
