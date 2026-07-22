// Codex-движок — основной исполнитель Тимту (лимиты подписки выше).
// Порт инвокации из brain.js ТИМа: exec/resume, --json события, --output-schema сдача.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveCodexExe, CONFIG, ensureCodexHome } from "../lib/config.js";
import { redactText } from "../lib/redact.js";
import { SUBMISSION_SCHEMA } from "../prompts.js";

function eventText(item) {
  return item?.command || item?.query || item?.tool_name || item?.name || item?.server || item?.type || "tool";
}

/**
 * Запуск (или продолжение) codex-сессии.
 * @returns {Promise<{submission, sessionId, usage, rawText}>}
 */
export function runCodexTask({ prompt, cwd, model, effort, resumeSessionId = null, onProgress = () => {}, timeoutMs = CONFIG.taskTimeoutMs, maxItems = CONFIG.maxTaskItems, signal = null, sandbox = CONFIG.codexSandbox, schema = SUBMISSION_SCHEMA, addDirs = [] }) {
  const exe = resolveCodexExe();
  const schemaFile = path.join(cwd, ".timtu-schema.json");
  const outFile = path.join(cwd, ".timtu-last.json");
  fs.writeFileSync(schemaFile, JSON.stringify(schema));

  // ВАЖНО: у подкоманды `exec resume` СВОЙ набор флагов — она НЕ принимает -s/-C/--color/--add-dir
  // (инцидент «удаление данных»: resume падал кодом 2 на '-s', ломая гриль/правки/доктора).
  // Санбокс для resume передаём конфиг-ключом; cwd задаёт spawn; --color опускаем.
  const args = ["exec"];
  if (resumeSessionId) {
    args.push("resume", resumeSessionId,
      "-m", model,
      "-c", `model_reasoning_effort="${effort}"`,
      "-c", `sandbox_mode="${sandbox}"`);
    if (sandbox === "workspace-write") args.push("-c", "sandbox_workspace_write.network_access=true");
    args.push("--skip-git-repo-check", "--json", "--output-schema", schemaFile, "-o", outFile, "-");
  } else {
    args.push(
      "-m", model,
      "-c", `model_reasoning_effort="${effort}"`,
      "-s", sandbox,
    );
    if (sandbox === "workspace-write") {
      args.push("-c", "sandbox_workspace_write.network_access=true");
      for (const dir of addDirs) args.push("--add-dir", dir);
    }
    args.push(
      "-C", cwd,
      "--skip-git-repo-check",
      "--json",
      "--output-schema", schemaFile,
      "-o", outFile,
      "--color", "never",
      "-",
    );
  }

  // Изолированный codex-home: без чужих mcp_servers/SessionStart-хуков (иначе codex уходит
  // индексировать весь репозиторий и может подвесить процесс). auth.json общий (подписка).
  const codexHome = ensureCodexHome();

  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CODEX_HOME: codexHome },
    });
    let sessionId = resumeSessionId;
    let usage = null;
    let stderr = "";
    let cliError = "";
    let items = 0;
    let finished = false;
    // Детектор зацикливания: один и тот же инструмент подряд (started+completed = 2 события на вызов).
    let lastSig = null;
    let repeat = 0;
    const LOOP_LIMIT = 14; // ~7 реальных повторов одного инструмента → аварийная остановка
    // Ошибку отдаём с sessionId/usage: задачу можно возобновить (resume) и учесть токены.
    const fail = (message) => { if (finished) return; finished = true; clearTimeout(timer); killTree(); const e = new Error(message); e.sessionId = sessionId; e.usage = usage; reject(e); };

    const killTree = () => {
      try { spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" }); } catch {}
    };
    const timer = setTimeout(() => {
      fail(`Codex: превышен лимит времени задачи (${Math.round(timeoutMs / 60000)} мин)`);
    }, timeoutMs);
    const onAbort = () => fail("Задача отменена владельцем");
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort(); // сигнал мог сработать ДО подписки (отмена во время параллельной фазы) — не запускаем зомби-прогон

    let buffer = "";
    child.stdout.on("data", (chunk) => {
      if (finished) return; // после аборта (кап/цикл/таймаут) не пишем фантомные шаги из добуференных чанков
      buffer += chunk.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type === "thread.started" && event.thread_id) sessionId = event.thread_id;
        if (event.type === "turn.completed" && event.usage) usage = event.usage;
        if (event.type === "error" || event.type === "turn.failed") {
          cliError = redactText(String(event.message || event?.error?.message || cliError)).slice(0, 1500);
        }
        if (event.type === "item.started" || event.type === "item.completed") {
          items += 1;
          const item = event.item || {};
          const actionable = !["reasoning", "agent_message"].includes(item.type);
          if (actionable) {
            const sig = `${item.type}:${eventText(item)}`;
            if (sig === lastSig) repeat += 1; else { lastSig = sig; repeat = 1; }
            onProgress({ phase: event.type === "item.started" ? "started" : "done", text: redactText(eventText(item)).slice(0, 160), itemType: item.type, items });
          }
          // Зацикливание: один инструмент подряд много раз (напр. индексатор без результата) — стоп.
          if (actionable && repeat >= LOOP_LIMIT) {
            fail(`Codex застрял: инструмент «${redactText(eventText(item)).slice(0, 60)}» вызван много раз подряд — остановил, чтобы не жечь ресурсы`);
            break;
          }
          if (items > maxItems) {
            fail(`Codex: превышен лимит шагов задачи (${maxItems})`);
            break; // прекращаем разбор буфера, иначе пишутся фантомные шаги после ошибки
          }
        }
      }
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
    child.on("error", (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(new Error(`Codex не запустился: ${error.message}`));
    });
    child.on("close", (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (code !== 0) {
        const e = new Error(`Codex завершился с кодом ${code}: ${cliError || redactText(stderr.slice(-1200))}`);
        e.sessionId = sessionId; e.usage = usage;
        reject(e);
        return;
      }
      let submission = null;
      let rawText = "";
      try {
        rawText = fs.readFileSync(outFile, "utf8").trim();
        submission = JSON.parse(rawText);
      } catch {
        // схема должна была сработать; фолбэк — сырой текст как summary
        submission = { status: "ok", summary: rawText || "(пустой ответ)", files: [], notes: "сдача без схемы", risks: [] };
      }
      resolve({ submission, sessionId, usage, rawText });
    });

    child.stdin.write(prompt, "utf8");
    child.stdin.end();
  });
}

