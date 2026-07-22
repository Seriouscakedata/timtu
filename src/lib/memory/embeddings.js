// Векторный слой памяти — порт lib/memory/embeddings.js ТИМа, embedTexts → локальная модель.
// Аддитивен: модель недоступна → поиск работает на лексике. Сайдкар generated/embeddings.jsonl
// по content_hash: изменился нейрон → пересчитывается только он. Долгоживущий процесс — Map в памяти.
import fs from "node:fs";
import path from "node:path";
import { EMBEDDINGS_FILE, GENERATED_DIR } from "./paths.js";
import { embedTexts, cosine, embeddingsAvailable, EMBEDDING_MODEL } from "./local-embeddings.js";
import { recordEvent } from "../db.js";

export { cosine, embeddingsAvailable };

let _memCache = null; // Map<id,{id,hash,model,vec}> — грузится один раз при первом обращении

/** Текст нейрона для эмбеддинга: заголовок + алиасы + summary (детали — из индекса нет, упрощено). */
export function noteEmbedText(row) {
  const aliases = (() => { try { return JSON.parse(row.aliases_json || "[]"); } catch { return []; } })();
  return [row.title, aliases.join(" "), row.summary || row.preview || ""].filter(Boolean).join("\n").slice(0, 6000);
}

export function loadVectors() {
  if (_memCache) return _memCache;
  const map = new Map();
  try {
    for (const line of fs.readFileSync(EMBEDDINGS_FILE, "utf8").trim().split("\n")) {
      if (!line) continue;
      const row = JSON.parse(line);
      if (row?.id && Array.isArray(row.vec)) map.set(row.id, row);
    }
  } catch {}
  _memCache = map;
  return map;
}

function saveVectors(map) {
  fs.mkdirSync(GENERATED_DIR, { recursive: true });
  const body = [...map.values()].map((r) => JSON.stringify(r)).join("\n") + "\n";
  const tmp = `${EMBEDDINGS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, "utf8");
  fs.renameSync(tmp, EMBEDDINGS_FILE);
  _memCache = map;
}

/** Инкрементальный пересчёт векторов по content_hash+model; удаление исчезнувших. */
export async function ensureNoteVectors(rows, { batchSize = 32 } = {}) {
  if (!embeddingsAvailable()) return { updated: 0, total: rows.length, skipped: "disabled" };
  const model = EMBEDDING_MODEL;
  const cache = loadVectors();
  const liveIds = new Set(rows.map((r) => r.id));
  let removed = 0;
  for (const id of [...cache.keys()]) if (!liveIds.has(id)) { cache.delete(id); removed += 1; }
  const stale = rows.filter((r) => {
    const c = cache.get(r.id);
    return !c || c.hash !== r.content_hash || c.model !== model;
  });
  let updated = 0;
  for (let i = 0; i < stale.length; i += batchSize) {
    const batch = stale.slice(i, i + batchSize);
    let vecs;
    try {
      vecs = await embedTexts(batch.map(noteEmbedText), "passage");
    } catch (error) {
      recordEvent(null, "memory_embed_failed", { error: String(error?.message || error).slice(0, 200) });
      break;
    }
    if (!vecs) break; // модель недоступна
    batch.forEach((row, j) => {
      if (Array.isArray(vecs[j])) { cache.set(row.id, { id: row.id, hash: row.content_hash, model, vec: vecs[j] }); updated += 1; }
    });
  }
  if (updated || removed) { saveVectors(cache); recordEvent(null, "memory_embedded", { updated, removed, total: cache.size }); }
  return { updated, removed, total: rows.length, cached: cache.size };
}

/** Вектор поискового запроса (префикс query:). null → откат на лексику. */
export async function embedQuery(text) {
  if (!embeddingsAvailable() || !String(text || "").trim()) return null;
  try {
    const vecs = await embedTexts([String(text).slice(0, 6000)], "query");
    return vecs && Array.isArray(vecs[0]) ? vecs[0] : null;
  } catch {
    return null;
  }
}
