// Транскрибация голосовых — два пути (порт идеи ТИМа + автономный фолбэк):
// (1) есть CONFIG.openaiApiKey → облачная модель как у ТИМа (gpt-4o-mini-transcribe, быстро/точно);
// (2) ключа нет → ЛОКАЛЬНЫЙ Whisper (тот же движок transformers, что и эмбеддинги):
//     офлайн, без ключей и затрат; ffmpeg-static декодирует ogg/opus → wav 16кГц.
// Модель скачивается один раз в CONFIG.modelsDir (как e5-small).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { CONFIG } from "./config.js";

const LOCAL_MODEL = "onnx-community/whisper-small";

function ffmpegPath() {
  // ffmpeg-static — CJS-пакет с бинарём; берём путь без import-магии
  const p = path.join(CONFIG.selfDir, "node_modules", "ffmpeg-static", "ffmpeg.exe");
  if (!fs.existsSync(p)) throw new Error("ffmpeg-static не установлен (npm install)");
  return p;
}

/** Аудио любого формата → wav 16кГц моно (Float32-совместимый для Whisper). */
function toWav16k(inputFile) {
  const out = `${inputFile}.16k.wav`;
  const r = spawnSync(ffmpegPath(), ["-y", "-i", inputFile, "-ac", "1", "-ar", "16000", "-f", "wav", out],
    { windowsHide: true, encoding: "utf8", timeout: 60_000 });
  if (r.status !== 0 || !fs.existsSync(out)) throw new Error(`ffmpeg: не смог декодировать аудио (${(r.stderr || "").slice(-200)})`);
  return out;
}

/** wav (PCM16) → Float32Array для пайплайна ASR. */
function wavToFloat32(file) {
  const buf = fs.readFileSync(file);
  const dataIdx = buf.indexOf(Buffer.from("data"));
  if (dataIdx < 0) throw new Error("wav без data-чанка");
  const pcm = buf.subarray(dataIdx + 8);
  const out = new Float32Array(Math.floor(pcm.length / 2));
  for (let i = 0; i < out.length; i += 1) out[i] = pcm.readInt16LE(i * 2) / 32768;
  return out;
}

let _asr = null;
async function localAsr() {
  if (_asr) return _asr;
  const { pipeline, env } = await import("@huggingface/transformers");
  env.cacheDir = CONFIG.modelsDir;
  env.allowLocalModels = true;
  _asr = await pipeline("automatic-speech-recognition", LOCAL_MODEL, { dtype: "q8" });
  return _asr;
}

async function transcribeLocal(audioFile) {
  const wav = toWav16k(audioFile);
  try {
    const asr = await localAsr();
    const res = await asr(wavToFloat32(wav), {
      language: "russian", task: "transcribe",
      chunk_length_s: 30, stride_length_s: 5,
    });
    const text = String(res?.text || "").trim();
    if (!text) throw new Error("Whisper вернул пустой текст");
    return { text, model: "whisper-small (локально)" };
  } finally { try { fs.unlinkSync(wav); } catch {} }
}

async function transcribeCloud(audioFile) {
  // Всегда отправляем WAV: телеграмные .oga/.opus OpenAI отвергает по расширению
  // (инцидент: облако молча падало → 16с локального Whisper вместо 1-2с облака).
  const wav = toWav16k(audioFile);
  try {
    const form = new FormData();
    form.append("model", CONFIG.transcriptionModel);
    form.append("response_format", "json");
    form.append("file", new Blob([fs.readFileSync(wav)], { type: "audio/wav" }), "voice.wav");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180_000);
    try {
      const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST", body: form, signal: controller.signal,
        headers: { Authorization: `Bearer ${CONFIG.openaiApiKey}` },
      });
      if (!r.ok) throw new Error(`transcriptions HTTP ${r.status}: ${String(await r.text().catch(() => "")).slice(0, 160)}`);
      const data = await r.json();
      const text = String(data.text || "").trim();
      if (!text) throw new Error("пустая транскрипция");
      return { text, model: CONFIG.transcriptionModel };
    } finally { clearTimeout(timer); }
  } finally { try { fs.unlinkSync(wav); } catch {} }
}

/** Транскрибировать файл: облако при ключе, иначе локальный Whisper (облачный сбой → тоже локальный). */
export async function transcribeAudio(audioFile) {
  if (CONFIG.openaiApiKey) {
    try {
      return await transcribeCloud(audioFile);
    } catch (error) {
      // НЕ тихо: причина облачного провала — в журнал (слепая зона стоила 16с на голосовое).
      try {
        const { recordEvent } = await import("./db.js");
        recordEvent(null, "transcribe_cloud_failed", { error: String(error.message).slice(0, 250) });
      } catch {}
    }
  }
  return transcribeLocal(audioFile);
}
