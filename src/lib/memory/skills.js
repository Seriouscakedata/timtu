// Защищённое ядро + слой навыков — порт lib/memory/skills.js ТИМа. Автономен (fs+gray-matter).
// 4 пломбы: (1) «забудь всё» стирает только нейронные корни, core/ защищён assert-барьером;
// (2) навык = файл под core/skills, не флаг kind; (3) запись канона требует реального approvalId;
// (4) ревизии в core/history + genesis-самолечение отсутствующих файлов (не трогает правки).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import matter from "gray-matter";
import { CONFIG } from "../config.js";
import { MEM, CORE, CORE_SKILLS, CORE_HISTORY, CORE_GENESIS, IDENTITY_FILE, RESPONSE_STYLE_FILE } from "./paths.js";
import { IDENTITY_CONSTITUTION, renderIdentityMarkdown, isPredecessorIdentity } from "./identity-const.js";

const GENESIS_SKILLS = path.join(CORE_GENESIS, "skills");
const CANON_CATEGORIES = new Set(["procedure", "precondition", "io", "guardrail"]);
const OBS_PREFIX = "из практики, не подтверждено: ";
const nowIso = () => new Date().toISOString();

function readNote(file) { const { data, content } = matter(fs.readFileSync(file, "utf8")); return { file, meta: data, body: content }; }
function atomicWrite(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, contents, "utf8");
  fs.renameSync(tmp, file);
}

