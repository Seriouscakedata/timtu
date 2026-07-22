// Ассоциации — контролируемый словарь сфер жизни (L1) и подтем (L2).
// Идея владельца: намеренные сферы + двухфазная разметка. Управление — эмерджентное:
// личность круга = стабильный id + центроид членов; решения здоровья по связности.
// Дизайн прошёл состязательную критику: стабильные ID (не имена), TTL-промоция новых L1,
// weak-привязки по центроиду, fail-closed лимиты, очередь jobs (паттерн ТИМа).
import crypto from "node:crypto";
import { db, metaGet, metaSet, recordEvent } from "../db.js";
import { CONFIG } from "../config.js";
import { codexStructured } from "../../engines/codex.js";
import { slugify } from "../projects.js";
import { loadVectors, cosine, embedQuery, embeddingsAvailable } from "./embeddings.js";
import { getNeuronRow } from "./index-db.js";
import { attachAssociations, findNote } from "./store.js";

// ── Инварианты (fail-closed) ──
export const LIMITS = {
  maxL1: 12,             // сфер всегда ≤ 12
  maxL2PerL1: 25,        // подтем на сферу
  maxTagsPerNeuron: 4,   // привязок на нейрон
  newL1PerWeek: 1,       // новых сфер ≤ 1/нед (остальное маппится на ближайшую)
  weakFloor: 0.70,       // cos(нейрон, центроид) ниже → привязка weak
  minMembersForCheck: 3, // центроид моложе — кросс-чек пропускаем
  dilutedShare: 0.25,    // L1 с долей корпуса выше → diluted
};

// Засев: ~9 КОНКРЕТНЫХ сфер с проверяемой границей (без «Идеи» — хаб-ловушка).
const SEED_L1 = [
  ["t_zdorovye", "Здоровье", "Самочувствие, спорт, сон, питание, медицина"],
  ["t_dom-interer", "Дом и интерьер", "Жильё, ремонт, мебель, предметы для дома"],
  ["t_finansy", "Финансы", "Деньги, покупки, бюджет, инвестиции, подписки"],
  ["t_semya", "Семья и отношения", "Близкие люди, друзья, события с ними"],
  ["t_rabota", "Работа и карьера", "Основная работа, профессия, карьерные решения"],
  ["t_startapy", "Стартапы и бизнес", "Собственные продукты, прототипы, продажи, клиенты"],
  ["t_hobbi", "Хобби и отдых", "Увлечения, развлечения, путешествия, рыбалка"],
  ["t_timtu", "Тимту и ИИ-системы", "Ассистент Тимту, агенты, автоматизация, их устройство"],
  ["t_obuchenie", "Обучение", "Курсы, книги, навыки, изучение нового"],
];

const nowIso = () => new Date().toISOString();
const taxonomyVersion = () => Number(metaGet("assoc_taxonomy_version") || 1);
const bumpTaxonomy = () => { const v = taxonomyVersion() + 1; metaSet("assoc_taxonomy_version", String(v)); return v; };
const journal = (op, payload) => db.prepare("INSERT INTO assoc_journal(op, payload) VALUES(?,?)").run(op, JSON.stringify(payload).slice(0, 4000));

/** Засеять базовые сферы (идемпотентно). */
export function ensureAssocSeed() {
  const have = db.prepare("SELECT COUNT(*) c FROM assoc_tags WHERE level=1").get().c;
  if (have > 0) return { seeded: 0 };
  for (const [id, name, description] of SEED_L1) {
    db.prepare("INSERT OR IGNORE INTO assoc_tags(id, name, description, level, status) VALUES(?,?,?,1,'active')").run(id, name, description);
  }
  journal("seed", { count: SEED_L1.length });
  return { seeded: SEED_L1.length };
}

/** Разрешить алиас-цепочку (слитые теги указывают на канонические). */
export function resolveTag(id) {
  let cur = id;
  for (let i = 0; i < 5; i += 1) {
    const alias = db.prepare("SELECT new_id FROM assoc_aliases WHERE old_id=?").get(cur);
    if (!alias) break;
    cur = alias.new_id;
  }
  return db.prepare("SELECT * FROM assoc_tags WHERE id=?").get(cur) || null;
}

