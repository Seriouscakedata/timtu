// Садовник таксономии — автономное самообслуживание ассоциаций. ДЕТЕРМИНИРОВАННЫЙ
// (без LLM: вся модельная работа идёт через штатную очередь разметки). Один writer,
// идемпотентные операции, журнал. Порядок задач фиксирован (см. дизайн-синтез).
import { db, metaGet, metaSet, recordEvent } from "../db.js";
import { loadVectors, cosine } from "./embeddings.js";
import { allActiveRows } from "./index-db.js";
import { findNote, attachAssociations } from "./store.js";
import { listTags, resolveTag, enqueueLabeling, LIMITS } from "./associations.js";

const journal = (op, payload) => db.prepare("INSERT INTO assoc_journal(op, payload) VALUES(?,?)").run(op, JSON.stringify(payload).slice(0, 4000));
const HIDDEN = new Set(["rejected", "archived", "superseded"]);

/** Слить тег from → to: алиас-надгробие, перевязка привязок, канон затронутых нейронов. */
function mergeTag(fromId, toId, reason) {
  const from = resolveTag(fromId), to = resolveTag(toId);
  if (!from || !to || from.id === to.id) return { merged: false };
  const bound = db.prepare("SELECT neuron_id, confidence, status FROM assoc_bindings WHERE tag_id=?").all(from.id);
  if (bound.length > 200) { journal("merge_skipped_too_big", { from: from.id, to: to.id, n: bound.length }); return { merged: false, reason: "≤200 инвариант" }; }
  db.exec("BEGIN");
  try {
    for (const b of bound) {
      db.prepare(`INSERT INTO assoc_bindings(neuron_id, tag_id, confidence, status, taxonomy_version, updated_at)
        VALUES(?,?,?,?,?,datetime('now'))
        ON CONFLICT(neuron_id, tag_id) DO UPDATE SET confidence=MAX(assoc_bindings.confidence, excluded.confidence), updated_at=datetime('now')`)
        .run(b.neuron_id, to.id, b.confidence, b.status, Number(metaGet("assoc_taxonomy_version") || 1));
    }
    db.prepare("DELETE FROM assoc_bindings WHERE tag_id=?").run(from.id);
    db.prepare("INSERT OR REPLACE INTO assoc_aliases(old_id, new_id, reason) VALUES(?,?,?)").run(from.id, to.id, reason);
    db.prepare("UPDATE assoc_tags SET status='archived' WHERE id=?").run(from.id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  // Канон затронутых нейронов — лениво, но здесь их немного: правим сразу.
  for (const b of bound) {
    const note = findNote(b.neuron_id);
    if (!note) continue;
    const assoc = (note.meta.associations || []).map((a) => (a.id === from.id ? { ...a, id: to.id } : a));
    const seen = new Set(); const dedup = assoc.filter((a) => !seen.has(a.id) && seen.add(a.id));
    attachAssociations(b.neuron_id, dedup);
  }
  journal("merge_tag", { from: from.id, to: to.id, rebound: bound.length, reason });
  return { merged: true, rebound: bound.length };
}

/** Связность круга: медианная косинусная близость членов к центроиду. */
function circleCohesion(tag) {
  if (!tag.centroid_json) return null;
  let centroid; try { centroid = JSON.parse(tag.centroid_json); } catch { return null; }
  const members = db.prepare("SELECT neuron_id FROM assoc_bindings WHERE tag_id=? AND status='active'").all(tag.id);
  const sims = [];
  for (const m of members) {
    const v = loadVectors().get(m.neuron_id);
    if (v?.vec) sims.push(cosine(centroid, v.vec));
  }
  if (sims.length < 3) return null;
  sims.sort((a, b) => a - b);
  return Math.round(sims[Math.floor(sims.length / 2)] * 1000) / 1000;
}

/** Один полный проход садовника. Идемпотентен; безопасен при повторном запуске. */
export async function runGardener() {
  const report = { at: new Date().toISOString() };

  // 1) Integrity: канон (frontmatter) ↔ индекс привязок. Канон побеждает.
  let healed = 0;
  const liveNeurons = allActiveRows({ includeHidden: true }).filter((r) => !HIDDEN.has(r.status));
  for (const row of liveNeurons) {
    const note = findNote(row.id);
    const canon = (note?.meta?.associations || []).filter((a) => a?.id);
    const indexed = db.prepare("SELECT tag_id, status FROM assoc_bindings WHERE neuron_id=?").all(row.id);
    const canonIds = new Set(canon.map((a) => String(resolveTag(a.id)?.id || a.id)));
    const indexIds = new Set(indexed.map((b) => b.tag_id));
    const mismatch = canon.length !== indexed.length || [...canonIds].some((id) => !indexIds.has(id));
    if (mismatch && canon.length) {
      db.prepare("DELETE FROM assoc_bindings WHERE neuron_id=?").run(row.id);
      for (const a of canon) {
        const t = resolveTag(a.id);
        if (t) db.prepare("INSERT OR IGNORE INTO assoc_bindings(neuron_id, tag_id, confidence, status, taxonomy_version) VALUES(?,?,?,?,?)")
          .run(row.id, t.id, a.conf ?? 0.8, a.status === "weak" ? "weak" : "active", Number(metaGet("assoc_taxonomy_version") || 1));
      }
      healed += 1;
    }
  }
  report.integrityHealed = healed;

  // 2) Бэкфилл: живые не-worklog нейроны без ассоциаций и без job → в очередь разметки.
  let backfilled = 0;
  for (const row of liveNeurons) {
    if (row.kind === "worklog") continue;
    const hasBind = db.prepare("SELECT 1 FROM assoc_bindings WHERE neuron_id=? LIMIT 1").get(row.id);
    if (hasBind) continue;
    if (enqueueLabeling(row.id).queued) backfilled += 1;
    if (backfilled >= 20) break; // бюджет на ночь; хвост — следующей ночью
  }
  report.backfilled = backfilled;

  // 3) Переразметка: weak-привязки старше 7 дней → нейрон в очередь (полная переразметка).
  let requeuedWeak = 0;
  const weakOld = db.prepare(`SELECT DISTINCT neuron_id FROM assoc_bindings
    WHERE status='weak' AND updated_at < datetime('now','-7 days') LIMIT 10`).all();
  for (const w of weakOld) { if (enqueueLabeling(w.neuron_id).queued) requeuedWeak += 1; }
  report.requeuedWeak = requeuedWeak;

  // 4) Склейка синонимов по ЦЕНТРОИДАМ кругов (внутри одного родителя; ≥0.82 → авто-слияние меньшего).
  let merged = 0;
  const candidates = [];
  const tagsWithCentroid = listTags({}).filter((t) => t.centroid_json && t.status !== "archived");
  for (let i = 0; i < tagsWithCentroid.length; i += 1) {
    for (let j = i + 1; j < tagsWithCentroid.length; j += 1) {
      const a = tagsWithCentroid[i], b = tagsWithCentroid[j];
      if (a.level !== b.level || (a.parent_id || null) !== (b.parent_id || null)) continue;
      try {
        const s = cosine(JSON.parse(a.centroid_json), JSON.parse(b.centroid_json));
        if (s >= 0.82) candidates.push({ a, b, s });
        else if (s >= 0.75) journal("merge_borderline", { a: a.id, b: b.id, sim: Math.round(s * 100) / 100 });
      } catch {}
    }
  }
  for (const { a, b, s } of candidates.slice(0, 3)) { // ≤3 слияний за ночь
    // надгробие: если эту пару сливали/разливали недавно — не трогаем (анти-осцилляция)
    const recent = db.prepare("SELECT 1 FROM assoc_journal WHERE op LIKE 'merge%' AND payload LIKE ? AND at > datetime('now','-90 days')").get(`%${b.id}%`);
    if (recent) continue;
    const [small, big] = a.members <= b.members ? [a, b] : [b, a];
    if (mergeTag(small.id, big.id, `синонимы по центроидам (cos=${Math.round(s * 100) / 100})`).merged) merged += 1;
  }
  report.mergedSynonyms = merged;

  // 5) Сироты L2 (<3 членов, 90 дней без новых привязок) → слить в родителя.
  let orphansMerged = 0;
  for (const t of listTags({ level: 2 })) {
    if (t.status === "archived" || !t.parent_id) continue;
    const cnt = db.prepare("SELECT COUNT(*) c FROM assoc_bindings WHERE tag_id=?").get(t.id).c;
    const freshBind = db.prepare("SELECT 1 FROM assoc_bindings WHERE tag_id=? AND created_at > datetime('now','-90 days') LIMIT 1").get(t.id);
    const oldEnough = db.prepare("SELECT 1 FROM assoc_tags WHERE id=? AND created_at < datetime('now','-90 days')").get(t.id);
    if (cnt < 3 && !freshBind && oldEnough) {
      if (mergeTag(t.id, t.parent_id, "L2-сирота слита в родителя").merged) orphansMerged += 1;
    }
  }
  report.orphansMerged = orphansMerged;

  // 6) Архив пустых тегов (0 привязок > 30 дней); анти-хаб diluted; TTL-промоция/демоция provisional L1.
  let archived = 0, diluted = 0, promoted = 0, demoted = 0;
  const corpus = Math.max(1, liveNeurons.filter((r) => r.kind !== "worklog").length);
  for (const t of listTags({})) {
    if (t.status === "archived") continue;
    const cnt = db.prepare("SELECT COUNT(*) c FROM assoc_bindings WHERE tag_id=?").get(t.id).c;
    if (cnt === 0 && db.prepare("SELECT 1 FROM assoc_tags WHERE id=? AND created_at < datetime('now','-30 days')").get(t.id) && !SEED_GUARD.has(t.id)) {
      db.prepare("UPDATE assoc_tags SET status='archived' WHERE id=?").run(t.id); archived += 1; journal("archive_empty", { id: t.id }); continue;
    }
    if (t.level === 1) {
      const share = cnt / corpus;
      if (share > LIMITS.dilutedShare && cnt >= 8 && t.status !== "diluted") {
        db.prepare("UPDATE assoc_tags SET status='diluted' WHERE id=?").run(t.id); diluted += 1; journal("diluted", { id: t.id, share: Math.round(share * 100) / 100 });
      }
      if (t.status === "provisional") {
        const mature = db.prepare("SELECT 1 FROM assoc_tags WHERE id=? AND created_at < datetime('now','-14 days')").get(t.id);
        if (mature && cnt >= 5) { db.prepare("UPDATE assoc_tags SET status='active', promoted_at=datetime('now') WHERE id=?").run(t.id); promoted += 1; journal("promote_l1", { id: t.id, members: cnt }); }
        else if (mature && cnt < 5) {
          // демоция: членов переклеиваем на ближайшую активную сферу по центроиду
          let target = null;
          if (t.centroid_json) {
            try {
              const c = JSON.parse(t.centroid_json);
              let best = null;
              for (const o of listTags({ level: 1 }).filter((x) => x.status === "active" && x.centroid_json)) {
                const s = cosine(c, JSON.parse(o.centroid_json)); if (!best || s > best.s) best = { id: o.id, s };
              }
              target = best?.id || null;
            } catch {}
          }
          if (target) { mergeTag(t.id, target, "TTL-демоция provisional L1"); demoted += 1; }
          else { db.prepare("UPDATE assoc_tags SET status='archived' WHERE id=?").run(t.id); demoted += 1; journal("demote_archive_l1", { id: t.id }); }
        }
      }
    }
  }
  report.archived = archived; report.diluted = diluted; report.promotedL1 = promoted; report.demotedL1 = demoted;

  // 7) Пересчёт счётчиков ОТ ИСТИНЫ (active-привязки живых нейронов).
  for (const t of listTags({ includeArchived: true })) {
    const cnt = db.prepare(`SELECT COUNT(*) c FROM assoc_bindings b JOIN neurons n ON n.id=b.neuron_id
      WHERE b.tag_id=? AND b.status='active' AND n.status NOT IN ('rejected','archived','superseded')`).get(t.id).c;
    db.prepare("UPDATE assoc_tags SET members=? WHERE id=?").run(cnt, t.id);
  }

  // 8) Health-метрики + связность кругов.
  const cohesions = listTags({ level: 2 }).map((t) => circleCohesion(t)).filter((c) => c != null);
  report.medianCohesion = cohesions.length ? cohesions.sort((a, b) => a - b)[Math.floor(cohesions.length / 2)] : null;
  report.tagsTotal = listTags({}).length;
  report.jobsPending = db.prepare("SELECT COUNT(*) c FROM assoc_jobs WHERE status='pending'").get().c;
  recordEvent(null, "assoc_gardener", report);
  metaSet("assoc_gardener_last", report.at);
  journal("gardener_run", report);
  return report;
}

// Посеянные сферы не архивируем даже пустыми (намеренная структура владельца).
const SEED_GUARD = new Set(["t_zdorovye", "t_dom-interer", "t_finansy", "t_semya", "t_rabota", "t_startapy", "t_hobbi", "t_timtu", "t_obuchenie"]);

/** Запускать не чаще раза в ~20 часов (переживает рестарты через meta). */
export async function maybeRunGardener() {
  const last = metaGet("assoc_gardener_last");
  if (last && (Date.now() - new Date(last).getTime()) < 20 * 3600 * 1000) return { skipped: "recent" };
  return runGardener();
}
