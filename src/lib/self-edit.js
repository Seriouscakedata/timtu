// Self-edit — Тимту правит собственный код. Контур безопасности (порт self-edit.js ТИМа):
// git-ветка → codex (сильнейший профиль) → проверки (syntax+unit) → ОБЯЗАТЕЛЬНЫЙ approval
// владельца с diff → merge в master → рестарт (exit 42) под supervisor с health-check и откатом.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "./config.js";
import { db, recordEvent } from "./db.js";
import { sendText } from "./telegram.js";
import { activity, count } from "./telemetry.js";
import { createApproval, waitForApproval, approvalKeyboard } from "./gate.js";
import { reviewSelfEdit } from "./brains.js";
import { logTurn } from "./dialogue.js";
import { runCodexTask } from "../engines/codex.js";
import { buildTaskPrompt } from "../prompts.js";

// Файлы предохранителей: правки в них требуют особого внимания владельца.
const GUARD_FILES = ["policy.js", "gate.js", "self-edit.js"];

function git(args, opts = {}) {
  return spawnSync("git", args, { cwd: CONFIG.selfDir, windowsHide: true, encoding: "utf8", ...opts });
}

function updateTask(id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = datetime('now') WHERE id = ?`)
    .run(...keys.map((k) => fields[k]), id);
}

/** Проверки после правки: синтаксис всех .js в src + юнит-тесты. */
function runChecks() {
  const failures = [];
  const srcFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) srcFiles.push(p);
    }
  };
  walk(path.join(CONFIG.selfDir, "src"));
  for (const file of srcFiles) {
    const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) failures.push(`синтаксис ${path.relative(CONFIG.selfDir, file)}: ${(r.stderr || "").split("\n")[0]}`);
  }
  if (!failures.length) {
    const unit = spawnSync(process.execPath, ["test/unit.mjs"], {
      cwd: CONFIG.selfDir, encoding: "utf8", windowsHide: true,
      env: { ...process.env, TIMTU_DATA_DIR: path.join(CONFIG.dataDir, "selfedit-check"), TIMTU_FAKE_TG: "1" },
    });
    if (unit.status !== 0 || !String(unit.stdout).includes("UNIT OK")) {
      failures.push(`юнит-тесты не прошли: ${(unit.stdout || unit.stderr || "").slice(-300)}`);
    }
  }
  return failures;
}

export async function runSelfEdit(task) {
  const chatId = task.chat_id;
  const branch = `self-edit/task-${task.id}`;

  // 0) Рабочее дерево должно быть чистым — иначе не рискуем чужими правками.
  const dirty = git(["status", "--porcelain"]).stdout?.trim();
  if (dirty) {
    updateTask(task.id, { status: "failed", error: "рабочее дерево Тимту не чистое" });
    await sendText(chatId, `⚠️ Не могу править себя: в C:/timtu есть незакоммиченные изменения. Закоммить или откати их и повтори.`, { replyTo: task.message_id });
    return;
  }

  updateTask(task.id, { status: "running", workspace: CONFIG.selfDir });
  activity("самоправка", `#${task.id}: ветка ${branch}`, { taskId: task.id });
  count("self_edit:start");
  const statusMessageId = await sendText(chatId, `🔧 Работаю над собой (#${task.id}) в ветке ${branch}. Изменения покажу на подтверждение.`, { replyTo: task.message_id, silent: true });
  updateTask(task.id, { status_message_id: statusMessageId });

  // 1) Ветка от master.
  git(["checkout", "-q", "-B", branch]);

  const abort = new AbortController();
  try {
    // 2) Codex правит себя. Полный доступ, cwd = сам Тимту.
    const prompt = `${buildTaskPrompt(task)}

ТЫ ПРАВИШЬ СВОЙ СОБСТВЕННЫЙ КОД. Рабочий каталог — исходники Тимту (${CONFIG.selfDir}).
У ТЕБЯ ПОЛНЫЙ ДОСТУП НА ЗАПИСЬ в этот каталог (sandbox danger-full-access, ветка изолирована). Правь файлы НАПРЯМУЮ. Если что-то не получается — это НИКОГДА не «нет прав» и не «только для чтения»; ищи настоящую причину (синтаксис, путь, логика) и чини, а не сообщай о правах.
ЖЁСТКИЕ ГРАНИЦЫ:
- Меняй только src/, test/, docs/, ARCHITECTURE.md, README.md. НИКОГДА не трогай: node_modules/, data/, .git/, config.local.json, projects/.
- Сохраняй архитектуру: ESM, node:sqlite, стиль соседнего кода. Не ломай существующие модули.
- После правок код ДОЛЖЕН проходить: node --check каждого файла и node test/unit.mjs. Прогони их сам и убедись.
- Не ослабляй предохранители (policy.js, gate.js) без явной причины в задаче — если менять их необходимо, честно опиши это в summary.
- Если ДОБАВИЛ новый модуль в src/ — впиши его строкой в SELF_MAP.md (быстрый указатель + подсистема), иначе тест test/selfmap.mjs покраснеет.
files в сдаче оставь пустым — доставка не нужна, важен сам код.`;
    const outcome = await runCodexTask({
      prompt, cwd: CONFIG.selfDir, model: task.model, effort: task.effort,
      sandbox: "danger-full-access", onProgress: (p) => activity("самоправка", p.text, { taskId: task.id }),
      signal: abort.signal, maxItems: 200,
    });

    // 3) Проверки на рабочем дереве.
    activity("самоправка", "прогоняю проверки", { taskId: task.id });
    const failures = runChecks();
    const diffStat = git(["diff", "--stat"]).stdout?.trim() || "(нет изменений)";
    const changedFiles = git(["diff", "--name-only"]).stdout?.trim().split("\n").filter(Boolean);

    if (failures.length || !changedFiles.length) {
      git(["checkout", "-q", "--", "."]);
      git(["clean", "-fdq"]);
      git(["checkout", "-q", "master"]);
      git(["branch", "-D", branch]);
      updateTask(task.id, { status: "failed", error: failures.join("; ") || "изменений нет" });
      count("self_edit:checks_failed");
      await sendText(chatId, `❌ Самоправка #${task.id} отклонена автоматически:\n${failures.join("\n") || "codex ничего не изменил"}\n\nОткатил, master не тронут.`, { replyTo: task.message_id });
      return;
    }

    // 4) Approval владельца — ОБЯЗАТЕЛЕН. С предупреждением про предохранители.
    const touchesGuard = changedFiles.filter((f) => GUARD_FILES.some((g) => f.endsWith(g)));
    const guardWarn = touchesGuard.length
      ? `\n\n⚠️ ВНИМАНИЕ: затронуты файлы предохранителей (${touchesGuard.join(", ")}) — это может изменить правила безопасности. Проверь особенно внимательно.`
      : "";
    // 4а) Вторая пара глаз: независимое ревью диффа другой моделью ДО показа владельцу.
    let reviewLine = "";
    try {
      activity("самоправка", "независимое ревью диффа вторым мозгом", { taskId: task.id });
      const fullDiff = git(["diff"]).stdout || "";
      const rv = await reviewSelfEdit(task, fullDiff);
      reviewLine = rv.verdict === "risky"
        ? `\n\n🧠 Ревью (${rv._by}): ⚠️ РИСКИ:\n${(rv.risks || []).map((r) => `— ${r}`).join("\n")}`
        : `\n\n🧠 Ревью (${rv._by}): выглядит безопасно.`;
      count(`self_edit:review_${rv.verdict}`);
    } catch { reviewLine = "\n\n🧠 Ревью вторым мозгом недоступно — смотри дифф сам внимательнее."; }
    const apvId = createApproval({
      taskId: task.id, risk: "critical", reason: "self_edit",
      summary: `${task.title}\n${diffStat}`, context: { branch, changedFiles },
    });
    updateTask(task.id, { status: "awaiting_approval" });
    activity("самоправка", "жду подтверждения владельца", { taskId: task.id });
    const msg = `🔧 Задача #${task.id}: я подготовил правку самого себя.\n\n${outcome.submission.summary || ""}\n\nИзменения:\n${diffStat}${guardWarn}${reviewLine}\n\nВлить в себя и перезапуститься? Только с твоего подтверждения.`;
    await sendText(chatId, msg, { replyTo: task.message_id, keyboard: approvalKeyboard(apvId) });
    logTurn(chatId, "timtu", `[самоправка #${task.id}] ${outcome.submission.summary || ""}\n${diffStat}`, task.id);

    const status = await waitForApproval(apvId);
    if (status !== "approved") {
      git(["checkout", "-q", "--", "."]);
      git(["clean", "-fdq"]);
      git(["checkout", "-q", "master"]);
      git(["branch", "-D", branch]);
      updateTask(task.id, { status: "cancelled", error: "самоправка отклонена владельцем" });
      count("self_edit:rejected");
      await sendText(chatId, `🚫 Самоправка #${task.id} отклонена. Откатил, ничего не изменилось.`, { replyTo: task.message_id });
      return;
    }

    // 5) Коммит в ветке → merge в master (ff).
    git(["add", "-A"]);
    git(["commit", "-q", "-m", `[self-edit #${task.id}] ${task.title}\n\n${(outcome.submission.summary || "").slice(0, 500)}`]);
    const headBefore = git(["rev-parse", "HEAD"]).stdout?.trim();
    git(["checkout", "-q", "master"]);
    const merge = git(["merge", "--ff-only", branch]);
    if (merge.status !== 0) {
      git(["checkout", "-q", "master"]);
      updateTask(task.id, { status: "failed", error: "merge не удался" });
      await sendText(chatId, `❌ Не смог влить #${task.id} в master (${(merge.stderr || "").slice(0, 200)}). master не тронут.`, { replyTo: task.message_id });
      return;
    }
    git(["branch", "-D", branch]);
    // Метка последнего self-edit для отката супервизором.
    db.prepare("INSERT INTO meta(key,value) VALUES('last_self_edit_commit',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(headBefore);
    db.prepare("INSERT INTO meta(key,value) VALUES('self_edit_pending_health',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(task.id));
    updateTask(task.id, { status: "succeeded", session_id: outcome.sessionId, result_summary: (outcome.submission.summary || "").slice(0, 2000) });
    recordEvent(task.id, "self_edit_merged", { commit: headBefore, files: changedFiles });
    count("self_edit:merged");

    await sendText(chatId, `✅ Влил правку #${task.id} в себя. Перезапускаюсь, чтобы изменения вступили в силу.\n(Если я запущен без supervisor — запусти start.ps1 заново.)`, { replyTo: task.message_id });
    logTurn(chatId, "timtu", `[самоправка #${task.id}] влита и активируется рестартом`, task.id);

    // 6) Рестарт: exit 42 — сигнал супервизору перезапустить с новым кодом.
    setTimeout(() => process.exit(42), 1500);
  } catch (error) {
    // Любая ошибка — вернуть master нетронутым.
    try { git(["checkout", "-q", "--", "."]); git(["clean", "-fdq"]); git(["checkout", "-q", "master"]); git(["branch", "-D", branch]); } catch {}
    updateTask(task.id, { status: "failed", error: String(error.message).slice(0, 500) });
    count("self_edit:error");
    await sendText(chatId, `❌ Самоправка #${task.id} сорвалась: ${error.message}. Откатил, master цел.`, { replyTo: task.message_id }).catch(() => {});
  }
}
