// Регрессия выжимки беседы: кэш, троттлинг, подмешивание (детерминированно) + живая генерация.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-digest");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_CODEX_HOME = path.join(DATA, ".codex-home");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { db, metaSet } = await import("../src/lib/db.js");
const { logTurn, dialogueDigestBlock, maybeUpdateDialogueDigest } = await import("../src/lib/dialogue.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");

// 1) Короткая беседа (<13 реплик): выжимка не делается, блок пуст.
for (let i = 0; i < 6; i += 1) { logTurn("9", "owner", `сообщение ${i}`); logTurn("9", "timtu", `ответ ${i}`); }
let r = await maybeUpdateDialogueDigest("9");
// 12 реплик = ровно RAW_KEEP → mid пуст → short
assert(r.skipped, "короткая беседа — пересчёт не запускался (" + JSON.stringify(r) + ")");
assert.equal(dialogueDigestBlock("9"), "", "блок пуст для короткой беседы");
console.log("[1] короткая беседа — без выжимки: OK");

// 2) Кэш подмешивается мгновенно (сеем вручную) + троттлинг по last_id.
const maxId = db.prepare("SELECT MAX(id) m FROM dialogue WHERE chat_id='9'").get().m;
db.prepare("INSERT INTO dialogue_digest(chat_id, mid_text, old_text, last_id) VALUES('9','Владелец делает лампу-котика; решили порт 8455','Обсуждали переезд и рыбалку',?)").run(maxId);
const block = dialogueDigestBlock("9");
assert(/РАНЕЕ В БЕСЕДЕ/.test(block) && /лампу-котика/.test(block) && /рыбалку/.test(block), "кэш подмешан с обоими фрагментами");
r = await maybeUpdateDialogueDigest("9");
assert.equal(r.skipped, "recent", "троттлинг: мало новых реплик — пересчёта нет");
console.log("[2] кэш + троттлинг: OK");

// 3) ЖИВАЯ генерация: длинная беседа с фактами в «старой» зоне → факты в выжимке.
db.prepare("DELETE FROM dialogue_digest WHERE chat_id='9'").run();
db.prepare("DELETE FROM dialogue WHERE chat_id='9'").run();
// старая зона: важные факты (уйдут в реплики 13+)
logTurn("9", "owner", "запомни: проект лампы-котика называется «Мурлампа», бюджет прототипа 30 тысяч рублей");
logTurn("9", "timtu", "Принял: «Мурлампа», бюджет прототипа 30 тысяч.");
logTurn("9", "owner", "файл со схемой лежит в C:/lampa/schema.pdf");
logTurn("9", "timtu", "Запомнил путь к схеме.");
for (let i = 0; i < 12; i += 1) { logTurn("9", "owner", `обычная болтовня номер ${i} про погоду`); logTurn("9", "timtu", `угу ${i}`); }
console.log("   генерирую выжимку (реальная light-модель)...");
r = await maybeUpdateDialogueDigest("9");
assert(r.updated, "выжимка пересчитана");
assert(r.midChars <= 1200, "лимит ≤1000 (буфер 1200) соблюдён: " + r.midChars);
const live = dialogueDigestBlock("9");
console.log("   выжимка:", live.replace(/\s+/g, " ").slice(0, 180));
assert(/Мурлампа|лампа|лампы/i.test(live), "ключевой факт (Мурлампа) сохранён в выжимке");
assert(/30\s?тыс|30 000|бюджет/i.test(live) || /schema\.pdf/.test(live), "конкретика (бюджет или путь) сохранена");
console.log("[3] живая генерация выжимки с фактами: OK");

// 4) Повторный вызов сразу — троттлинг.
r = await maybeUpdateDialogueDigest("9");
assert.equal(r.skipped, "recent", "сразу после пересчёта — skip");
console.log("[4] повторный троттлинг: OK");

console.log("DIGEST OK");
process.exit(0);
