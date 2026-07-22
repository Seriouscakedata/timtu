// Регрессия второго мозга: выбор с фолбэком, контекст-пакет, схемы, брейншторм-флаг.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-brains");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { metaSet } = await import("../src/lib/db.js");
const { CONFIG } = await import("../src/lib/config.js");
const { pickSecondBrain, buildRepairContext } = await import("../src/lib/brains.js");
const { writeNote } = await import("../src/lib/memory/store.js");
const { ensureProject } = await import("../src/lib/projects.js");
const { ROUTER_SCHEMA } = await import("../src/prompts.js");
const { logTurn } = await import("../src/lib/dialogue.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// 1) Выбор мозга: Claude доступен → максимальная модель; нет → codex deep (фолбэк владельца).
assert.equal(CONFIG.models.secondBrain.model, "claude-fable-5", "по умолчанию — максимальная модель");
let b = pickSecondBrain(true);
assert.equal(b.engine, "claude"); assert.equal(b.model, "claude-fable-5");
b = pickSecondBrain(false);
assert.equal(b.engine, "codex", "клод лёг → кодекс");
assert.equal(b.model, CONFIG.models.deep.model, "фолбэк — deep-модель (сол)");
console.log("[1] выбор мозга с фолбэком: OK");

// 2) Контекст-пакет доктора/аудитора: задача+проект+вехи+решения+диалог+ошибка (требование владельца).
ensureProject({ slug: "bigapp", title: "Большое приложение" });
writeNote({ id: "project.global.work-bigapp", kind: "project", title: "Работа: Большое приложение", summary: "Веб-приложение учёта", text: "т", status: "active", authority: "verified_result",
  milestones: [{ title: "Каркас готов", source_event: "e1:stage" }, { title: "API подключён", source_event: "e2:stage" }] });
writeNote({ kind: "decision", title: "Состояние храним в SQLite", summary: "Решено хранить состояние в SQLite, не в JSON-файлах", text: "т", status: "active", authority: "verified_result" });
logTurn("9", "owner", "почини сборку большого приложения");
const ws = path.join(DATA, "bigapp"); fs.mkdirSync(ws, { recursive: true });
fs.writeFileSync(path.join(ws, "AGENTS.md"), "# Карта\n- src/index.js — вход\n- Проверка: npm test");
const ctx = await buildRepairContext(
  { id: 77, title: "Починить сборку", prompt: "падает npm test в большом приложении", tier: "deep", project_slug: "bigapp", chat_id: "9", workspace: ws, needs_grill: 0 },
  { errorText: "TypeError: cannot read properties of undefined" });
assert(/ЗАДАЧА #77/.test(ctx), "задача в пакете");
assert(/ПРОЕКТ «Большое приложение»/.test(ctx), "проект в пакете");
assert(/Каркас готов → API подключён/.test(ctx), "вехи в пакете");
assert(/КАРТА ПРОЕКТА/.test(ctx) && /npm test/.test(ctx), "карта в пакете");
assert(/SQLite/.test(ctx), "решение из памяти в пакете");
assert(/НЕДАВНИЙ ДИАЛОГ/.test(ctx) && /почини сборку/.test(ctx), "диалог в пакете");
assert(/ЧТО ПОШЛО НЕ ТАК/.test(ctx) && /TypeError/.test(ctx), "ошибка в пакете");
console.log("[2] контекст-пакет (задача+проект+вехи+карта+решения+диалог+ошибка): OK");

// 3) Роутер: флаг brainstorm в схеме (strict).
assert(ROUTER_SCHEMA.properties.brainstorm && ROUTER_SCHEMA.required.includes("brainstorm"), "brainstorm в схеме роутера");
console.log("[3] флаг брейншторма в роутере: OK");

console.log("BRAINS OK");
process.exit(0);
