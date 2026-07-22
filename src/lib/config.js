// Конфиг Тимту: config.local.json + резолв бинарей.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// Настоящий codex-home пользователя (там подписочный auth.json + чужой глобальный конфиг с MCP).
const REAL_CODEX_HOME = path.join(os.homedir(), ".codex");
// Только БЕСКЛЮЧЕВЫЕ инструменты: навык с внешним API без ключа — ловушка для исполнителя
// (инцидент #34: мёртвый Tavily → импровизация несуществующими командами → сгорел лимит шагов).
// Веб-поиск у движка встроенный. Новый навык с API добавлять ТОЛЬКО вместе с ключом и smoke-проверкой.
const BUNDLED_CODEX_SKILLS = ["marp-slide", "ui-ux-pro-max"];
// Снятые с вооружения: вычищаются из codex-home при старте (sync сам не удаляет лишнее).
const RETIRED_CODEX_SKILLS = ["tavily-search", "tavily-research", "firecrawl-scrape"];

// Профили владельцев (мульти-контур, «путь А»): TIMTU_PROFILE=имя → свой конфиг
// config.<имя>.json и свои каталоги данных с суффиксом -<имя>. Код, модели на диске
// и подписки движков ОБЩИЕ; память/задачи/журналы/личность — раздельные.
// Пустой профиль = главный владелец (config.local.json, пути без суффикса — как всегда).
const PROFILE = (process.env.TIMTU_PROFILE || "").trim().toLowerCase();
if (PROFILE && !/^[a-z0-9-]{1,24}$/.test(PROFILE)) throw new Error(`TIMTU_PROFILE: только латиница/цифры/дефис (получено «${PROFILE}»)`);
const SUF = PROFILE ? `-${PROFILE}` : "";

