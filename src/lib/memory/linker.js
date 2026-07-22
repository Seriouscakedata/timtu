// Авто-связи между нейронами по смыслу (related-to). Оживляет граф памяти и граф-поиск.
// Принцип: при записи нейрона находим семантически близкие (косинус ≥ порог) и связываем.
// Детерминированно, локально (эмбеддинги в памяти), без LLM.
import { db } from "../db.js";
import { CONFIG } from "../config.js";
import { loadVectors, cosine } from "./embeddings.js";
import { allActiveRows } from "./index-db.js";
import { attachRelations } from "./store.js";

// worklog — фоновые записи-следы, их в смысловой граф не тянем (шум).
const SKIP_KINDS = new Set(["worklog"]);

/** Связать нейрон с семантически близкими (related-to). Идемпотентно. */
export function autoLinkBySimilarity(noteId) {
  const self = loadVectors().get(noteId);
  if (!self?.vec) return { linked: 0 };
  const selfRow = db.prepare("SELECT kind FROM neurons WHERE id=?").get(noteId);
  if (!selfRow || SKIP_KINDS.has(selfRow.kind)) return { linked: 0 };

  const floor = CONFIG.relSimFloor ?? 0.86;
  const max = CONFIG.relMaxLinks ?? 3;
  const vectors = loadVectors();
  const existing = new Set(db.prepare("SELECT target FROM neuron_relations WHERE note_id=?").all(noteId).map((r) => r.target));

  const scored = [];
  for (const row of allActiveRows({})) {
    if (row.id === noteId || SKIP_KINDS.has(row.kind) || existing.has(row.id)) continue;
    const v = vectors.get(row.id);
    if (!v?.vec) continue;
    const sim = cosine(self.vec, v.vec);
    if (sim >= floor) scored.push({ id: row.id, sim });
  }
  scored.sort((a, b) => b.sim - a.sim);
  const picks = scored.slice(0, max);
  if (!picks.length) return { linked: 0 };
  attachRelations(noteId, picks.map((p) => ({ type: "related-to", target: p.id, confidence: Math.round(p.sim * 100) / 100 })));
  return { linked: picks.length, targets: picks.map((p) => p.id) };
}
