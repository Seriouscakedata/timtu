// Регрессия правок scope-safety: изоляция codex-home, карта-себя в промпте, поля about_self.
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/scope-safety/data-scopetest";
process.env.TIMTU_MEMORY_DIR = process.env.TIMTU_DATA_DIR + "/memory";
process.env.TIMTU_CORE_DIR = process.env.TIMTU_DATA_DIR + "/core";
process.env.TIMTU_WORKSPACE_DIR = process.env.TIMTU_DATA_DIR + "/ws";
process.env.TIMTU_CODEX_HOME = process.env.TIMTU_DATA_DIR + "/.codex-home";
process.env.TIMTU_EMBEDDINGS = "0";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";

const { ensureCodexHome } = await import("../src/lib/config.js");
const { buildTaskPrompt } = await import("../src/prompts.js");

// 1) Изолированный codex-home: чистый config без чужих MCP, AGENTS.md запрещает индексацию, auth скопирован.
const home = ensureCodexHome();
const cfg = fs.readFileSync(path.join(home, "config.toml"), "utf8");
// Игнорируем строки-комментарии (в них слово mcp_servers встречается в пояснении).
const cfgActive = cfg.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
assert(!/mcp_servers|codebase-memory/i.test(cfgActive), "config.toml НЕ должен реально объявлять mcp_servers/codebase-memory");
const agents = fs.readFileSync(path.join(home, "AGENTS.md"), "utf8");
assert(/НЕ индексируй/i.test(agents), "AGENTS.md должен запрещать индексацию");
assert(fs.existsSync(path.join(home, "auth.json")), "auth.json должен быть скопирован (подписка)");
console.log("[1] изоляция codex-home: OK");

// 2) Карта-себя вставляется в промпт только для задач про себя.
const selfPrompt = buildTaskPrompt({ prompt: "разберись в памяти", about_self: 1, self_focus: "память/нейроны" });
assert(/ТЫ РАБОТАЕШЬ С САМИМ ТИМТУ/.test(selfPrompt), "нет блока работы над собой");
assert(/НЕ индексируй весь репозиторий/.test(selfPrompt), "нет запрета на индексацию корня");
assert(/ФОКУС ЗАДАЧИ: память\/нейроны/.test(selfPrompt), "нет строки фокуса");
assert(/src\/lib\/memory\//.test(selfPrompt), "нет карты (память)");
const plainPrompt = buildTaskPrompt({ prompt: "сделай сайт-визитку" });
assert(!/ТЫ РАБОТАЕШЬ С САМИМ ТИМТУ/.test(plainPrompt), "обычная задача не должна тянуть карту");
console.log("[2] карта-себя в промпте: OK");

// 3) createTask сохраняет about_self/self_focus в БД.
const { createTask: ct, getTask } = await import("../src/timtu.js");
const t = ct({ text: "разберись в нейронах", chatId: "9", messageId: 991, updateId: null, aboutSelf: true, selfFocus: "память/нейроны" });
assert(t && t.about_self === 1, "about_self не сохранён");
assert(t.self_focus === "память/нейроны", "self_focus не сохранён");
const back = getTask(t.id);
assert(back.about_self === 1 && back.self_focus === "память/нейроны", "поля не читаются обратно");
console.log("[3] createTask about_self/self_focus: OK");

console.log("SCOPE-SAFETY OK");
process.exit(0);
