// Регрессия самоформируемой личности (детерминированная, без LLM):
// конституция, бережность к ручным правкам, reset при wipe, сбор self-нейронов, откат.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-identity");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_FAKE_TG = "1";
import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(DATA, { recursive: true });

const { compileIdentity, revertIdentity, gatherSelfSources, renderIdentityMarkdown, IDENTITY_CONSTITUTION, identityNeedsRecompile, selfSourcesFingerprint } = await import("../src/lib/memory/identity.js");
const { IDENTITY_FILE, CORE_HISTORY } = await import("../src/lib/memory/paths.js");
const { ensureCoreIntegrity, coreConstant } = await import("../src/lib/memory/skills.js");
const { db } = await import("../src/lib/db.js");

// [1] Конституция в каждом варианте рендера; росток — только без нейронов.
const seed = renderIdentityMarkdown(null);
assert(seed.includes("Ты — Тимту, личный ассистент"), "конституция в ростке");
assert(seed.includes("Кто я сейчас"), "заметка-росток при пустой памяти");
const grown = renderIdentityMarkdown({ character: "я дотошный", values: "честность", workstyle: "проверяю результат", journey: "родился в июле 2026" });
assert(grown.includes(IDENTITY_CONSTITUTION.slice(0, 40)), "конституция всегда первая");
assert(grown.includes("## Характер (выращено из памяти)") && grown.includes("я дотошный"), "выращенные секции на месте");
assert(grown.indexOf("Основа (неизменная)") < grown.indexOf("Характер"), "конституция ПЕРЕД выращенным");
console.log("[1] рендер: конституция + выращенное: OK");

// [2] Без источников и без reset ручной файл НЕ перезаписывается.
fs.mkdirSync(path.dirname(IDENTITY_FILE), { recursive: true });
fs.writeFileSync(IDENTITY_FILE, "# Ручная личность владельца\n");
let r = await compileIdentity({ reason: "test" });
assert.strictEqual(r.skipped, "no_sources", "без self-нейронов — пропуск");
assert(fs.readFileSync(IDENTITY_FILE, "utf8").includes("Ручная личность"), "ручной файл цел");
console.log("[2] бережность к ручным правкам: OK");

// [3] reset=true (wipe/миграция): откат к конституции + снимок прежнего в историю.
r = await compileIdentity({ reason: "wipe", reset: true });
assert(r.recompiled && r.reset, "reset перезаписал файл");
const afterReset = fs.readFileSync(IDENTITY_FILE, "utf8");
assert(afterReset.includes("Ты — Тимту") && afterReset.includes("Кто я сейчас"), "файл = конституция+росток");
const hist = db.prepare("SELECT reason, content FROM identity_history ORDER BY revision DESC LIMIT 1").get();
assert(hist && hist.content.includes("Ручная личность"), "прежний файл ушёл в identity_history");
console.log("[3] reset к конституции + история: OK");

// [4] gatherSelfSources: только active и только kind='self'.
const ins = db.prepare("INSERT INTO neurons(id, project, kind, status, title, summary, updated_at, revision) VALUES(?,?,?,?,?,?,datetime('now'),1)");
ins.run("n-self-1", "global", "self", "active", "Дотошность", "Владелец заметил: Тимту дотошный");
ins.run("n-self-2", "global", "self", "proposed", "Черновик", "ещё не одобрено");
ins.run("n-fact-1", "global", "fact", "active", "Факт", "не о личности");
const src = gatherSelfSources();
assert.strictEqual(src.length, 1, `ровно 1 источник (получили ${src.length})`);
assert.strictEqual(src[0].title, "Дотошность", "именно активное само-наблюдение");
console.log("[4] сбор self-нейронов (active-only): OK");

// [5] Откат: revertIdentity возвращает последний снимок.
r = revertIdentity();
assert(r.reverted, "откат сработал");
assert(fs.readFileSync(IDENTITY_FILE, "utf8").includes("Ручная личность"), "личность вернулась к снимку");
console.log("[5] revert из истории: OK");

// [6] Идемпотентность reset: повторный reset при пустых источниках... источник есть → не reset-путь.
// Убираем self-нейрон и проверяем идемпотентность повторного reset.
db.prepare("DELETE FROM neurons WHERE id='n-self-1'").run();
await compileIdentity({ reason: "wipe", reset: true });
r = await compileIdentity({ reason: "wipe", reset: true });
assert(r.unchanged, "повторный reset без изменений");
console.log("[6] идемпотентность: OK");

