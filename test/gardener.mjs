// Регрессия садовника (детерминированная): integrity, бэкфилл, слияние сирот,
// diluted, TTL-промоция/демоция, пересчёт счётчиков, троттлинг, assoc-тайбрейкер.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-gardener");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MEMORY_DIR = path.join(DATA, "memory");
process.env.TIMTU_CORE_DIR = path.join(DATA, "core");
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";

import assert from "node:assert";
import fs from "node:fs";
fs.rmSync(DATA, { recursive: true, force: true });

const { db, metaSet, metaGet } = await import("../src/lib/db.js");
const { ensureAssocSeed, listTags, resolveTag } = await import("../src/lib/memory/associations.js");
const { runGardener, maybeRunGardener } = await import("../src/lib/memory/gardener.js");
const { writeNote, findNote, attachAssociations } = await import("../src/lib/memory/store.js");
const { ensureNoteVectors, embeddingsAvailable } = await import("../src/lib/memory/embeddings.js");
const { allActiveRows } = await import("../src/lib/memory/index-db.js");
metaSet("owner_chat_id", "9"); metaSet("owner_sender_id", "9");
ensureAssocSeed();

const bind = (nid, tid, status = "active", conf = 0.9) =>
  db.prepare("INSERT OR REPLACE INTO assoc_bindings(neuron_id, tag_id, confidence, status, taxonomy_version) VALUES(?,?,?,?,1)").run(nid, tid, conf, status);

// Сид: нейроны + привязки.
const n1 = writeNote({ kind: "fact", title: "Пробежки в парке", summary: "бег по утрам", text: "бег", status: "active", authority: "verified_result" });
const n2 = writeNote({ kind: "fact", title: "Планы по лампе", summary: "прототип лампы-котика", text: "лампа", status: "active", authority: "verified_result" });
if (embeddingsAvailable()) await ensureNoteVectors(allActiveRows({}));

// 1) Integrity: канон говорит «Здоровье», индекс пуст → садовник чинит индекс из канона.
attachAssociations(n1.id, [{ id: "t_zdorovye", conf: 0.9, status: "active" }], { taxonomyVersion: 1 });
db.prepare("DELETE FROM assoc_bindings WHERE neuron_id=?").run(n1.id);
let rep = await runGardener();
assert(db.prepare("SELECT 1 FROM assoc_bindings WHERE neuron_id=? AND tag_id='t_zdorovye'").get(n1.id), "индекс восстановлен из канона");
assert(rep.integrityHealed >= 1, "integrityHealed посчитан");
console.log("[1] integrity (канон побеждает): OK");

// 2) Бэкфилл: n2 без ассоциаций → встал в очередь разметки.
assert(db.prepare("SELECT 1 FROM assoc_jobs WHERE neuron_id=? AND status='pending'").get(n2.id), "неразмеченный нейрон в очереди");
console.log("[2] бэкфилл: OK");

// 3) Сирота L2: старый пустоватый тег → слит в родителя с алиасом.
db.prepare("INSERT INTO assoc_tags(id, name, level, parent_id, status, created_at) VALUES('t_orphan','Сирота',2,'t_zdorovye','active', datetime('now','-100 days'))").run();
bind(n1.id, "t_orphan");
db.prepare("UPDATE assoc_bindings SET created_at=datetime('now','-95 days') WHERE tag_id='t_orphan'").run();
// привязка и в каноне (иначе integrity справедливо сотрёт её до слияния)
attachAssociations(n1.id, [{ id: "t_zdorovye", conf: 0.9, status: "active" }, { id: "t_orphan", conf: 0.8, status: "active" }], { taxonomyVersion: 1 });
rep = await runGardener();
assert.equal(resolveTag("t_orphan").id, "t_zdorovye", "сирота слита в родителя (алиас работает)");
assert(db.prepare("SELECT 1 FROM assoc_bindings WHERE neuron_id=? AND tag_id='t_zdorovye'").get(n1.id), "привязка перевязана на родителя");
console.log("[3] слияние L2-сироты + алиас: OK");

// 4) TTL-демоция: provisional L1 старше 14 дней с <5 членами → распущена.
db.prepare("INSERT INTO assoc_tags(id, name, level, status, created_at) VALUES('t_flaky','Мимолётное',1,'provisional', datetime('now','-20 days'))").run();
rep = await runGardener();
const flaky = db.prepare("SELECT status FROM assoc_tags WHERE id='t_flaky'").get();
assert(flaky.status === "archived" || resolveTag("t_flaky").id !== "t_flaky", "пустая provisional-сфера распущена");
console.log("[4] TTL-демоция provisional L1: OK");

// 5) Пересчёт счётчиков от истины.
const zd = db.prepare("SELECT members FROM assoc_tags WHERE id='t_zdorovye'").get();
const trueCnt = db.prepare("SELECT COUNT(*) c FROM assoc_bindings b JOIN neurons n ON n.id=b.neuron_id WHERE b.tag_id='t_zdorovye' AND b.status='active' AND n.status='active'").get().c;
assert.equal(zd.members, trueCnt, "members = истинное число active-привязок");
console.log("[5] счётчики от истины: OK");

// 6) Троттлинг: повторный maybeRunGardener в тот же день — skip.
const r = await maybeRunGardener();
assert.equal(r.skipped, "recent", "не чаще раза в ~20ч");
console.log("[6] троттлинг: OK");

// 7) Посеянные сферы не архивируются пустыми.
assert(listTags({ level: 1 }).some((t) => t.id === "t_startapy" && t.status !== "archived"), "пустая посеянная сфера жива (SEED_GUARD)");
console.log("[7] SEED_GUARD: OK");

// 8) Ассоц-тайбрейкер в контексте (нужны эмбеддинги): сосед по L2 подтянут с трассой.
if (embeddingsAvailable()) {
  const { buildContext } = await import("../src/lib/memory/context.js");
  db.prepare("INSERT INTO assoc_tags(id, name, level, parent_id, status) VALUES('t_beg','Бег и кардио',2,'t_zdorovye','active')").run();
  const n3 = writeNote({ kind: "fact", title: "Дистанция пробежки", summary: "Пробегает пять километров за полчаса", text: "5 км бег", status: "active", authority: "verified_result" });
  await ensureNoteVectors(allActiveRows({}));
  bind(n1.id, "t_beg"); bind(n3.id, "t_beg");
  const ctx = await buildContext({ mode: "focused", query: "как владелец бегает по утрам", project: "global", strict: true });
  const assocUsed = ctx.used.filter((u) => String(u.reason).startsWith("assoc:"));
  console.log("   подтянуто:", ctx.used.map((u) => u.reason).join(", "));
  assert(assocUsed.length <= 1, "≤1 ассоциативного соседа");
  if (assocUsed.length === 1) {
    assert(/связан через/.test(ctx.text), "трасса «связан через …» в тексте");
    const pulled = db.prepare("SELECT COUNT(*) c FROM assoc_usage WHERE metric='pulled'").get().c;
    assert(pulled >= 1, "метрика pulled записана");
    console.log("[8] assoc-тайбрейкер + трасса + метрика: OK");
  } else console.log("[8] тайбрейкер не понадобился (оба прямым совпадением) — допустимо");
} else console.log("[8] SKIP (нет эмбеддингов)");

console.log("GARDENER OK");
process.exit(0);
