// Регрессия дуо-исследования (детерминированная, без LLM): схема роутера,
// колонка research, ярусный потолок 400, бриф-контракт в промпте задачи.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-duoresearch");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_FAKE_TG = "1";
import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(DATA, { recursive: true });

const { ROUTER_SCHEMA, buildTaskPrompt, buildRouterPrompt } = await import("../src/prompts.js");
const { CONFIG } = await import("../src/lib/config.js");
const { db } = await import("../src/lib/db.js");

// [1] Схема роутера: research есть и обязателен (strict-схема требует все поля).
assert(ROUTER_SCHEMA.properties.research?.type === "boolean", "поле research в схеме");
assert(ROUTER_SCHEMA.required.includes("research"), "research в required (strict)");
assert(buildRouterPrompt({ text: "x", history: "", pendingClarifications: [], activeTasks: [], projects: [], memoryHint: "" }).includes("research:"), "подсказка research в промпте роутера");
console.log("[1] схема роутера: OK");

// [2] Колонка tasks.research существует (миграция).
const cols = db.prepare("PRAGMA table_info(tasks)").all().map((c) => c.name);
assert(cols.includes("research"), "колонка research в tasks");
console.log("[2] миграция БД: OK");

// [3] Потолок шагов: deep = 400 по умолчанию.
assert.strictEqual(CONFIG.deepTaskItems, 400, `deepTaskItems=400 (получили ${CONFIG.deepTaskItems})`);
assert.strictEqual(CONFIG.maxTaskItems, 120, "обычный потолок не тронут");
console.log("[3] потолок 400 для deep: OK");

// [4] Промпт research-задачи: контракт брифа (сдай бриф, не исследуй сам) + режим интервью.
const rp = buildTaskPrompt({ prompt: "Исследуй рынок роботов-пылесосов", title: "Исследование", research: 1, needs_grill: 1, grill_rounds: 0 });
assert(rp.includes("ПОДГОТОВКА ИССЛЕДОВАНИЯ"), "бриф-контракт в промпте");
assert(rp.includes("САМ НЕ ИССЛЕДУЙ"), "запрет самостоятельного исследования на фазе брифа");
assert(rp.includes("РЕЖИМ ИНТЕРВЬЮ"), "гриль включён для research");
const np = buildTaskPrompt({ prompt: "Сделай лендинг", title: "Лендинг", research: 0, needs_grill: 0 });
assert(!np.includes("ПОДГОТОВКА ИССЛЕДОВАНИЯ"), "обычная задача без бриф-контракта");
console.log("[4] бриф-контракт: OK");

// [5] Схема сдачи: evidence_file у кандидатов памяти (нейрон-исследование ссылается на отчёт).
const { SUBMISSION_SCHEMA, buildGrillContinuation } = await import("../src/prompts.js");
const cand = SUBMISSION_SCHEMA.properties.memory_candidates.items;
assert(cand.properties.evidence_file?.type === "string", "evidence_file в схеме кандидата");
assert(cand.required.includes("evidence_file"), "evidence_file обязателен (strict)");
console.log("[5] evidence_file в схеме сдачи: OK");

// [6] Гриль-продолжение research-задачи требует БРИФ, а не файлы (последняя инструкция сильнее).
const gc = buildGrillContinuation({ research: 1, needs_grill: 1, grill_rounds: 2 }, "ответ владельца");
assert(gc.includes("БРИФ") && gc.includes("САМ НЕ ИССЛЕДУЙ"), "финал интервью research — бриф");
const gcNorm = buildGrillContinuation({ research: 0, needs_grill: 1, grill_rounds: 2 }, "ответ");
assert(gcNorm.includes("files в out/") && !gcNorm.includes("БРИФ"), "обычный гриль строит файлы");
console.log("[6] гриль-финал research: OK");

try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
console.log("DUO-RESEARCH OK");
process.exit(0);
