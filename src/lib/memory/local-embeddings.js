// Локальные эмбеддинги — ЕДИНСТВЕННАЯ замена облачного embedTexts() ТИМа.
// transformers.js + multilingual-e5-small (384-dim, знает русский, onnxruntime prebuilt,
// без нативной компиляции). Полный офлайн после первого прогрева (кэш в HF_HOME).
import { CONFIG } from "../config.js";

// Кэш моделей — внутри Тимту, чтобы бэкапился/переживал и был явным.
process.env.HF_HOME = process.env.HF_HOME || CONFIG.modelsDir;

let _pipe = null;
let _loadFailed = false;

async function extractor() {
  if (_pipe) return _pipe;
  if (_loadFailed) return null;
  try {
    const { pipeline, env } = await import("@huggingface/transformers");
    env.cacheDir = CONFIG.modelsDir;
    // После первого прогрева можно закрыть сеть: TIMTU_EMBEDDINGS_OFFLINE=1
    if (process.env.TIMTU_EMBEDDINGS_OFFLINE === "1") env.allowRemoteModels = false;
    _pipe = await pipeline("feature-extraction", "Xenova/multilingual-e5-small", { dtype: "q8" });
    return _pipe;
  } catch (error) {
    _loadFailed = true;
    console.error("[memory] локальная модель эмбеддингов недоступна, откат на лексику:", error.message);
    return null;
  }
}

/** Прогреть модель заранее (при старте моста). true если готова. */
export async function warmupEmbeddings() {
  if (!CONFIG.embeddingsEnabled) return false;
  return (await extractor()) != null;
}

/** true если локальная модель включена и загрузилась. Замена embeddingsAvailable() ТИМа. */
export function embeddingsAvailable() {
  return CONFIG.embeddingsEnabled && !_loadFailed;
}

export const EMBEDDING_MODEL = "xenova-multilingual-e5-small";

/**
 * Массив текстов → массив 384-мерных L2-нормированных векторов (в том же порядке).
 * Сигнатура 1:1 с C:\agent-hub\lib\openai\api.js:embedTexts.
 * kind: "passage" для документов-нейронов, "query" для поискового запроса (контракт E5).
 */
export async function embedTexts(texts, kind = "passage") {
  const ex = await extractor();
  if (!ex) return null; // недоступна — вызывающий откатывается на лексику
  const input = (texts || []).map((t) => `${kind}: ${String(t ?? " ").slice(0, 8000)}`);
  if (!input.length) return [];
  const out = await ex(input, { pooling: "mean", normalize: true });
  return out.tolist();
}

/** Косинус. При normalize:true эквивалентен скалярному произведению. */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) d += a[i] * b[i];
  return d;
}