/**
 * Лёгкий структурированный вызов (роутер/классификаторы): read-only sandbox,
 * общий служебный каталог, без прогресса. Возвращает объект по схеме.
 */
export async function codexStructured({ prompt, schema, model, effort, timeoutMs = 120_000 }) {
  // Уникальный подкаталог на вызов: параллельные роутер-вызовы не должны
  // толкаться на общих .timtu-schema.json/.timtu-last.json.
  const cwd = path.join(CONFIG.dataDir, "router-workspace", Math.random().toString(36).slice(2, 10));
  fs.mkdirSync(cwd, { recursive: true });
  try {
    const { submission } = await runCodexTask({
      prompt, cwd, model, effort, schema,
      sandbox: "read-only", timeoutMs, maxItems: 30,
    });
    return submission;
  } finally {
    // Каждый вызов удаляет ТОЛЬКО свой каталог. Windows может держать хэндлы
    // убитого taskkill'ом ребёнка пару мгновений — тогда каталог доберёт sweepRouterWorkspace.
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Страховка от сирот router-workspace (краш/kill до finally): удалить подкаталоги
 * старше maxAgeMs. Активный вызов не задеть: его каталог создан секунды назад,
 * а сам codexStructured живёт не дольше своего timeoutMs (минуты) — запас в часы.
 * Зовётся из memorySweep.
 */
export function sweepRouterWorkspace({ maxAgeMs = 6 * 3600_000 } = {}) {
  const root = path.join(CONFIG.dataDir, "router-workspace");
  let removed = 0;
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return removed; }
  const cutoff = Date.now() - maxAgeMs;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const dir = path.join(root, e.name);
    try {
      if (fs.statSync(dir).mtimeMs > cutoff) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch {} // занят/исчез — возьмём в следующий проход
  }
  return removed;
}
