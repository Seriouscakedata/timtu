// Лексическое сходство + резолв цели (create vs update) — порт resolver.js ТИМа.
// Офлайн fail-safe: работает без эмбеддингов. RU-стеммер, jaccard+containment+триграммы.
import { allActiveRows, getNeuronRow } from "./index-db.js";

const UPDATE_THRESHOLD = 0.72;
const STOP_WORDS = new Set(["это","эта","этот","эти","того","такой","такая","идея","идеи","мысль","мысли","вернуться","вернемся","вернёмся","обсудить","обсуждать","потом","теперь","снова","ещё","еще","как","что","чтобы","для","или","при","про","над","под","the","and","for","with","idea"]);
const RU_SUFFIXES = ["иями","ями","ами","ого","ему","ому","ыми","ими","иях","ах","ях","ов","ев","ий","ый","ой","ая","яя","ое","ее","ые","ие","ать","ять","ить","ется","ются","ам","ям","ом","ем","ей","а","я","ы","и","у","ю","е","о"];

export function normalizeMemoryText(v) {
  return String(v || "").normalize("NFKC").toLocaleLowerCase("ru").replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
function stem(w) {
  if (w.length < 5) return w;
  for (const s of RU_SUFFIXES) if (w.length - s.length >= 4 && w.endsWith(s)) return w.slice(0, -s.length);
  return w;
}
export function memoryTokens(v) {
  return Array.from(new Set(normalizeMemoryText(v).split(/\s+/).filter((w) => w.length > 1 && !STOP_WORDS.has(w)).map(stem)));
}
function tokenSim(l, r) {
  const a = new Set(memoryTokens(l)), b = new Set(memoryTokens(r));
  if (!a.size || !b.size) return 0;
  let inter = 0; for (const t of a) if (b.has(t)) inter += 1;
  const union = new Set([...a, ...b]).size;
  return (inter / union) * 0.45 + (inter / Math.min(a.size, b.size)) * 0.55;
}
function trigrams(v) {
  const c = normalizeMemoryText(v).replaceAll(" ", "_");
  const o = new Set(); for (let i = 0; i < c.length - 2; i += 1) o.add(c.slice(i, i + 3));
  return o;
}
function trigramSim(l, r) {
  const a = trigrams(l), b = trigrams(r);
  if (!a.size || !b.size) return 0;
  let ov = 0; for (const g of a) if (b.has(g)) ov += 1;
  return (2 * ov) / (a.size + b.size);
}

/** aliases нейрона из индекс-строки (aliases_json). */
export function rowAliases(row) {
  try { return JSON.parse(row.aliases_json || "[]"); } catch { return []; }
}

export function memorySimilarity(candidate, row) {
  const ct = normalizeMemoryText(candidate.title);
  const rt = normalizeMemoryText(row.title);
  const aliases = rowAliases(row).map(normalizeMemoryText);
  if (ct && (ct === rt || aliases.includes(ct))) return 1;
  const left = [candidate.title, ...(candidate.aliases || []), candidate.text].filter(Boolean).join(" ");
  const right = [row.title, ...rowAliases(row), row.preview || row.summary].filter(Boolean).join(" ");
  let s = tokenSim(left, right) * 0.7 + trigramSim(candidate.title || left, row.title || right) * 0.2;
  if (candidate.kind && candidate.kind === row.kind) s += 0.07;
  if (candidate.domain && candidate.domain === row.domain) s += 0.03;
  if (ct && rt && (ct.includes(rt) || rt.includes(ct))) s += 0.15;
  return Math.max(0, Math.min(1, s));
}

function inScope(row, project) {
  return project && project !== "global" ? (row.project === "global" || row.project === project) : row.project === "global";
}

/**
 * Решает: обновить существующий нейрон или создать новый.
 * explicit target_id → update conf=1. Иначе лучший по similarity ≥ 0.72 → update; иначе create.
 */
export function resolveMemoryTarget(candidate, { project = "global", operation = null } = {}) {
  if (candidate.target_id) {
    const row = getNeuronRow(candidate.target_id);
    if (row) return { operation: "update", id: candidate.target_id, confidence: 1 };
  }
  const rows = allActiveRows({ project }).filter((r) => inScope(r, project));
  let best = null;
  for (const row of rows) {
    const score = memorySimilarity(candidate, row);
    if (!best || score > best.score) best = { score, id: row.id };
  }
  if (operation !== "create" && best && best.score >= UPDATE_THRESHOLD) {
    return { operation: "update", id: best.id, confidence: best.score };
  }
  return { operation: "create", id: null, confidence: best?.score || 0 };
}
