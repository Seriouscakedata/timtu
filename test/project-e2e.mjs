// E2E: задача с проектом пишет в ПОСТОЯННЫЙ projects/<slug>/, и вторая задача
// над тем же проектом продолжает его (тот же каталог, файлы видны).
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu/data-proje2e";
process.env.TIMTU_PROJECTS_DIR = "C:/timtu/data-proje2e/projects";
import fs from "node:fs";
import path from "node:path";
const { createTask, startTask, getTask } = await import("../src/timtu.js");
const { metaSet, db } = await import("../src/lib/db.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// Задача 1: создать проект
const t1 = createTask({ text: "Создай файл site.html — простая заглушка сайта с заголовком «Кофейня»", chatId: "9", messageId: 1, updateId: null, title: "сайт кофейни", tier: "default", project: "кофейня" });
console.log("Задача 1 запущена (проект «кофейня»)...");
await startTask(t1.id);
const f1 = getTask(t1.id);
const proj = db.prepare("SELECT * FROM projects WHERE slug='кофейня' OR title='кофейня'").get();
console.log(`  #${t1.id} → ${f1.status} | workspace: ${f1.workspace}`);
console.log(`  каталог проекта: ${proj?.path}`);
console.log(`  файлы: ${fs.existsSync(proj.path) ? fs.readdirSync(proj.path).filter(f => !f.startsWith(".")).join(", ") : "нет"}`);

// Задача 2: продолжить тот же проект
const t2 = createTask({ text: "В том же проекте добавь файл style.css с тёмной темой для site.html", chatId: "9", messageId: 2, updateId: null, title: "стили кофейни", tier: "default", project: proj.slug });
console.log("\nЗадача 2 запущена (тот же проект)...");
await startTask(t2.id);
const f2 = getTask(t2.id);
console.log(`  #${t2.id} → ${f2.status} | workspace: ${f2.workspace}`);
console.log(`  тот же каталог: ${f2.workspace === f1.workspace}`);
console.log(`  файлы проекта теперь: ${fs.readdirSync(proj.path).filter(f => !f.startsWith(".")).join(", ")}`);
process.exit(0);