export function listTags({ level = null, parent = null, includeArchived = false } = {}) {
  let rows = db.prepare("SELECT * FROM assoc_tags").all();
  if (!includeArchived) rows = rows.filter((t) => t.status !== "archived");
  if (level != null) rows = rows.filter((t) => t.level === level);
  if (parent != null) rows = rows.filter((t) => t.parent_id === parent);
  return rows;
}

/** Нейроны круга (для браузинга «покажи всё по X»). */
export function tagMembers(tagId, { includeWeak = true } = {}) {
  const t = resolveTag(tagId);
  if (!t) return [];
  const rows = db.prepare(`SELECT b.neuron_id, b.confidence, b.status, n.title, n.kind, n.summary
    FROM assoc_bindings b JOIN neurons n ON n.id = b.neuron_id
    WHERE b.tag_id = ? AND b.status != 'stale' ORDER BY b.confidence DESC`).all(t.id);
  return includeWeak ? rows : rows.filter((r) => r.status === "active");
}

function newTagId(name) {
  let id = `t_${slugify(name)}`;
  while (db.prepare("SELECT 1 FROM assoc_tags WHERE id=?").get(id) || db.prepare("SELECT 1 FROM assoc_aliases WHERE old_id=?").get(id)) {
    id = `t_${slugify(name)}-${crypto.randomBytes(2).toString("hex")}`;
  }
  return id;
}

async function createTag({ name, description, level, parentId = null, status = "active" }) {
  const id = newTagId(name);
  let emb = null;
  try { const v = await embedQuery(`${name}: ${description || ""}`); if (v) emb = JSON.stringify(v); } catch {}
  db.prepare("INSERT INTO assoc_tags(id, name, description, level, parent_id, status, embedding_json, embedding_model) VALUES(?,?,?,?,?,?,?,?)")
    .run(id, String(name).slice(0, 60), String(description || "").slice(0, 200), level, parentId, status, emb, emb ? "e5-small" : null);
  journal("create_tag", { id, name, level, parentId, status });
  return id;
}

/** Ближайшая существующая сфера по эмбеддингу имени (для маппинга отклонённых новых L1). */
function nearestL1ByEmbedding(vec) {
  if (!vec) return null;
  let best = null;
  for (const t of listTags({ level: 1 })) {
    if (!t.embedding_json) continue;
    try {
      const s = cosine(vec, JSON.parse(t.embedding_json));
      if (!best || s > best.s) best = { id: t.id, s };
    } catch {}
  }
  return best;
}

// ── Очередь разметки ──
export function enqueueLabeling(neuronId) {
  const row = getNeuronRow(neuronId);
  if (!row || row.kind === "worklog") return { skipped: "worklog|missing" }; // фоновые следы не размечаем
  const dup = db.prepare("SELECT 1 FROM assoc_jobs WHERE neuron_id=? AND status IN ('pending','running')").get(neuronId);
  if (dup) return { skipped: "queued" };
  db.prepare("INSERT INTO assoc_jobs(neuron_id, neuron_revision, taxonomy_version) VALUES(?,?,?)")
    .run(neuronId, row.revision || 1, taxonomyVersion());
  return { queued: true };
}

