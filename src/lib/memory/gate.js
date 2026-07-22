// Гейт памяти — порт gate.js ТИМа. Роутер решает нужду (memory_mode), гейт собирает контекст.
// none → память не грузится (быстрый путь смолтока).
import { buildContext, DISABLED_CONTEXT } from "./context.js";
import { recordEvent } from "../db.js";

/** Валидация полей памяти из вердикта роутера. */
export function memoryGateFromRouting(verdict) {
  const mode = ["none", "focused", "deep"].includes(verdict?.memory_mode) ? verdict.memory_mode : "none";
  const query = String(verdict?.memory_query || "").slice(0, 500).trim();
  if (mode !== "none" && !query) return { mode: "none", query: "" };
  return { mode, query };
}

/**
 * Подготовить контекст памяти для планировщика/ответчика.
 * @returns {{ text, used, mode }}
 */
export async function preparePlannerMemory({ mode = "none", query = "", project = null, strict = false } = {}) {
  if (mode === "none" || !query) {
    recordEvent(null, "memory_skipped", { mode });
    return { ...DISABLED_CONTEXT };
  }
  const ctx = await buildContext({ mode, query, project, strict });
  // top-скор пишем всегда — по нему калибруется порог «реального совпадения» из реальных данных.
  recordEvent(null, ctx.used.length ? "memory_retrieved" : "memory_empty", { mode, strict, query: query.slice(0, 80), used: ctx.used.length, top: Math.round((ctx.top || 0) * 1000) / 1000 });
  return ctx;
}
