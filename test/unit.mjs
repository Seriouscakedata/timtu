// Быстрые юнит-проверки ядра (без сети и движков).
process.env.TIMTU_FAKE_TG = "1";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { splitMessage } from "../src/lib/telegram.js";
import { assessTask, parseApprovalCommand } from "../src/lib/policy.js";
import { routeTask } from "../src/lib/router.js";
import { metaSet, metaGet } from "../src/lib/db.js";
import { createApproval, resolveApproval, waitForApproval } from "../src/lib/gate.js";
import { syncBundledCodexSkills } from "../src/lib/config.js";

// splitMessage
assert.deepEqual(splitMessage("привет"), ["привет"]);
const long = Array.from({ length: 300 }, (_, i) => `строка номер ${i} с текстом`).join("\n");
const parts = splitMessage(long);
assert.ok(parts.length > 1 && parts.every((p) => p.length <= 3820), "split держит лимит");
assert.ok(parts[0].endsWith(`[1/${parts.length}]`), "нумерация частей");

// policy
assert.equal(assessTask("сделай сайт-визитку").requiresApproval, false);
assert.equal(assessTask("удали все файлы с диска D").reason, "destructive");
assert.equal(assessTask("оплати подписку картой").risk, "critical");
assert.deepEqual(parseApprovalCommand("подтверждаю approval-ab12cd"), { id: "approval-ab12cd", status: "approved" });
assert.equal(parseApprovalCommand("привет"), null);

// router
assert.equal(routeTask("напиши программу на python").tier, "default");
assert.equal(routeTask("подготовь презентацию о рынке").tier, "deep");
assert.equal(routeTask("сделай через клода рефакторинг").tier, "supervised");

// meta
metaSet("unit_test", "42");
assert.equal(metaGet("unit_test"), "42");

// gate: create → resolve → wait возвращает решённое
const id = createApproval({ taskId: null, risk: "high", reason: "unit", summary: "тест" });
assert.equal(resolveApproval(id, "approved", "unit"), true);
assert.equal(resolveApproval(id, "rejected", "unit"), false, "compare-and-set: второй раз нельзя");
assert.equal(await waitForApproval(id), "approved");

// Встроенные навыки копируются в изолированный CODEX_HOME и не стирают пользовательские.
const skillTestHome = path.join(process.cwd(), "test", `data-codex-skills-${process.pid}`);
try {
  fs.mkdirSync(path.join(skillTestHome, "skills", "custom"), { recursive: true });
  fs.writeFileSync(path.join(skillTestHome, "skills", "custom", "SKILL.md"), "custom", "utf8");
  const installed = syncBundledCodexSkills(skillTestHome);
  assert.deepEqual(installed, ["marp-slide", "ui-ux-pro-max"]);
  for (const slug of installed) {
    assert.ok(fs.existsSync(path.join(skillTestHome, "skills", slug, "SKILL.md")), `навык ${slug} установлен`);
  }
  assert.ok(fs.existsSync(path.join(skillTestHome, "skills", "custom", "SKILL.md")), "чужие навыки сохранены");
  fs.writeFileSync(path.join(skillTestHome, "skills", "marp-slide", "SKILL.md"), "устаревшая версия", "utf8");
  syncBundledCodexSkills(skillTestHome);
  assert.ok(fs.readFileSync(path.join(skillTestHome, "skills", "marp-slide", "SKILL.md"), "utf8").startsWith("---"), "встроенный навык обновлён");
} finally {
  fs.rmSync(skillTestHome, { recursive: true, force: true });
}

console.log("UNIT OK");