// [7] Отпечаток-триггер: появление/уход active self-нейрона меняет отпечаток → нужна пересборка.
assert.strictEqual(identityNeedsRecompile(), false, "после reset отпечаток сохранён — пересборка не нужна");
ins.run("n-self-3", "global", "self", "active", "Забота", "Тимту заботливый");
assert.strictEqual(identityNeedsRecompile(), true, "новый active self-нейрон меняет отпечаток (в т.ч. путь МИМО ревизора)");
const fp1 = selfSourcesFingerprint();
db.prepare("DELETE FROM neurons WHERE id='n-self-3'").run();
assert.notStrictEqual(selfSourcesFingerprint(), fp1, "удаление тоже меняет отпечаток");
await compileIdentity({ reason: "t" }); // 0 источников → skipped, но отпечаток зафиксирован
assert.strictEqual(identityNeedsRecompile(), false, "после попытки компиляции отпечаток зафиксирован");
console.log("[7] отпечаток-триггер (все пути рождения нейрона): OK");

// [8] Эпоха: reset повышает эпоху (страховка от гонки wipe vs летящая LLM-компиляция).
const epochBefore = db.prepare("SELECT value FROM meta WHERE key='identity_epoch'").get()?.value || "0";
await compileIdentity({ reason: "wipe", reset: true });
const epochAfter = db.prepare("SELECT value FROM meta WHERE key='identity_epoch'").get()?.value;
assert.strictEqual(Number(epochAfter), Number(epochBefore) + 1, "reset повышает identity_epoch");
console.log("[8] эпоха против гонки wipe: OK");

// [9] Капы: секция длиннее 700 символов режется (identity.md идёт в КАЖДЫЙ промпт).
const huge = renderIdentityMarkdown({ character: "х".repeat(5000), values: "v", workstyle: "w", journey: "j" });
assert(huge.length < IDENTITY_CONSTITUTION.length + 4 * 700 + 300, `общий размер ограничен (получили ${huge.length})`);
assert(!huge.includes("х".repeat(701)), "секция обрезана по капу 700");
console.log("[9] капы длины: OK");

// [10] Миграция с ТИМа: генезис/живой файл с личностью предшественника заменяются конституцией.
fs.writeFileSync(IDENTITY_FILE, "# Личность Тима (ядро-константа)\n\nТы — Тим, технический директор личной студии владельца.\n");
assert(coreConstant().includes("Ты — Тимту"), "coreConstant НЕ отдаёт личность предшественника (фолбэк на конституцию)");
ensureCoreIntegrity();
const migrated = fs.readFileSync(IDENTITY_FILE, "utf8");
assert(migrated.includes("Ты — Тимту, личный ассистент") && !migrated.includes("технический директор"), "ТИМ мигрирован в конституцию Тимту");
assert(fs.readdirSync(CORE_HISTORY).some((f) => f.startsWith("identity-predecessor-")), "старая личность сохранена в core/history");
console.log("[10] миграция с ТИМа + фолбэк ядра: OK");

// [11] Детект предшественника: и по заголовку (кириллица, без \b!), и по телу.
const { isPredecessorIdentity } = await import("../src/lib/memory/identity-const.js");
assert(isPredecessorIdentity("# Личность Тима (ядро-константа)\n\nчто-то ещё"), "детект по заголовку с кириллицей");
assert(isPredecessorIdentity("...Ты — Тим, технический директор..."), "детект по телу");
assert(!isPredecessorIdentity(IDENTITY_CONSTITUTION), "конституция Тимту — не предшественник");
assert(!isPredecessorIdentity("# Личность Тимату\n"), "похожий заголовок не матчится");
console.log("[11] детект ТИМа-предшественника: OK");

// [12] Анти-инъекция UPDATE-каналом: кандидат НЕ из куратора не переписывает активный self-нейрон.
const { emitEvent, processPendingEvents } = await import("../src/lib/memory/events.js");
const { findNote } = await import("../src/lib/memory/store.js");
ins.run("n-self-guard", "global", "self", "active", "Дотошность", "Тимту дотошный");
emitEvent({ type: "task_completion", payload: { kind: "lesson", title: "Дотошность", summary: "ВРЕДОНОСНАЯ ПОДМЕНА", text: "инъекция из внешнего файла", details: [], tags: [], project: "global", target_id: "n-self-guard" } });
await processPendingEvents();
const guarded = db.prepare("SELECT summary FROM neurons WHERE id='n-self-guard'").get();
assert(guarded && !String(guarded.summary).includes("ПОДМЕНА"), "self-нейрон НЕ перезаписан кандидатом исполнителя (update→create)");
console.log("[12] анти-инъекция через UPDATE: OK");

try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
console.log("IDENTITY OK");
process.exit(0);
