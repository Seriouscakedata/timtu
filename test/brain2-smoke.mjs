process.env.TIMTU_FAKE_TG = "1";
process.env.TIMTU_DATA_DIR = "C:/timtu/data-braintest";
process.env.TIMTU_PROJECTS_DIR = "C:/timtu/data-braintest/projects";
const { routeMessage } = await import("../src/lib/brain.js");
for (const text of [
  "Добавь себе умение отвечать голосом",
  "почини свой роутер, он тупит",
  "сделай лендинг для кофейни, это будет проект",
  "сделай одну картинку с закатом",
]) {
  const v = await routeMessage("9", text);
  const t = v.task || {};
  console.log(`«${text}»\n  kind=${v.kind} self_edit=${t.selfEdit} project=${t.project} path=${t.targetPath} tier=${t.tier}\n`);
}
process.exit(0);
