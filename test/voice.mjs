// Регрессия голосового тракта (детерминированная): ffmpeg, декод wav, конфиг.
import path from "node:path";
import { fileURLToPath } from "node:url";
const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data-voice");
process.env.TIMTU_DATA_DIR = DATA;
process.env.TIMTU_MODELS_DIR = "C:/timtu/.models";
process.env.TIMTU_FAKE_TG = "1";
import assert from "node:assert";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
fs.rmSync(DATA, { recursive: true, force: true }); fs.mkdirSync(DATA, { recursive: true });

const { CONFIG } = await import("../src/lib/config.js");
assert("openaiApiKey" in CONFIG && CONFIG.transcriptionModel, "конфиг транскрибации на месте");
const ffmpeg = path.join(CONFIG.selfDir, "node_modules", "ffmpeg-static", "ffmpeg.exe");
assert(fs.existsSync(ffmpeg), "ffmpeg-static установлен");
// синтетический тон → ogg (как голосовое TG) — проверка полного декода без SAPI
const ogg = path.join(DATA, "tone.ogg");
const r = spawnSync(ffmpeg, ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libopus", ogg], { windowsHide: true, encoding: "utf8" });
assert(r.status === 0 && fs.existsSync(ogg), "ffmpeg синтезировал ogg/opus");
console.log("[1] ffmpeg + конфиг: OK");

// приватные шаги декода проверяем через публичный transcribeLocal нельзя (тянет модель) —
// вместо этого валидируем сам wav-конвейер ffmpeg'ом
const wav = ogg + ".16k.wav";
const r2 = spawnSync(ffmpeg, ["-y", "-i", ogg, "-ac", "1", "-ar", "16000", "-f", "wav", wav], { windowsHide: true, encoding: "utf8" });
assert(r2.status === 0, "ogg→wav16k декод работает");
const buf = fs.readFileSync(wav);
assert(buf.indexOf(Buffer.from("data")) > 0 && buf.length > 16000, "wav валиден (~1с PCM)");
console.log("[2] декод ogg/opus → wav 16кГц: OK");
console.log("VOICE OK");
process.exit(0);