// ── Схемы классификатора (strict: все properties в required) ──
const P1_SCHEMA = {
  type: "object",
  properties: {
    l1_ids: { type: "array", items: { type: "string" }, description: "1-2 (макс 3) id подходящих сфер ИЗ СПИСКА" },
    new_l1_name: { type: "string", description: "Название НОВОЙ сферы (≤3 слов), ТОЛЬКО если ни одна из списка не подходит. Иначе пустая строка." },
    new_l1_description: { type: "string", description: "Одно предложение-граница новой сферы. Пусто, если new_l1_name пуст." },
    confidence: { type: "number" },
  },
  required: ["l1_ids", "new_l1_name", "new_l1_description", "confidence"],
  additionalProperties: false,
};
const P2_SCHEMA = {
  type: "object",
  properties: {
    l2_ids: { type: "array", items: { type: "string" }, description: "id подходящих подтем ИЗ ПОКАЗАННЫХ подсписков (0-2)" },
    new_l2_parent: { type: "string", description: "id сферы L1, в которой создать новую подтему (или пусто)" },
    new_l2_name: { type: "string", description: "Название новой подтемы (≤3 слов) или пусто" },
    new_l2_description: { type: "string", description: "Одно предложение или пусто" },
    confidence: { type: "number" },
  },
  required: ["l2_ids", "new_l2_parent", "new_l2_name", "new_l2_description", "confidence"],
  additionalProperties: false,
};

function tagLine(t, withExamples = false) {
  let line = `- ${t.id} «${t.name}» — ${t.description || ""} [нейронов: ${t.members}]`;
  if (withExamples) {
    const ex = db.prepare("SELECT n.title FROM assoc_bindings b JOIN neurons n ON n.id=b.neuron_id WHERE b.tag_id=? ORDER BY b.confidence DESC LIMIT 2").all(t.id);
    if (ex.length) line += ` напр.: ${ex.map((e) => `«${e.title}»`).join(", ")}`;
  }
  return line;
}

/** Подсказка reuse-first: как размечены ближайшие по смыслу нейроны. */
function similarLabeledHint(neuronId) {
  const self = loadVectors().get(neuronId);
  if (!self?.vec) return "";
  const scored = [];
  for (const b of db.prepare("SELECT DISTINCT neuron_id FROM assoc_bindings WHERE status='active'").all()) {
    if (b.neuron_id === neuronId) continue;
    const v = loadVectors().get(b.neuron_id);
    if (!v?.vec) continue;
    scored.push({ id: b.neuron_id, s: cosine(self.vec, v.vec) });
  }
  scored.sort((a, b) => b.s - a.s);
  const lines = [];
  for (const { id } of scored.slice(0, 3)) {
    const n = getNeuronRow(id);
    const tags = db.prepare("SELECT t.name FROM assoc_bindings b JOIN assoc_tags t ON t.id=b.tag_id WHERE b.neuron_id=?").all(id).map((r) => r.name);
    if (n && tags.length) lines.push(`- «${n.title}» → ${tags.join(", ")}`);
  }
  return lines.length ? `\nПОХОЖИЕ НЕЙРОНЫ УЖЕ РАЗМЕЧЕНЫ ТАК (переиспользуй их теги, если подходит):\n${lines.join("\n")}\n` : "";
}

/** Валидатор фазы 1 (fail-closed: нарушение → чиним программно, не доверяем модели). */
async function validateP1(out) {
  const known = new Set(listTags({ level: 1 }).filter((t) => t.status !== "archived").map((t) => t.id));
  const l1 = Array.from(new Set((out.l1_ids || []).filter((id) => known.has(id)))).slice(0, 3);
  let created = null;
  const wantNew = String(out.new_l1_name || "").trim();
  if (wantNew) {
    const words = wantNew.split(/\s+/).length;
    const total = listTags({ level: 1 }).length;
    const recentNew = db.prepare("SELECT COUNT(*) c FROM assoc_journal WHERE op='create_tag' AND payload LIKE '%\"level\":1%' AND at > datetime('now','-7 days')").get().c;
    const nameVec = await embedQuery(wantNew).catch(() => null);
    const near = nearestL1ByEmbedding(nameVec);
    if (words <= 3 && !/\d/.test(wantNew) && total < LIMITS.maxL1 && recentNew < LIMITS.newL1PerWeek && (!near || near.s < 0.86)) {
      created = await createTag({ name: wantNew, description: out.new_l1_description, level: 1, status: "provisional" });
      l1.push(created);
    } else if (near) {
      l1.push(near.id); // отклонён → молча маппим на ближайшую сферу
      journal("map_rejected_l1", { wanted: wantNew, mappedTo: near.id, sim: near.s });
    }
  }
  return { l1: Array.from(new Set(l1)).slice(0, 3), createdL1: created };
}