function loadConfig() {
  const file = process.env.TIMTU_CONFIG || path.join(ROOT, PROFILE ? `config.${PROFILE}.json` : "config.local.json");
  if (!fs.existsSync(file)) throw new Error(`Нет конфига: ${file}. Создай ${PROFILE ? `config.${PROFILE}.json (профиль «${PROFILE}»)` : "config.local.json"} по ARCHITECTURE.md`);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!raw.telegramToken) throw new Error(`${path.basename(file)}: telegramToken обязателен`);
  return {
    root: ROOT,
    profile: PROFILE || "main",
    // Самоправка общего кода — привилегия ГЛАВНОГО профиля (код один на всех владельцев).
    isMainProfile: !PROFILE,
    telegramToken: raw.telegramToken,
    allowedChatIds: (raw.allowedChatIds || []).map(String),
    // TIMTU_DATA_DIR — изоляция тестов от боевой БД (харнесс обязан её выставлять)
    dataDir: path.resolve(process.env.TIMTU_DATA_DIR || raw.dataDir || path.join(ROOT, `data${SUF}`)),
    workspaceDir: path.resolve(process.env.TIMTU_WORKSPACE_DIR || raw.workspaceDir || path.join(ROOT, `tasks-workspace${SUF}`)),
    // Постоянная зона проектов — НЕ изолированные одноразовые каталоги.
    // Проекты живут здесь, доступны, задачи над ними продолжаются.
    projectsDir: path.resolve(process.env.TIMTU_PROJECTS_DIR || raw.projectsDir || path.join(ROOT, `projects${SUF}`)),
    // Корень исходников самого Тимту (для self-edit).
    selfDir: raw.selfDir || ROOT,
    codexBinDir: raw.codexBinDir || path.join(process.env.LOCALAPPDATA || "", "OpenAI", "Codex", "bin"),
    // Изолированный codex-home Тимту: свой config.toml/AGENTS.md БЕЗ унаследованных
    // чужих mcp_servers и SessionStart-хуков (из-за них codex уходил индексировать весь репозиторий).
    codexHome: path.resolve(process.env.TIMTU_CODEX_HOME || raw.codexHome || path.join(ROOT, `.codex-home${SUF}`)),
    // Watchdog: если heartbeat не обновлялся дольше — супервизор считает процесс зависшим и рестартит.
    heartbeatStaleSec: raw.heartbeatStaleSec ?? 180,
    // Ссылка на работу «свежее этого» (мин) = «в этой же беседе» → берём без подтверждения; старше → подтверждаем.
    workFreshMin: raw.workFreshMin ?? 240,
    // Транскрибация: ключ OpenAI (опционально, путь ТИМа) — нет ключа → локальный Whisper.
    openaiApiKey: raw.openaiApiKey || process.env.OPENAI_API_KEY || null,
    // Второй мозг/Опус: долгоживущий токен `claude setup-token` (опционально) — без него
    // Claude-роли работают через codex-фолбэк, исследование — одной головой.
    claudeOauthToken: raw.claudeOauthToken || process.env.CLAUDE_CODE_OAUTH_TOKEN || null,
    transcriptionModel: raw.transcriptionModel || "gpt-4o-mini-transcribe",
    // Авто-связи related-to: порог косинуса (выше порога припоминания 0.84 — линкуем только явно близкое) и лимит связей на нейрон.
    relSimFloor: raw.relSimFloor ?? 0.86,
    relMaxLinks: raw.relMaxLinks ?? 3,
    maxConcurrentTasks: raw.maxConcurrentTasks ?? 3,
    dashboardPort: Number(process.env.TIMTU_DASHBOARD_PORT) || raw.dashboardPort || 8433,
    taskTimeoutMs: raw.taskTimeoutMs ?? 20 * 60_000,
    maxTaskItems: raw.maxTaskItems ?? 120,
    deepTaskItems: raw.deepTaskItems ?? 400, // deep/исследования: честный многоэтапный сбор не влезает в 120
    telegramArtifactMaxBytes: raw.telegramArtifactMaxBytes ?? 49_000_000,
    // Песочница codex: "danger-full-access" = полный доступ к машине (модель ТИМа),
    // гейт policy остаётся первой линией. "workspace-write" = только рабочий каталог.
    codexSandbox: raw.codexSandbox || "danger-full-access",
    models: {
      ...raw.models,
      // Второй мозг (сложные места: аудит/доктор/ревью/брейншторм) — максимальная Claude-модель;
      // недоступен → роли молча берёт codex deep (фолбэк в brains.js).
      secondBrain: raw.models?.secondBrain ?? { engine: "claude", model: "claude-fable-5" },
    },
    // ── Нейронная память ──
    memoryDir: path.resolve(process.env.TIMTU_MEMORY_DIR || raw.memoryDir || path.join(ROOT, `data${SUF}`, "memory")),
    coreDir: path.resolve(process.env.TIMTU_CORE_DIR || raw.coreDir || path.join(ROOT, `data${SUF}`, "core")),
    // Модели на диске ОБЩИЕ для всех профилей (кэш только читается — нет смысла качать по копии).
    modelsDir: path.resolve(process.env.TIMTU_MODELS_DIR || raw.modelsDir || path.join(ROOT, ".models")),
    embeddingsEnabled: process.env.TIMTU_EMBEDDINGS !== "0" && raw.embeddingsEnabled !== false,
    genesisDir: raw.genesisDir || "C:/agent-hub/memory/core/genesis", // источник засева ядра/навыков
    // Модели агентов памяти (reviewer/style/curator) — все на дешёвом light-ярусе.
    memoryModel: raw.memoryModel || (raw.models?.light) || { engine: "codex", model: "gpt-5.6-luna", effort: "low" },
  };
}

export const CONFIG = loadConfig();

// SDK Клода читает токен ТОЛЬКО из env — прокидываем из конфига до первого query()
// (иначе Опус/второй мозг вечно «Not logged in», даже с токеном в config.local.json).
if (CONFIG.claudeOauthToken && !process.env.CLAUDE_CODE_OAUTH_TOKEN) {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = CONFIG.claudeOauthToken;
}

