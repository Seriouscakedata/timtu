// Публикация снапшота Тимту на GitHub: только публичный комплект, без внутренностей.
// Запуск: node scripts/publish-snapshot.mjs [--push]
// Без --push собирает коммит в ветке public-snapshot и показывает, что вошло; с --push — публикует.
//
// НЕ уходит наружу (внутреннее): SELF_MAP.md (карта кода с хрониками этой машины) и её
// тесты, разовые миграционные скрипты. Секреты (config.local.json, data/, .codex-home/)
// не уходят никогда — они вне git. Публичная история — ОДИН свежий orphan-коммит:
// прошлые снапшоты не остаются в истории репозитория.
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WT = path.resolve(ROOT, "..", "timtu-wt", "public-snapshot-build");
const REPO_URL = "https://github.com/Seriouscakedata/timtu.git";
const INTERNAL = ["SELF_MAP.md", "test/selfmap.mjs", "test/selfmap-recall.mjs", "scripts/rework-skills.mjs"];
const PUSH = process.argv.includes("--push");

const git = (args, cwd = ROOT) => execSync(`git ${args}`, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

// Свежий worktree на ветке public-snapshot (пересоздаём начисто).
try { git(`worktree remove --force "${WT}"`); } catch {}
try { git("branch -D public-snapshot"); } catch {}
git(`worktree add "${WT}" --detach master`);
git("checkout --orphan public-snapshot", WT);

// Публичный комплект = master минус внутреннее. -f: после orphan-checkout всё «staged».
for (const f of INTERNAL) {
  try { git(`rm -rfq -- "${f}"`, WT); } catch (e) { console.warn(`не удалил ${f}: ${String(e.stderr || e.message).slice(0, 120)}`); }
}
// README: убрать ссылку на невключённую карту.
const readmePath = path.join(WT, "README.md");
let readme = fs.readFileSync(readmePath, "utf8");
const beforeLen = readme.length;
readme = readme.replace(" и карте кода [SELF_MAP.md](SELF_MAP.md)", "");
if (readme.length === beforeLen) console.warn("ВНИМАНИЕ: ссылка на SELF_MAP в README не найдена — проверь текст");
fs.writeFileSync(readmePath, readme);
git("add -A", WT);

// Контроль: наружу не должно уйти личное/внутреннее. Ищем ЗНАЧЕНИЯ секретов
// (не упоминания имён файлов) и личные пути. Сам сканер не сканируем (его regex-исходники).
const tracked = git("ls-files", WT).split("\n");
const leaks = [];
for (const f of tracked) {
  if (INTERNAL.includes(f)) leaks.push(`${f} (внутренний файл)`);
  if (f === "scripts/publish-snapshot.mjs") continue;
  const body = fs.readFileSync(path.join(WT, f), "utf8");
  if (/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/.test(body)) leaks.push(`${f} (похоже на telegram-токен)`);
  if (/sk-proj-[A-Za-z0-9_-]{20,}|tvly-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}/.test(body)) leaks.push(`${f} (похоже на API-ключ)`);
  if (/C:\\+Users\\+[a-z]/i.test(body)) leaks.push(`${f} (личный путь пользователя)`);
}
if (leaks.length) {
  console.error("ПУБЛИКАЦИЯ ОСТАНОВЛЕНА, утечки:\n" + leaks.join("\n"));
  process.exit(1);
}

const stamp = new Date().toISOString().slice(0, 10);
// --msg "текст" → описательное сообщение снапшота (пояснения — в CHANGELOG.md).
const msgIdx = process.argv.indexOf("--msg");
const msg = msgIdx > 0 && process.argv[msgIdx + 1] ? process.argv[msgIdx + 1] : `Тимту — публичный снапшот ${stamp}`;
git(`commit -m "${msg.replace(/"/g, "'")}"`, WT);
console.log(`Снапшот собран: ${tracked.length} файлов, коммит ${git("rev-parse --short HEAD", WT)}`);

if (PUSH) {
  // Единственный коммит в публичной истории: прошлые снапшоты затираются намеренно.
  git(`push --force "${REPO_URL}" public-snapshot:main`, WT);
  console.log("Опубликовано: main ← public-snapshot (история из одного коммита)");
} else {
  console.log("Сухой прогон. Публикация: node scripts/publish-snapshot.mjs --push");
}
git(`worktree remove --force "${WT}"`);
