// Регрессия чистки router-workspace: sweepRouterWorkspace удаляет только старые
// подкаталоги (сироты от упавших codexStructured), свежие — не трогает.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-routerws");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_FAKE_TG = "1";
import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(DATA, { recursive: true });

const { sweepRouterWorkspace } = await import("../src/engines/codex.js");

const root = path.join(DATA, "router-workspace");
const oldDir = path.join(root, "old12345");
const freshDir = path.join(root, "fresh678");
fs.mkdirSync(oldDir, { recursive: true });
fs.mkdirSync(freshDir, { recursive: true });
fs.writeFileSync(path.join(oldDir, ".timtu-last.json"), "{}");
fs.writeFileSync(path.join(freshDir, ".timtu-last.json"), "{}");
// файл в корне router-workspace (не каталог) — sweep обязан игнорировать
fs.writeFileSync(path.join(root, "stray.txt"), "x");
// состарить сироту: mtime на 7 часов назад (порог по умолчанию 6ч)
const past = new Date(Date.now() - 7 * 3600_000);
fs.utimesSync(oldDir, past, past);

const removed = sweepRouterWorkspace();
assert.strictEqual(removed, 1, `удалён ровно 1 старый каталог (получили ${removed})`);
assert(!fs.existsSync(oldDir), "сирота старше порога удалена");
assert(fs.existsSync(freshDir), "свежий каталог (возможный параллельный вызов) не тронут");
assert(fs.existsSync(path.join(root, "stray.txt")), "файлы в корне не тронуты");
console.log("[1] sweep: старое удалено, свежее и файлы целы: OK");

// повторный проход по пустому/отсутствующему корню не падает
assert.strictEqual(sweepRouterWorkspace(), 0, "повторный проход — 0 удалений");
fs.rmSync(root, { recursive: true, force: true });
assert.strictEqual(sweepRouterWorkspace(), 0, "отсутствующий корень — не ошибка");
console.log("[2] идемпотентность и отсутствующий корень: OK");

// кастомный порог: каталог возрастом 1 мин при пороге 30с удаляется → порог реально применяется
fs.mkdirSync(freshDir, { recursive: true });
const minuteAgo = new Date(Date.now() - 60_000);
fs.utimesSync(freshDir, minuteAgo, minuteAgo);
assert.strictEqual(sweepRouterWorkspace({ maxAgeMs: 30_000 }), 1, "порог maxAgeMs применяется");
console.log("[3] кастомный порог: OK");

try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {} // Windows/AV может держать хэндл — приберёт следующий запуск (rm в начале)
console.log("ROUTER-WORKSPACE OK");
process.exit(0);
