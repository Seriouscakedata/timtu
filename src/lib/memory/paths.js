// Раскладка памяти на диске — порт store.js:13-25,325-340 ТИМа.
// Нейроны-канон = .md (gray-matter), путь по kind/project. kind='skill' → throw (Пломба-2:
// навыки живут только в core/skills и пишутся через skills.js, не как обычные нейроны).
import path from "node:path";
import { CONFIG } from "../config.js";

export const MEM = CONFIG.memoryDir;
export const CORE = CONFIG.coreDir;

// kind нейрона → подкаталог. Порт KIND_DIRS ТИМа.
export const KIND_DIRS = {
  idea: "ideas", fact: "facts", decision: "decisions", invariant: "invariants",
  risk: "risks", test: "tests", "open-question": "open-questions", lesson: "lessons",
  preference: "preferences", self: "self", worklog: "worklog", passport: "passport", glossary: "glossary",
};

export const NEURON_KINDS = Object.keys(KIND_DIRS);

/** encodeURIComponent + '%'→'_' для безопасного сегмента пути (порт safeSegment). */
export function safeSegment(value) {
  return encodeURIComponent(String(value || "")).replace(/%/g, "_");
}

/** Каталог нейрона по project+kind. global-facts нет → в lessons. */
export function noteDir(project, kind) {
  if (kind === "skill") throw new Error("Пломба-2: навыки живут в core/skills, не как обычный нейрон");
  const sub = KIND_DIRS[kind] || "lessons";
  if (project && project !== "global") {
    return path.join(MEM, "projects", safeSegment(project), sub);
  }
  const globalSub = kind === "fact" ? "lessons" : sub; // глобальных facts нет
  return path.join(MEM, "global", globalSub);
}

export const GENERATED_DIR = path.join(MEM, "generated");
export const EMBEDDINGS_FILE = path.join(GENERATED_DIR, "embeddings.jsonl");

// Ядро (переживает «забудь всё»).
export const CORE_SKILLS = path.join(CORE, "skills");
export const CORE_HISTORY = path.join(CORE, "history");
export const CORE_GENESIS = path.join(CORE, "genesis");
export const IDENTITY_FILE = path.join(CORE, "identity.md");
export const RESPONSE_STYLE_FILE = path.join(CORE, "response-style.md");
