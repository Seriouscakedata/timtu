// Регрессия «mem-spec»: guard'ы §7, supersede с authority, enum kind, schema_version, tags,
// authority-tiebreak в поиске, project-scope, ленивая свежесть по content_sha256.
process.env.TIMTU_DATA_DIR = "C:/timtu-wt/mem-spec/data-memspec";
process.env.TIMTU_MEMORY_DIR = process.env.TIMTU_DATA_DIR + "/memory";
process.env.TIMTU_CORE_DIR = process.env.TIMTU_DATA_DIR + "/core";
process.env.TIMTU_EMBEDDINGS = "0";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
// ВАЖНО: src-модули грузим ДИНАМИЧЕСКИ — статический import хойстится ВЫШЕ установки env
// наверху файла, и config.js загрузился бы с боевым dataDir (была утечка тестов в прод).
const { writeNote, updateNote, setNoteStatus, findNote } = await import("../src/lib/memory/store.js");
const { fileHash } = await import("../src/lib/memory/serialize.js");
const { searchMemory } = await import("../src/lib/memory/search.js");

// 1) schema_version + enum kind (невалидный вид → lesson).
const n1 = writeNote({ kind: "fact", title: "Пример факта", text: "тело", authority: "verified_result", status: "active" });
assert.equal(findNote(n1.id).meta.schema_version, 1, "schema_version=1");
const nBad = writeNote({ kind: "выдуманный_вид", title: "Мусорный вид", text: "т" });
assert.equal(findNote(nBad.id).meta.kind, "lesson", "невалидный kind клампится в lesson");
console.log("[1] schema_version + enum kind: OK");

// 2) §7 guard: решение агента не рождается active.
const dec = writeNote({ kind: "decision", title: "Решение агента", text: "т", authority: "agent_proposal", status: "active" });
assert.equal(findNote(dec.id).meta.status, "proposed", "decision+agent_proposal+active → понижен до proposed");
// setNoteStatus decision→active без авторитета → бросает; с verified_result → ок.
assert.throws(() => setNoteStatus(dec.id, "active"), /verified_result|§7/, "decision→active без авторитета запрещён");
assert.equal(setNoteStatus(dec.id, "active", { authority: "verified_result" }), true, "decision→active с verified_result разрешён");
assert.equal(findNote(dec.id).meta.status, "active", "теперь active");
console.log("[2] guard решения §7: OK");

// 3) supersede с authority: слабый не затирает сильного, сильный/равный — затирает + superseded_by.
const base = writeNote({ kind: "fact", title: "Базовый факт", text: "v1", authority: "verified_result", status: "active" });
const weak = writeNote({ kind: "fact", title: "Слабая замена", text: "v2", authority: "agent_proposal",
  relations: [{ type: "supersedes", target: base.id }] });
assert.equal(findNote(base.id).meta.status, "active", "слабый кандидат НЕ заместил более авторитетный факт");
assert.equal(findNote(base.id).meta.superseded_by, null, "superseded_by пуст");
const strong = writeNote({ kind: "fact", title: "Сильная замена", text: "v3", authority: "user_approved",
  relations: [{ type: "supersedes", target: base.id }] });
assert.equal(findNote(base.id).meta.status, "superseded", "равный/сильный заместил");
assert.equal(findNote(base.id).meta.superseded_by, strong.id, "superseded_by указывает на замену");
console.log("[3] supersede с authority + superseded_by: OK");

// 4) tags хранятся и накапливаются.
const tg = writeNote({ kind: "preference", title: "Предпочтение", text: "т", tags: ["здоровье", "спорт"] });
assert.deepEqual(findNote(tg.id).meta.tags.sort(), ["здоровье", "спорт"], "теги сохранены");
updateNote(tg.id, { text: "доп", tags: ["финансы"], eventId: "tg:1" });
assert(findNote(tg.id).meta.tags.includes("финансы") && findNote(tg.id).meta.tags.includes("здоровье"), "теги накапливаются");
console.log("[4] tags: OK");

// 5) authority-tiebreak: при равном score выше — более авторитетный.
writeNote({ kind: "fact", title: "дубль про кварц", text: "кварц камень", authority: "agent_proposal", status: "active" });
writeNote({ kind: "fact", title: "дубль про кварц", text: "кварц камень", authority: "user_approved", status: "active" });
const hits = searchMemory("дубль про кварц", { project: null });
assert(hits.length >= 2, "найдены оба");
assert.equal(hits[0].authority, "user_approved", "первым — более авторитетный при равном score");
console.log("[5] authority-tiebreak: OK");

// 6) project-scope: нейрон проекта виден в своём проекте и НЕ виден в global.
writeNote({ kind: "fact", title: "секрет альфы", text: "альфа деталь", project: "alpha", authority: "verified_result", status: "active" });
const inAlpha = searchMemory("секрет альфы", { project: "alpha" });
assert(inAlpha.some((r) => r.title === "секрет альфы"), "виден в своём проекте alpha");
const inGlobal = searchMemory("секрет альфы", { project: "global" });
assert(!inGlobal.some((r) => r.title === "секрет альфы"), "НЕ виден в scope=global");
console.log("[6] project-scope изоляция: OK");

// 7) ленивая свежесть: evidence хранит content_sha256; изменение файла обнаруживается.
fs.mkdirSync(process.env.TIMTU_DATA_DIR, { recursive: true });
const tmp = process.env.TIMTU_DATA_DIR + "/art.txt";
fs.writeFileSync(tmp, "версия 1");
const h1 = fileHash(tmp);
const wl = writeNote({ kind: "worklog", title: "Работа с файлом", text: "сделал", status: "active",
  evidence: [{ file: tmp, content_sha256: h1, captured_at: new Date().toISOString() }] });
const ev = findNote(wl.id).meta.evidence[0];
assert.equal(ev.content_sha256, h1, "хэш файла сохранён в evidence");
fs.writeFileSync(tmp, "версия 2 изменена");
assert.notEqual(fileHash(tmp), ev.content_sha256, "изменение файла обнаруживается сверкой хэша");
console.log("[7] ленивая свежесть по content_sha256: OK");

// 8) мини recall-кейсы (P2.10): must_include / must_not_include.
const CASES = [
  { query: "секрет альфы", project: "alpha", must_include: ["секрет альфы"], must_not_include: [] },
  { query: "секрет альфы", project: "global", must_include: [], must_not_include: ["секрет альфы"] },
];
for (const c of CASES) {
  const titles = searchMemory(c.query, { project: c.project }).map((r) => r.title);
  for (const t of c.must_include) assert(titles.includes(t), `recall: «${c.query}»@${c.project} должно включать ${t}`);
  for (const t of c.must_not_include) assert(!titles.includes(t), `recall: «${c.query}»@${c.project} НЕ должно включать ${t}`);
}
console.log("[8] recall-кейсы: OK");

console.log("MEM-SPEC OK");
process.exit(0);
