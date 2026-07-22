// Юнит проектов: slugify, ensureProject (постоянство), resolveWorkspace-логика.
process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu/data-projtest";
process.env.TIMTU_PROJECTS_DIR = "C:/timtu/data-projtest/projects";
import assert from "node:assert";
import fs from "node:fs";
// src-модули — динамически (иначе статический import хойстится выше env и config берёт боевой dataDir).
const { db } = await import("../src/lib/db.js");
const { slugify, ensureProject, getProject, listProjects } = await import("../src/lib/projects.js");
db.prepare("DELETE FROM projects").run(); // чистый старт независимо от остатков WAL

// slugify: транслит + уникальность
const s1 = slugify("Лендинг для кофейни");
assert.match(s1, /^[a-z0-9-]+$/, "slug латиница");
const p1 = ensureProject({ title: "Лендинг для кофейни" });
assert.ok(fs.existsSync(p1.path), "каталог проекта создан");
assert.equal(p1.task_count, 1);

// Тот же slug → тот же проект, счётчик растёт (продолжение, НЕ новый каталог)
const p2 = ensureProject({ slug: p1.slug });
assert.equal(p2.path, p1.path, "тот же постоянный каталог");
assert.equal(getProject(p1.slug).task_count, 2, "счётчик задач вырос");

// Разные проекты — разные каталоги
const other = ensureProject({ title: "Мобильное приложение" });
assert.notEqual(other.path, p1.path);
assert.ok(listProjects().length >= 2);

console.log("PROJECTS UNIT OK —", listProjects().map((p) => `${p.slug}(${p.task_count})`).join(", "));