/** Кросс-чек привязки по центроиду круга + инкрементальное обновление центроида. */
function bindWithCentroid(neuronId, tagId, confidence, txv) {
  const t = resolveTag(tagId);
  if (!t) return null;
  const vec = loadVectors().get(neuronId)?.vec || null;
  let status = "active";
  if (vec && t.centroid_json && t.members >= LIMITS.minMembersForCheck) {
    try { if (cosine(vec, JSON.parse(t.centroid_json)) < LIMITS.weakFloor) status = "weak"; } catch {}
  }
  db.prepare(`INSERT INTO assoc_bindings(neuron_id, tag_id, confidence, status, taxonomy_version, updated_at)
    VALUES(?,?,?,?,?,datetime('now'))
    ON CONFLICT(neuron_id, tag_id) DO UPDATE SET confidence=excluded.confidence, status=excluded.status, taxonomy_version=excluded.taxonomy_version, updated_at=datetime('now')`)
    .run(neuronId, t.id, confidence, status, txv);
  // Центроид: только по active-привязкам (weak не тянет круг к ошибке).
  if (vec && status === "active") {
    let c = null;
    try { c = t.centroid_json ? JSON.parse(t.centroid_json) : null; } catch {}
    const n = Math.max(0, t.members);
    const next = c ? c.map((x, i) => (x * n + vec[i]) / (n + 1)) : vec.slice();
    const norm = Math.sqrt(next.reduce((s, x) => s + x * x, 0)) || 1;
    db.prepare("UPDATE assoc_tags SET centroid_json=?, members=members+1 WHERE id=?")
      .run(JSON.stringify(next.map((x) => x / norm)), t.id);
  }
  return { tagId: t.id, status };
}

/**
 * Обработать очередь разметки: двухфазный классификатор (L1 → L2) + валидатор + центроид.
 * Асинхронно (вызывается из memorySweep); budget — лимит нейронов за проход.
 */
