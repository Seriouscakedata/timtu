// Гибридный поиск памяти — порт search.js ТИМа. Лексика + семантика (косинус).
// combined = lexical + cosine*SEM_WEIGHT; нейрон допускается если lexical≥4 ИЛИ semantic≥порог.
// Граф-расширение: соседи топ-результатов по связям (кроме belongs-to) подтягиваются с причиной.
import { db } from "../db.js";
import { allActiveRows } from "./index-db.js";
import { memorySimilarity, memoryTokens, normalizeMemoryText, rowAliases } from "./resolver.js";
import { cosine, loadVectors } from "./embeddings.js";

const SEM_WEIGHT = 22;
// e5-small даёт плотные косинусы → порог выше OpenAI-варианта ТИМа (0.5). Калибруется по данным.
const SEM_ADMIT = 0.78;
const LEXICAL_ADMIT = 4;
// Ранг авторитета — tie-breaker при равном score: подтверждённое владельцем важнее догадки.
const AUTH_RANK = { user_approved: 5, verified_result: 4, project_source: 3, external_source: 2, agent_proposal: 1, background_summary: 0 };

function inScope(row, project) {
  return project && project !== "global" ? (row.project === "global" || row.project === project) : row.project === "global";
}

/** Лексический балл нейрона против запроса (порт directScore, без деталей — их нет в индексе). */
function directScore(query, row) {
  const nq = normalizeMemoryText(query);
  const title = normalizeMemoryText(row.title);
  const aliases = rowAliases(row).map(normalizeMemoryText);
  const titleTokens = new Set(memoryTokens([row.title, ...rowAliases(row)].join(" ")));
  const previewTokens = new Set(memoryTokens(row.preview || row.summary || ""));
  const queryTokens = memoryTokens(query);
  let score = 0;
  if (String(query || "").trim() === row.id) score += 100; // точный id — прямой lookup
  if (nq && nq === title) score += 30;
  if (nq && aliases.includes(nq)) score += 28;
  if (nq && title && (title.includes(nq) || nq.includes(title))) score += 10;
  for (const t of queryTokens) {
    if (titleTokens.has(t)) score += 6;
    else if (previewTokens.has(t)) score += 2;
  }
  score += memorySimilarity({ title: query, text: query, aliases: [] }, row) * 12;
  return score;
}

/**
 * Поиск нейронов по запросу.
 * @param {number[]|null} queryVector — вектор запроса (embedQuery); null → чистая лексика.
 * @returns rows[] с полями {id, title, summary, kind, project, score, lexical, semantic, reason}
 */
export function searchMemory(query, { project = null, includeHidden = false, limit = 8, queryVector = null } = {}) {
  const rows = allActiveRows({ project, includeHidden }).filter((r) => inScope(r, project));
  const vectors = queryVector ? loadVectors() : null;
  const scored = [];
  for (const row of rows) {
    const lexical = directScore(query, row);
    let semantic = 0;
    if (queryVector && vectors) {
      const cached = vectors.get(row.id);
      if (cached?.vec) semantic = cosine(queryVector, cached.vec);
    }
    const combined = lexical + semantic * SEM_WEIGHT;
    const admitted = lexical >= LEXICAL_ADMIT || semantic >= SEM_ADMIT;
    if (!admitted) continue;
    scored.push({
      id: row.id, title: row.title, summary: row.summary, kind: row.kind, project: row.project,
      status: row.status, authority: row.authority, score: combined, lexical: Math.round(lexical * 10) / 10, semantic: Math.round(semantic * 1000) / 1000,
      reason: semantic >= SEM_ADMIT && lexical < LEXICAL_ADMIT ? "semantic" : semantic > 0 ? "hybrid" : "lexical",
    });
  }
  // При равном score выше — более авторитетное (подтверждённое владельцем > догадка Тимту).
  scored.sort((a, b) => b.score - a.score || (AUTH_RANK[b.authority] ?? 0) - (AUTH_RANK[a.authority] ?? 0));
  const top = scored.slice(0, limit);

  // Граф-расширение: соседи 3 лучших по типизированным связям (кроме belongs-to).
  // «Вспомнил идею → подтянул её зависимости/варианты», даже если те не совпали с запросом.
  const byId = new Map(rows.map((r) => [r.id, r]));
  const have = new Set(top.map((r) => r.id));
  const expansions = [];
  for (const hit of top.slice(0, 3)) {
    const edges = db.prepare(`SELECT target AS other, type FROM neuron_relations WHERE note_id = ? AND type != 'belongs-to'
      UNION SELECT note_id AS other, type FROM neuron_relations WHERE target = ? AND type != 'belongs-to'`).all(hit.id, hit.id);
    for (const e of edges.slice(0, 4)) {
      if (have.has(e.other)) continue;
      const row = byId.get(e.other);
      if (!row) continue; // не активен / вне скоупа
      have.add(e.other);
      expansions.push({
        id: row.id, title: row.title, summary: row.summary, kind: row.kind, project: row.project,
        status: row.status, score: hit.score * 0.5, lexical: 0, semantic: 0,
        reason: `graph:${e.type}→${hit.title?.slice(0, 30) || hit.id}`,
      });
    }
  }
  return [...top, ...expansions].slice(0, limit + 3);
}
