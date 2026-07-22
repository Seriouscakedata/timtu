// Роутер: ярус (движок+модель+ризонинг) по тексту задачи. Экономика:
// Codex — дефолт (лимиты выше), deep только для явно тяжёлого, Claude — по явному запросу.
import { CONFIG } from "./config.js";

const DEEP_PATTERN = /(исследу|research|глубок|проанализируй подробно|сравни вариант|презентаци|доклад|отчёт на \d+|стратег)/i;
// Только ЯВНЫЙ запрос маршрута: бары вроде «Claude» в теме задачи — не команда роутеру.
const SUPERVISED_PATTERN = /(через клода|клодом|via claude|под присмотром|supervised)/i;

export function routeTask(text) {
  const value = String(text || "");
  let tier = "default";
  if (DEEP_PATTERN.test(value)) tier = "deep";
  if (SUPERVISED_PATTERN.test(value)) tier = "supervised";
  const model = CONFIG.models[tier] || CONFIG.models.default;
  return { tier, ...model };
}
