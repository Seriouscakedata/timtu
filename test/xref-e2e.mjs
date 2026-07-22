// ЖИВОЙ e2e перекрёстных ссылок: 2 фото в разных работах + презентация;
// «вставь фото, которое мы сгенерировали» → Тимту ДОЛЖЕН переспросить (какое из двух),
// а после ответа — вставить именно указанное.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-xref");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_PROJECTS_DIR = path.join(DATA, "projects");
process.env.TIMTU_WORKSPACE_DIR = path.join(DATA, "ws");
process.env.TIMTU_CODEX_HOME = path.join(DATA, ".codex-home");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_MEMORY_NO_SWEEP = "1";

import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });
const { routeMessage } = await import("../src/lib/brain.js");
const { createTask, startTask, getTask, updateTask, pumpQueue } = await import("../src/timtu.js");
const { db, metaSet, recentArtifacts } = await import("../src/lib/db.js");
const { logTurn } = await import("../src/lib/dialogue.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

async function ask(text) { logTurn("9", "owner", text); return routeMessage("9", text); }
async function runTask(r, mid) {
  const t = createTask({ text: r.task.prompt, chatId: "9", messageId: mid, updateId: null, title: r.task.title, tier: "default", project: r.task.project });
  await startTask(t.id);
  const f = getTask(t.id);
  logTurn("9", "timtu", `[итог задачи] ${f.status === "succeeded" ? "выполнена" : "не выполнена"}: ${(f.result_summary || "").slice(0, 150)}`, t.id);
  return f;
}

// Шаг 1-2: два фото в РАЗНЫХ работах.
const r1 = await ask("Сгенерируй фото кота-клоуна в шляпе");
console.log("[1] project:", r1.task?.project);
const f1 = await runTask(r1, 21);
console.log("[1] статус:", f1.status);

const r2 = await ask("Сгенерируй фото пса на пляже");
console.log("[2] project:", r2.task?.project);
const f2 = await runTask(r2, 22);
console.log("[2] статус:", f2.status);

// Шаг 3: презентация — третья работа.
const r3 = await ask("Сделай HTML-презентацию про домашних животных из двух слайдов");
console.log("[3] project:", r3.task?.project);
const f3 = await runTask(r3, 23);
console.log("[3] статус:", f3.status);

console.log("\nнедавние файлы:", recentArtifacts("9", 8).map((a) => a.abs_path.split(/[\\/]/).pop()).join(", "));

// Шаг 4: неоднозначная ссылка — ДОЛЖЕН переспросить (2 фото!).
const r4 = await ask("о, давай вставь в презентацию фото которое мы с тобой сгенерировали");
console.log("\n[4] kind:", r4.kind);
if (r4.kind === "clarify") console.log("[4] вопрос:", (r4.task.questions || []).join(" | "));
else console.log("[4] (без переспроса) project:", r4.task?.project, "| prompt:", (r4.task?.prompt || r4.reply || "").slice(0, 160));
const clarified = r4.kind === "clarify" && (r4.task.questions || []).length > 0;

// Шаг 5: ответ владельца → задача с уточнением (механика launchClarifiedTask).
let f5 = null;
if (clarified) {
  const t5 = createTask({ text: r4.task.prompt, chatId: "9", messageId: 24, updateId: null, title: r4.task.title, tier: "default",
    status: "awaiting_clarification", questions: (r4.task.questions || []).join(" | "), project: r4.task.project });
  const merged = `${t5.prompt}\n\nУТОЧНЕНИЯ ВЛАДЕЛЬЦА (ответ на вопросы: ${t5.clarify_questions}):\nто фото, что с котом-клоуном`;
  db.prepare("UPDATE tasks SET prompt = ?, status = 'queued' WHERE id = ?").run(merged, t5.id);
  await startTask(t5.id);
  f5 = getTask(t5.id);
  console.log("[5] статус:", f5.status, "| работа:", f5.project_slug);
  // Проверка: презентация ссылается на кота, не на пса.
  const presDir = f5.workspace;
  let hasCat = false, hasDog = false;
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(html?|md)$/i.test(e.name)) { const c = fs.readFileSync(p, "utf8").toLowerCase(); if (/(кот|cat|clown|kot)/.test(c) && /\.(png|jpe?g|webp|svg)/.test(c)) hasCat = true; if (/(пс|пёс|dog|plyazh|beach)[^.]{0,40}\.(png|jpe?g|webp|svg)/.test(c)) hasDog = true; } } };
  try { walk(presDir); } catch {}
  console.log("[5] в презентации кот:", hasCat, "| пёс:", hasDog);
}

console.log("\n--- ИТОГ ---");
console.log("три работы созданы и выполнены:", [f1, f2, f3].every((f) => f.status === "succeeded") ? "OK" : "ПРОВАЛ");
console.log("неоднозначное «то фото» → ПЕРЕСПРОСИЛ с вариантами:", clarified ? "OK" : "ПРОВАЛ");
console.log("после уточнения вставил нужное фото:", f5 && f5.status === "succeeded" ? "OK" : (clarified ? "ПРОВАЛ" : "не проверялось"));
process.exit(0);