// ── Пломба-1: корни, которые стирает «забудь всё». core/ здесь НЕТ. ──
function neuronRoots() {
  return ["global", "projects", "generated"].map((d) => path.join(MEM, d));
}
function isUnderCore(target) {
  const rel = path.relative(CORE, path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function listSkillFiles() {
  if (!fs.existsSync(CORE_SKILLS)) return [];
  return fs.readdirSync(CORE_SKILLS).filter((f) => f.endsWith(".md")).map((f) => path.join(CORE_SKILLS, f));
}

export function loadSkills({ includeArchived = false } = {}) {
  const out = [];
  for (const file of listSkillFiles()) {
    try {
      const { meta, body } = readNote(file);
      if (!includeArchived && meta.status === "archived") continue;
      const details = Array.isArray(meta.details) ? meta.details : [];
      out.push({
        ...meta, file, body,
        canon: details.filter((d) => CANON_CATEGORIES.has(d.category)),
        observations: details.filter((d) => d.category === "observation"),
      });
    } catch {}
  }
  return out.sort((a, b) => (Number(b.menu_priority) || 0) - (Number(a.menu_priority) || 0));
}

// ── МЕНЮ навыков: всегда в промпте, строка-триггер на скилл; бюджет, хвост сворачивается. ──
export function skillMenu({ maxChars = 1500 } = {}) {
  const active = loadSkills().filter((s) => s.status === "active" || !s.status);
  if (!active.length) return "";
  const lines = active.map((s) => `- ${s.title} — ${s.trigger || s.summary || ""} {${s.id || s.slug}}`);
  const out = [];
  let used = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (used + lines[i].length + 1 > maxChars && i > 0) { out.push(`… ещё ${lines.length - i} навыков — найдутся поиском по задаче`); break; }
    out.push(lines[i]); used += lines[i].length + 1;
  }
  return out.join("\n");
}

function norm(s) { return String(s || "").toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }

// ── КАНОН навыка ПОД ЗАДАЧУ: лёгкое совпадение по label/тексту; guardrail/precondition НЕусекаемы. ──
export function skillDetail(query, { max = 2, maxChars = 9000, perSkillMax = 6500 } = {}) {
  const q = new Set(norm(query).split(/\s+/).filter((w) => w.length > 2));
  if (!q.size) return "";
  const scored = loadSkills().filter((s) => s.status === "active" || !s.status).map((s) => {
    const labelTokens = new Set(norm([s.title, s.trigger, (s.aliases || []).join(" ")].join(" ")).split(/\s+/));
    const bodyTokens = new Set(norm([s.summary, ...(s.canon || []).map((c) => c.text)].join(" ")).split(/\s+/));
    let score = 0;
    for (const t of q) { if (labelTokens.has(t)) score += 3; else if (bodyTokens.has(t)) score += 1; }
    return { s, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, max);
  if (!scored.length) return "";
  return renderSkillBlocks(scored.map((x) => x.s), { maxChars, perSkillMax });
}

function renderSkillBlocks(list, { maxChars = 9000, perSkillMax = 6500 } = {}) {
  const blocks = [];
  for (const s of list) {
    // guardrail и precondition сохраняются всегда; procedure/io усекаются под бюджет.
    const must = (s.canon || []).filter((c) => c.category === "guardrail" || c.category === "precondition");
    const rest = (s.canon || []).filter((c) => c.category === "procedure" || c.category === "io");
    let block = `### Навык: ${s.title}\n`;
    for (const c of must) block += `- [${c.category}] ${c.text}\n`;
    for (const c of rest) { if (block.length > perSkillMax) { block += `- (…полный канон в ${path.basename(s.file)})\n`; break; } block += `- [${c.category}] ${c.text}\n`; }
    if (s.observations?.length) block += `_наблюдения (НЕ правила): ${s.observations.map((o) => o.text).join("; ").slice(0, 400)}_\n`;
    blocks.push(block);
  }
  return blocks.join("\n").slice(0, maxChars);
}

// ── Семантический матч навыков (навык находится по СМЫСЛУ задачи, не по совпадению слов):
// «сделай слайды» находит навык с триггером «презентация». Вектора названий кэшируются;
// нет эмбеддингов/сбой → честный фолбэк на лексический skillDetail.
let _skillVecCache = null;
export function invalidateSkillVectors() { _skillVecCache = null; }
const SKILL_SEM_FLOOR = 0.84; // калибровка: слайды→презентация 0.87, шум (погода 0.76, перевод 0.82) отсечён

export async function skillDetailSemantic(query, { max = 2, maxChars = 9000, perSkillMax = 6500 } = {}) {
  try {
    const { embedQuery, cosine, embeddingsAvailable } = await import("./embeddings.js");
    if (!embeddingsAvailable()) return skillDetail(query, { max, maxChars, perSkillMax });
    if (!_skillVecCache) {
      _skillVecCache = [];
      for (const s of loadSkills().filter((x) => x.status === "active" || !x.status)) {
        try { _skillVecCache.push({ s, vec: await embedQuery(`${s.title}. ${s.trigger || ""}. ${(s.aliases || []).join(", ")}`.slice(0, 400)) }); } catch {}
      }
    }
    const qv = await embedQuery(String(query).slice(0, 400));
    const sem = _skillVecCache
      .map(({ s, vec }) => ({ s, sim: cosine(qv, vec) }))
      .filter((x) => x.sim >= SKILL_SEM_FLOOR)
      .sort((a, b) => b.sim - a.sim).slice(0, max);
    const picked = sem.map((x) => x.s);
    if (!picked.length) return skillDetail(query, { max, maxChars, perSkillMax }); // смыслом не нашлось — пробуем словами
    return renderSkillBlocks(picked, { maxChars, perSkillMax });
  } catch { return skillDetail(query, { max, maxChars, perSkillMax }); }
}

/** Включить/выключить навык (пульт): active ↔ retired. Канон не меняется, история пишется. */
export function setSkillStatus(slug, status) {
  const file = path.join(CORE_SKILLS, `${slug}.md`);
  if (!fs.existsSync(file)) return false;
  const note = readNote(file);
  note.meta.status = status === "active" ? "active" : "retired";
  note.meta.updated_at = nowIso();
  note.meta.revision = (Number(note.meta.revision) || 1) + 1;
  atomicWrite(file, matter.stringify(note.body || "", note.meta));
  writeSkillHistory(note.meta, `status_${note.meta.status}`);
  invalidateSkillVectors();
  return true;
}

function writeSkillHistory(meta, operation) {
  const dir = path.join(CORE_HISTORY, meta.id || meta.slug);
  const file = path.join(dir, `${String(meta.revision || 1).padStart(4, "0")}.json`);
  if (fs.existsSync(file)) return;
  atomicWrite(file, JSON.stringify({ operation, at: nowIso(), meta }, null, 2));
}

// ── Пломба-3: запись КАНОНА требует реального approvalId владельца (не модельный флаг). ──
export function writeSkill({ slug, title, trigger, canon = [], aliases = [], genesis = false, approvalId = null, menuPriority = 50 }) {
  if (!genesis && !approvalId) throw new Error("writeSkill: запись канона в ядро требует approvalId (одобрение владельца)");
  if (!slug || !title) throw new Error("writeSkill: нужны slug и title");
  const file = path.join(CORE_SKILLS, `${slug}.md`);
  const existing = fs.existsSync(file) ? readNote(file) : null;
  const id = existing?.meta?.id || `skill.${slug}`;
  const revision = (Number(existing?.meta?.revision) || 0) + 1;
  const details = canon.map((c) => ({ category: CANON_CATEGORIES.has(c.category) ? c.category : "procedure", text: String(c.text || "").slice(0, 1000), status: "approved" }))
    .concat((existing?.meta?.details || []).filter((d) => d.category === "observation")); // сохраняем наблюдения
  const meta = {
    id, slug, kind: "skill", title, trigger: trigger || title, aliases,
    status: "active", authority: "user_approved", menu_priority: menuPriority,
    revision, approved_by: approvalId ? "owner" : "genesis", approval_id: approvalId,
    created_at: existing?.meta?.created_at || nowIso(), updated_at: nowIso(), details,
  };
  atomicWrite(file, matter.stringify(`# ${title}\n\n${trigger || ""}\n`, meta));
  writeSkillHistory(meta, existing ? "canon_updated" : "created");
  return { id, slug, file, revision };
}

// ── Тир-2: Тим сам дописывает НАБЛЮДЕНИЕ (низкодоверенное, не канон, без approval). ──
export function appendObservation({ skillId, text, byTask = null }) {
  const file = listSkillFiles().find((f) => { try { return readNote(f).meta.id === skillId; } catch { return false; } });
  if (!file) return false;
  const note = readNote(file);
  const clean = String(text || "").trim();
  if (!clean) return false;
  const details = Array.isArray(note.meta.details) ? note.meta.details : [];
  details.push({ category: "observation", text: OBS_PREFIX + clean.slice(0, 600), status: "considered", source_task: byTask, created_at: nowIso() });
  note.meta.details = details;
  note.meta.revision = (Number(note.meta.revision) || 1) + 1;
  note.meta.updated_at = nowIso();
  atomicWrite(file, matter.stringify(note.body, note.meta));
  writeSkillHistory(note.meta, "observation_added");
  return true;
}

export function markSkillNeedsReview({ skillId, reason = null }) {
  const file = listSkillFiles().find((f) => { try { return readNote(f).meta.id === skillId; } catch { return false; } });
  if (!file) return false;
  const note = readNote(file);
  note.meta.needs_review = true;
  note.meta.review_reason = reason;
  note.meta.failure_count = (Number(note.meta.failure_count) || 0) + 1;
  atomicWrite(file, matter.stringify(note.body, note.meta));
  return true;
}

// ── Пломба-1: стереть ТОЛЬКО нейронные корни; core/ защищён assert-барьером. ──
export function wipeNeuronMemory({ dryRun = false } = {}) {
  const targets = neuronRoots();
  for (const t of targets) {
    if (isUnderCore(t)) throw new Error(`ПЛОМБА-1 нарушена: путь под core/ (${t}) — стирание запрещено`);
  }
  const removed = [];
  for (const t of targets) {
    if (!fs.existsSync(t)) continue;
    if (!dryRun) fs.rmSync(t, { recursive: true, force: true });
    removed.push(path.basename(t));
  }
  return { removed, dryRun, coreIntact: fs.existsSync(IDENTITY_FILE) || fs.existsSync(path.join(CORE_GENESIS, "identity.md")) };
}

// ── Пломба-4: genesis-самолечение — сеет ОТСУТСТВУЮЩИЕ файлы ядра, не трогая правки. ──
export function ensureCoreIntegrity() {
  fs.mkdirSync(CORE_SKILLS, { recursive: true });
  fs.mkdirSync(CORE_GENESIS, { recursive: true });
  const seeded = [];
  // Засев genesis из источника (agent-hub) — один раз копируем заводской образ в наш core/genesis.
  const srcGenesis = CONFIG.genesisDir;
  if (fs.existsSync(srcGenesis) && !fs.existsSync(path.join(CORE_GENESIS, "identity.md"))) {
    // identity.md из agent-hub НЕ копируем — это личность ТИМа-предшественника;
    // заводской образ личности Тимту — конституция из кода (identity-const.js).
    for (const f of ["response-style.md"]) {
      const src = path.join(srcGenesis, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(CORE_GENESIS, f));
    }
    const srcSkills = path.join(srcGenesis, "skills");
    if (fs.existsSync(srcSkills)) {
      fs.mkdirSync(GENESIS_SKILLS, { recursive: true });
      // Засеваем только базовые навыки, чтобы меню не раздувалось.
      // codex-dispatch НЕ сеем: навык ТИМа-оркестратора толпы воркеров — у Тимту своя
      // оркестрация в ядре (timtu.js), навык был мёртвым грузом в меню.
      for (const f of ["memory-graph.md", "self-edit.md"]) {
        const s = path.join(srcSkills, f);
        if (fs.existsSync(s)) fs.copyFileSync(s, path.join(GENESIS_SKILLS, f));
      }
    }
  }
  // Живое ядро: сеем отсутствующее (правки владельца не трогаем).
  // Личность — из конституции в коде; genesis-файл ТИМа для неё больше не источник.
  // Миграция: заводской ТИМовский образ («Ты — Тим, технический директор») заменяем
  // конституцией Тимту — и в живом ядре, и в genesis (снимок старого в core/history).
  const genesisIdentity = path.join(CORE_GENESIS, "identity.md");
  for (const f of [IDENTITY_FILE, genesisIdentity]) {
    try {
      if (fs.existsSync(f) && isPredecessorIdentity(fs.readFileSync(f, "utf8"))) {
        const backup = path.join(CORE_HISTORY, `identity-predecessor-${Date.now()}.md`);
        fs.mkdirSync(CORE_HISTORY, { recursive: true });
        fs.copyFileSync(f, backup);
        atomicWrite(f, renderIdentityMarkdown(null));
        seeded.push(path.basename(f) + " (миграция с ТИМа)");
      }
    } catch {}
  }
  if (!fs.existsSync(IDENTITY_FILE)) {
    atomicWrite(IDENTITY_FILE, renderIdentityMarkdown(null)); seeded.push("identity.md");
  }
  if (!fs.existsSync(genesisIdentity)) {
    atomicWrite(genesisIdentity, renderIdentityMarkdown(null));
  }
  if (!fs.existsSync(RESPONSE_STYLE_FILE) && fs.existsSync(path.join(CORE_GENESIS, "response-style.md"))) {
    fs.copyFileSync(path.join(CORE_GENESIS, "response-style.md"), RESPONSE_STYLE_FILE); seeded.push("response-style.md");
  }
  if (fs.existsSync(GENESIS_SKILLS)) {
    for (const g of fs.readdirSync(GENESIS_SKILLS).filter((f) => f.endsWith(".md"))) {
      const live = path.join(CORE_SKILLS, g);
      if (!fs.existsSync(live)) { fs.copyFileSync(path.join(GENESIS_SKILLS, g), live); seeded.push(g); }
    }
  }
  return { seeded, skillCount: listSkillFiles().length };
}

/** Ядро-константа (личность) — всегда в шапке промпта, неусекаемо. Последний фолбэк — конституция из кода (ТИМ не воскресает). */
export function coreConstant() {
  for (const f of [IDENTITY_FILE, path.join(CORE_GENESIS, "identity.md")]) {
    try {
      if (!fs.existsSync(f)) continue;
      const text = fs.readFileSync(f, "utf8").trim();
      if (text && !isPredecessorIdentity(text)) return text;
    } catch {}
  }
  return IDENTITY_CONSTITUTION;
}

/** Правила ответа владельцу — всегда в промпте при любом режиме памяти (компилируются в Ф6). */
export function responseStyle() {
  for (const f of [RESPONSE_STYLE_FILE, path.join(CORE_GENESIS, "response-style.md")]) {
    try { if (fs.existsSync(f)) return fs.readFileSync(f, "utf8").trim(); } catch {}
  }
  return "";
}
