// Индекс нейронов в node:sqlite — быстрый lookup вместо O(n)-скана .md файлов ТИМа.
// Канон — .md на диске; эта таблица + neuron_events_applied строятся из него (rebuildIndex).
import fs from "node:fs";
import path from "node:path";
import { db } from "../db.js";
import { MEM } from "./paths.js";
import { readNoteFile, fileHash } from "./serialize.js";

const HIDDEN_STATUSES = new Set(["rejected", "archived", "superseded"]);

/** UPSERT строки индекса из meta нейрона + путь к файлу. */
export function upsertNeuronRow(meta, file) {
  db.prepare(`INSERT INTO neurons(id, project, kind, domain, status, authority, title, summary, aliases_json,
      updated_at, last_discussed_at, revision, content_hash, path, preview)
    VALUES(@id,@project,@kind,@domain,@status,@authority,@title,@summary,@aliases_json,
      @updated_at,@last_discussed_at,@revision,@content_hash,@path,@preview)
    ON CONFLICT(id) DO UPDATE SET project=@project,kind=@kind,domain=@domain,status=@status,authority=@authority,
      title=@title,summary=@summary,aliases_json=@aliases_json,updated_at=@updated_at,
      last_discussed_at=@last_discussed_at,revision=@revision,content_hash=@content_hash,path=@path,preview=@preview`)
    .run({
      id: meta.id,
      project: meta.project || "global",
      kind: meta.kind,
      domain: meta.domain || null,
      status: meta.status,
      authority: meta.authority,
      title: meta.title || meta.id,
      summary: meta.summary || "",
      aliases_json: JSON.stringify(meta.aliases || []),
      updated_at: meta.updated_at,
      last_discussed_at: meta.last_discussed_at || meta.updated_at,
      revision: Number(meta.revision) || 1,
      content_hash: fileHash(file),
      path: file,
      preview: String(meta.summary || meta.title || "").slice(0, 200),
    });
  // Идемпотентность: зафиксировать применённые события.
  for (const eventId of meta.applied_events || []) {
    db.prepare("INSERT OR IGNORE INTO neuron_events_applied(note_id, event_id) VALUES(?, ?)").run(meta.id, eventId);
  }
  // Граф связей.
  db.prepare("DELETE FROM neuron_relations WHERE note_id = ?").run(meta.id);
  for (const rel of meta.relations || []) {
    if (!rel?.target || !rel?.type) continue;
    db.prepare("INSERT OR IGNORE INTO neuron_relations(note_id, target, type, confidence, source_event) VALUES(?,?,?,?,?)")
      .run(meta.id, rel.target, rel.type, rel.confidence ?? 1, rel.source_event || null);
  }
}

export function getNeuronRow(id) {
  return db.prepare("SELECT * FROM neurons WHERE id = ?").get(id);
}

/** Нейрон по id: строка индекса + распарсенный файл (канон). */
export function findNote(id) {
  const row = getNeuronRow(id);
  if (!row || !row.path || !fs.existsSync(row.path)) return null;
  return readNoteFile(row.path);
}

/** Идемпотентность на входе: нейрон, к которому событие уже применялось. */
export function findNoteByEvent(eventId) {
  if (!eventId) return null;
  const row = db.prepare("SELECT note_id FROM neuron_events_applied WHERE event_id = ? LIMIT 1").get(eventId);
  if (!row) return null;
  return findNote(row.note_id);
}

export function idExists(id) {
  return !!getNeuronRow(id);
}

/** Активные строки индекса в scope (project или global), без скрытых статусов. */
export function allActiveRows({ project = null, includeHidden = false } = {}) {
  const rows = db.prepare("SELECT * FROM neurons").all();
  return rows.filter((r) => {
    if (!includeHidden && HIDDEN_STATUSES.has(r.status)) return false;
    if (project && r.project !== project && r.project !== "global") return false;
    return true;
  });
}

/** Пересканировать все .md на диске → перестроить индекс (self-heal). */
export function rebuildIndex() {
  db.exec("DELETE FROM neurons; DELETE FROM neuron_events_applied; DELETE FROM neuron_relations;");
  let count = 0;
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith(".md")) {
        try { const note = readNoteFile(p); if (note.meta?.id) { upsertNeuronRow(note.meta, p); count += 1; } } catch {}
      }
    }
  };
  for (const root of ["global", "projects"]) walk(path.join(MEM, root));
  return count;
}
