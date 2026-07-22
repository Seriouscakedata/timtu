// Телеметрия Тимту — порт паттернов lib/telemetry.js ТИМа:
// activity-лента (кольцевой буфер), pulse-хартбиты компонентов, счётчики.
// Долговременные события живут в SQLite (events); здесь — живое «сейчас».
import os from "node:os";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { db } from "./db.js";
import { CONFIG, resolveCodexExe } from "./config.js";

/** Текущая версия кода на диске (git). Кэшируется на процесс — код не меняется под работающим процессом. */
let cachedCommit = null;
export function codeVersion() {
  if (cachedCommit == null) {
    const r = spawnSync("git", ["-C", CONFIG.selfDir, "rev-parse", "--short", "HEAD"], { encoding: "utf8", windowsHide: true });
    cachedCommit = r.status === 0 ? r.stdout.trim() : "unknown";
  }
  return cachedCommit;
}

const STARTED_AT = Date.now();
const ACTIVITY_MAX = 300;
const activityFeed = []; // {at, phase, text, taskId}
const pulses = new Map(); // component -> ts
const counters = new Map(); // name -> n
let currentActivity = { phase: "idle", text: "жду задач", at: new Date().toISOString() };

/** Что Тимту делает прямо сейчас + строка в ленту. */
export function activity(phase, text, { taskId = null } = {}) {
  const entry = { at: new Date().toISOString(), phase, text: String(text).slice(0, 300), taskId };
  currentActivity = entry;
  activityFeed.push(entry);
  if (activityFeed.length > ACTIVITY_MAX) activityFeed.shift();
}

export function idle(text = "жду задач") {
  currentActivity = { at: new Date().toISOString(), phase: "idle", text, taskId: null };
}

/** Хартбит компонента (telegram-poll, queue, engine:codex...). */
export function pulse(component) {
  pulses.set(component, Date.now());
}

export function count(name, n = 1) {
  counters.set(name, (counters.get(name) || 0) + n);
}

export function readActivity(limit = 100) {
  return activityFeed.slice(-limit).reverse();
}

export function readStatus(running = new Map()) {
  const tasksByStatus = Object.fromEntries(
    db.prepare("SELECT status, COUNT(*) AS n FROM tasks GROUP BY status").all().map((r) => [r.status, r.n]));
  const runningRows = db.prepare(
    "SELECT id, title, engine, model, effort, tier, created_at, started_at, tokens_total FROM tasks WHERE status = 'running' ORDER BY id").all();
  return {
    now: new Date().toISOString(),
    startedAt: new Date(STARTED_AT).toISOString(),
    uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
    current: currentActivity,
    running: runningRows,
    runningCount: running.size,
    maxConcurrent: CONFIG.maxConcurrentTasks,
    tasksByStatus,
    pendingApprovals: db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get().n,
    proposedGuesses: (() => { try { return db.prepare("SELECT COUNT(*) AS n FROM neurons WHERE status = 'proposed'").get().n; } catch { return 0; } })(),
    pulses: Object.fromEntries([...pulses].map(([k, ts]) => [k, { ageSec: Math.round((Date.now() - ts) / 1000) }])),
    counters: Object.fromEntries(counters),
  };
}

export function systemHealth() {
  let codexExe = null;
  try { codexExe = resolveCodexExe(); } catch {}
  const memory = process.memoryUsage();
  return {
    pid: process.pid,
    version: codeVersion(),
    node: process.version,
    platform: `${os.platform()} ${os.release()}`,
    rssMb: Math.round(memory.rss / 1048576),
    heapMb: Math.round(memory.heapUsed / 1048576),
    dataDir: CONFIG.dataDir,
    workspaceDir: CONFIG.workspaceDir,
    codexExe,
    fakeTg: process.env.TIMTU_FAKE_TG === "1",
    dbSizeMb: (() => { try { return Math.round(fs.statSync(`${CONFIG.dataDir}/timtu.sqlite`).size / 1048576 * 10) / 10; } catch { return null; } })(),
  };
}
