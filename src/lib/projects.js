// Проекты Тимту — постоянные, НЕ изолированные рабочие каталоги.
// Задачи над одним проектом продолжают его; результаты доступны в понятном месте.
import fs from "node:fs";
import path from "node:path";
import { db } from "./db.js";
import { CONFIG } from "./config.js";

/** slug из названия: ДЕТЕРМИНИРОВАННЫЙ транслит (латиница, безопасно для путей Windows).
 *  Одно название → всегда один slug → непрерывность проекта между задачами. */
export function slugify(title) {
  const map = { а:"a",б:"b",в:"v",г:"g",д:"d",е:"e",ё:"e",ж:"zh",з:"z",и:"i",й:"y",к:"k",л:"l",м:"m",н:"n",о:"o",п:"p",р:"r",с:"s",т:"t",у:"u",ф:"f",х:"h",ц:"c",ч:"ch",ш:"sh",щ:"sch",ъ:"",ы:"y",ь:"",э:"e",ю:"yu",я:"ya" };
  return String(title || "project").toLowerCase().split("").map((c) => map[c] ?? c).join("")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";
}

export function getProject(slug) {
  return db.prepare("SELECT * FROM projects WHERE slug = ?").get(slug);
}

/** Найти или создать проект; вернуть {slug, path}. Каталог постоянный. */
export function ensureProject({ slug = null, title = null }) {
  if (slug) {
    const existing = getProject(slug);
    if (existing) {
      db.prepare("UPDATE projects SET task_count = task_count + 1, updated_at = datetime('now') WHERE slug = ?").run(slug);
      return existing;
    }
  }
  const finalSlug = slug || slugify(title || "project");
  const projectPath = path.join(CONFIG.projectsDir, finalSlug);
  fs.mkdirSync(projectPath, { recursive: true });
  db.prepare("INSERT INTO projects(slug, title, path, task_count) VALUES(?,?,?,1) ON CONFLICT(slug) DO UPDATE SET task_count = task_count + 1, updated_at = datetime('now')")
    .run(finalSlug, title || finalSlug, projectPath);
  return getProject(finalSlug);
}

export function listProjects(limit = 50) {
  return db.prepare("SELECT * FROM projects ORDER BY updated_at DESC LIMIT ?").all(limit);
}