/** Новейший codex.exe среди versioned-каталогов bin/. */
export function resolveCodexExe() {
  const dir = CONFIG.codexBinDir;
  let best = null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const exe = path.join(dir, entry.name, "codex.exe");
    if (!fs.existsSync(exe)) continue;
    const mtime = fs.statSync(exe).mtimeMs;
    if (!best || mtime > best.mtime) best = { exe, mtime };
  }
  if (!best) throw new Error(`codex.exe не найден в ${dir}`);
  return best.exe;
}

/** Копирует управляемые навыки Тимту в изолированный CODEX_HOME, не затрагивая остальные навыки. */
export function syncBundledCodexSkills(home) {
  const sourceRoot = path.join(ROOT, "src", "codex-skills");
  const targetRoot = path.join(home, "skills");
  fs.mkdirSync(targetRoot, { recursive: true });
  // Уборка снятых навыков: cpSync не удаляет то, чего больше нет в комплекте.
  for (const slug of RETIRED_CODEX_SKILLS) {
    try { fs.rmSync(path.join(targetRoot, slug), { recursive: true, force: true }); } catch {}
  }
  const installed = [];
  for (const slug of BUNDLED_CODEX_SKILLS) {
    const source = path.join(sourceRoot, slug);
    if (!fs.existsSync(path.join(source, "SKILL.md"))) throw new Error(`Нет встроенного навыка Codex: ${slug}`);
    fs.cpSync(source, path.join(targetRoot, slug), { recursive: true, force: true });
    installed.push(slug);
  }
  return installed;
}

for (const dir of [CONFIG.dataDir, CONFIG.workspaceDir, CONFIG.projectsDir, path.join(CONFIG.dataDir, "outbox"),
  CONFIG.memoryDir, CONFIG.coreDir, CONFIG.modelsDir, path.join(CONFIG.memoryDir, "generated"), CONFIG.codexHome]) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Готовит изолированный codex-home Тимту: чистый config.toml + AGENTS.md, встроенные навыки (без чужих MCP/хуков)
 * и общий подписочный auth.json. Вызывать при старте и (идемпотентно) перед запуском codex.
 * Так дочерний codex НЕ наследует глобальный ~/.codex, из-за которого уходил в индексацию всего репо.
 */
export function ensureCodexHome() {
  const home = CONFIG.codexHome;
  try {
    fs.mkdirSync(home, { recursive: true });
    // Чистый config.toml — намеренно БЕЗ mcp_servers и SessionStart-хуков.
    fs.writeFileSync(path.join(home, "config.toml"),
      "# Изолированный codex-home Тимту (генерируется автоматически, не редактировать вручную).\n" +
      "# Намеренно НЕ наследует глобальный ~/.codex: без чужих mcp_servers и SessionStart-хуков,\n" +
      "# из-за которых codex уходил индексировать весь репозиторий и мог подвесить процесс.\n");
    // Чистый AGENTS.md — правила Тимту, без worktree-изоляции и без навязанного индексатора кода.
    fs.writeFileSync(path.join(home, "AGENTS.md"),
      "# Codex под управлением Тимту\n\n" +
      "- Работай в выданном рабочем каталоге; НЕ создавай git worktree и НЕ ищи другой репозиторий.\n" +
      "- НЕ индексируй весь репозиторий и НЕ подключай инструменты индексации кода — читай только файлы, нужные для задачи.\n" +
      "- Не читай node_modules/, .git/, .models/.\n");
    // Общий подписочный auth.json: копируем, если у нас его нет или пользователь перелогинился глобально (src новее).
    const src = path.join(REAL_CODEX_HOME, "auth.json");
    const dst = path.join(home, "auth.json");
    const sSt = fs.existsSync(src) ? fs.statSync(src) : null;
    const dSt = fs.existsSync(dst) ? fs.statSync(dst) : null;
    if (sSt && (!dSt || sSt.mtimeMs > dSt.mtimeMs)) fs.copyFileSync(src, dst);
    syncBundledCodexSkills(home);
  } catch (error) {
    // Не роняем старт из-за codex-home: codex просто откатится к глобальному (со старым поведением).
    console.error("ensureCodexHome:", error.message);
  }
  return home;
}
