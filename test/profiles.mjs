// Регрессия профилей владельцев: раздельные конфиги/каталоги, общие модели,
// обратная совместимость главного профиля, самоправка только у главного.
import path from "node:path";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NODE = process.execPath;
const PROBE = `import("./src/lib/config.js").then(m=>{const C=m.CONFIG;console.log(JSON.stringify({profile:C.profile,isMain:C.isMainProfile,data:C.dataDir,projects:C.projectsDir,models:C.modelsDir,core:C.coreDir,codexHome:C.codexHome}))})`;
const run = (env) => {
  const r = spawnSync(NODE, ["--input-type=module", "-e", PROBE], { cwd: ROOT, encoding: "utf8", env: { ...process.env, TIMTU_PROFILE: "", TIMTU_DATA_DIR: "", TIMTU_MEMORY_DIR: "", TIMTU_CORE_DIR: "", TIMTU_CONFIG: "", ...env } });
  if (r.status !== 0) throw new Error("probe failed: " + r.stderr.slice(0, 300));
  return JSON.parse(r.stdout.trim().split("\n").pop());
};

// [1] Главный профиль (без TIMTU_PROFILE): всё как всегда — data/, projects/, main.
const main = run({});
assert.strictEqual(main.profile, "main", "профиль по умолчанию — main");
assert.strictEqual(main.isMain, true, "главный профиль");
assert(main.data.endsWith(path.sep + "data") && main.projects.endsWith(path.sep + "projects"), "пути главного без суффикса");
console.log("[1] главный профиль обратно совместим: OK");

// [2] Профиль twin: свой конфиг, каталоги с суффиксом, ОБЩИЕ модели.
const twinCfg = path.join(ROOT, "config.twin.json");
fs.writeFileSync(twinCfg, JSON.stringify({ telegramToken: "test-token", models: { light: { engine: "codex", model: "m", effort: "low" }, default: { engine: "codex", model: "m", effort: "medium" }, deep: { engine: "codex", model: "m", effort: "high" } }, dashboardPort: 8456 }));
try {
  const twin = run({ TIMTU_PROFILE: "twin" });
  assert.strictEqual(twin.profile, "twin", "профиль twin");
  assert.strictEqual(twin.isMain, false, "twin — не главный");
  assert(twin.data.endsWith("data-twin"), `data-twin (${twin.data})`);
  assert(twin.projects.endsWith("projects-twin"), "projects-twin");
  assert(twin.core.includes("data-twin"), "core внутри data-twin");
  assert(twin.codexHome.endsWith(".codex-home-twin"), "codex-home свой");
  assert.strictEqual(twin.models, main.models, "модели ОБЩИЕ (один кэш на диске)");
  assert.notStrictEqual(twin.data, main.data, "данные раздельны");
  console.log("[2] профиль twin изолирован, модели общие: OK");

  // [3] Профиль без конфиг-файла — честная ошибка с именем файла.
  const r = spawnSync(NODE, ["--input-type=module", "-e", PROBE], { cwd: ROOT, encoding: "utf8", env: { ...process.env, TIMTU_PROFILE: "nobody", TIMTU_CONFIG: "", TIMTU_DATA_DIR: "" } });
  assert(r.status !== 0 && /config\.nobody\.json/.test(r.stderr), "понятная ошибка про config.nobody.json");
  console.log("[3] отсутствие конфига профиля — честная ошибка: OK");

  // [4] Кривое имя профиля отвергается (пути строятся из имени — никаких «../»).
  const bad = spawnSync(NODE, ["--input-type=module", "-e", PROBE], { cwd: ROOT, encoding: "utf8", env: { ...process.env, TIMTU_PROFILE: "../evil", TIMTU_CONFIG: "" } });
  assert(bad.status !== 0 && /латиница/.test(bad.stderr), "валидация имени профиля");
  console.log("[4] валидация имени профиля: OK");
} finally {
  try { fs.unlinkSync(twinCfg); } catch {}
  try { fs.rmSync(path.join(ROOT, "data-twin"), { recursive: true, force: true }); } catch {}
  try { fs.rmSync(path.join(ROOT, ".codex-home-twin"), { recursive: true, force: true }); } catch {}
  try { fs.rmSync(path.join(ROOT, "tasks-workspace-twin"), { recursive: true, force: true }); } catch {}
  try { fs.rmSync(path.join(ROOT, "projects-twin"), { recursive: true, force: true }); } catch {}
}

console.log("PROFILES OK");
process.exit(0);