export async function processLabelingJobs({ limit = 6 } = {}) {
  ensureAssocSeed();
  const jobs = db.prepare("SELECT * FROM assoc_jobs WHERE status='pending' ORDER BY id LIMIT ?").all(limit);
  const light = CONFIG.models.light;
  let done = 0;
  for (const job of jobs) {
    const claim = db.prepare("UPDATE assoc_jobs SET status='running', attempts=attempts+1 WHERE id=? AND status='pending'").run(job.id);
    if (claim.changes === 0) continue;
    const row = getNeuronRow(job.neuron_id);
    const note = row ? findNote(job.neuron_id) : null;
    if (!row || !note || ["rejected", "archived", "superseded"].includes(row.status)) {
      db.prepare("UPDATE assoc_jobs SET status='superseded', processed_at=datetime('now') WHERE id=?").run(job.id);
      continue;
    }
    try {
      const txv = taxonomyVersion();
      const neuronBlock = `НЕЙРОН:\n- тема: ${row.title}\n- вид: ${row.kind}\n- суть: ${row.summary || ""}\n${(note.meta.details || []).slice(0, 3).map((d) => `- деталь: ${d.text}`).join("\n")}`;
      // ФАЗА 1: только список сфер L1.
      const l1List = listTags({ level: 1 }).filter((t) => t.status !== "archived");
      const p1 = await codexStructured({
        prompt: `Ты — разметчик долговременной памяти. Отнеси нейрон к СФЕРАМ ЖИЗНИ владельца (уровень L1). Выбери 1-2 (максимум 3) подходящие сферы ИЗ СПИСКА. Сферы — широкие области жизни, НЕ пересказ нейрона. Новую сферу предлагай ТОЛЬКО если ни одна не подходит (это редкость; название ≤3 слов, широкое).\n\nСФЕРЫ:\n${l1List.map((t) => tagLine(t, true)).join("\n")}\n${similarLabeledHint(job.neuron_id)}\n${neuronBlock}`,
        schema: P1_SCHEMA, model: light.model, effort: light.effort, timeoutMs: 150_000,
      });
      const { l1 } = await validateP1(p1);
      if (!l1.length) { db.prepare("UPDATE assoc_jobs SET status='completed', processed_at=datetime('now'), error='нет подходящих сфер' WHERE id=?").run(job.id); continue; }

      // ФАЗА 2: только подсписки ВЫБРАННЫХ сфер.
      let l2 = [];
      const sublists = l1.map((id) => ({ id, tag: resolveTag(id), children: listTags({ level: 2, parent: id }) }))
        .filter((s) => s.tag);
      const anyChildren = sublists.some((s) => s.children.length > 0);
      const p2prompt = `Тот же нейрон. Теперь ПОДТЕМЫ (L2) внутри выбранных сфер. Выбери 0-2 подходящих ИЗ ПОКАЗАННЫХ; новую подтему (≤3 слов) создавай только если явно просится и подходящей нет — не более одной.\n\n${sublists.map((s) => `СФЕРА ${s.id} «${s.tag.name}»:\n${s.children.length ? s.children.map((c) => tagLine(c)).join("\n") : "(подтем пока нет — можно предложить одну)"}`).join("\n\n")}\n\n${neuronBlock}`;
      const p2 = await codexStructured({ prompt: p2prompt, schema: P2_SCHEMA, model: light.model, effort: light.effort, timeoutMs: 150_000 }).catch(() => null);
      if (p2) {
        const validParents = new Set(l1);
        const knownL2 = new Map(sublists.flatMap((s) => s.children.map((c) => [c.id, c])));
        l2 = Array.from(new Set((p2.l2_ids || []).filter((id) => knownL2.has(id)))).slice(0, 2);
        const nl2 = String(p2.new_l2_name || "").trim();
        if (nl2 && validParents.has(p2.new_l2_parent) && nl2.split(/\s+/).length <= 3
            && listTags({ level: 2, parent: p2.new_l2_parent }).length < LIMITS.maxL2PerL1
            && row.title.toLocaleLowerCase("ru") !== nl2.toLocaleLowerCase("ru")) { // анти-тавтология «L2 = пересказ нейрона»
          const id = await createTag({ name: nl2, description: p2.new_l2_description, level: 2, parentId: p2.new_l2_parent, status: "active" });
          l2.push(id);
        }
      }

      // Привязки (≤4 суммарно) + кросс-чек центроидами + канон.
      const conf = Math.max(0.5, Math.min(1, Number(p1.confidence) || 0.8));
      const picked = [...l1, ...l2].slice(0, LIMITS.maxTagsPerNeuron);
      const bound = [];
      for (const tagId of picked) {
        const b = bindWithCentroid(job.neuron_id, tagId, conf, txv);
        if (b) bound.push(b);
      }
      attachAssociations(job.neuron_id, bound.map((b) => ({ id: b.tagId, conf, status: b.status })), { taxonomyVersion: txv });
      db.prepare("UPDATE assoc_jobs SET status='completed', processed_at=datetime('now') WHERE id=?").run(job.id);
      recordEvent(null, "assoc_labeled", { neuron: job.neuron_id, tags: bound.map((b) => `${b.tagId}${b.status === "weak" ? "!" : ""}`) });
      done += 1;
    } catch (error) {
      const attempts = db.prepare("SELECT attempts FROM assoc_jobs WHERE id=?").get(job.id)?.attempts || 0;
      db.prepare("UPDATE assoc_jobs SET status=?, error=? WHERE id=?")
        .run(attempts >= 3 ? "failed" : "pending", String(error.message).slice(0, 300), job.id);
      recordEvent(null, "assoc_label_failed", { neuron: job.neuron_id, error: error.message });
    }
  }
  return { processed: done, remaining: db.prepare("SELECT COUNT(*) c FROM assoc_jobs WHERE status='pending'").get().c };
}

/** Восстановление после краха: зависшие running → pending. */
export function recoverAssocJobs() {
  return { requeued: db.prepare("UPDATE assoc_jobs SET status='pending' WHERE status='running'").run().changes };
}
