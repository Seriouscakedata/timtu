// Сериализация нейрона: gray-matter (YAML frontmatter + markdown-тело) + атомарная запись.
// Порт store.js:217-222,378 ТИМа. atomicWrite (tmp+rename) критичен на Windows — НЕ упрощать.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import matter from "gray-matter";

/** Атомарная запись: mkdir → tmp → rename (rename атомарен на одной ФС; читатель не видит полуфайл). */
export function atomicWrite(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(2).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, contents);
  fs.renameSync(tmp, file);
}

/** Прочитать нейрон-файл → { meta, body }. */
export function readNoteFile(file) {
  const raw = fs.readFileSync(file, "utf8");
  const parsed = matter(raw);
  return { meta: parsed.data, body: parsed.content, file };
}

/** Записать нейрон-файл из { meta, body }. */
export function writeNoteFile(file, meta, body) {
  atomicWrite(file, matter.stringify(body, meta));
}

/** sha256 содержимого файла, 16 hex — версия нейрона на диске (порт fileHash). */
export function fileHash(file) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}
