// Claude-движок — supervised-задачи с интерактивным гейтом canUseTool.
// Экономия: лимиты Claude ниже Codex, поэтому включается только по маршруту supervised.
// Требует разовой авторизации владельца: npx claude setup-token → CLAUDE_CODE_OAUTH_TOKEN,
// либо вход в бандл-CLI. До этого движок честно сообщает, что выключен.
import { query } from "@anthropic-ai/claude-agent-sdk";
import { CONFIG } from "../lib/config.js";
import { redactText } from "../lib/redact.js";
import { SUBMISSION_SCHEMA, buildTaskPrompt } from "../prompts.js";

let authCheckedOk = null;

/** Дешёвая проверка авторизации (кэшируется на процесс). */
export async function claudeAvailable() {
  if (authCheckedOk != null) return authCheckedOk;
  try {
    const q = query({ prompt: "ping", options: { model: "claude-haiku-4-5-20251001", maxTurns: 1, allowedTools: [], cwd: CONFIG.workspaceDir } });
    for await (const msg of q) {
      if (msg.type === "result") {
        authCheckedOk = !String(msg.result || "").includes("Not logged in");
      }
    }
  } catch {
    authCheckedOk = false;
  }
  return authCheckedOk;
}

/**
 * Запуск supervised-задачи через Agent SDK.
 * canUseTool → gate: спрашиваем владельца в TG про рискованные инструменты.
 */
export async function runClaudeTask({ task, cwd, model, resumeSessionId = null, gate, onProgress = () => {}, signal = null, prompt = null }) {
  const abort = new AbortController();
  if (signal) signal.addEventListener("abort", () => abort.abort(), { once: true });

  const RISKY_TOOLS = new Set(["Bash", "Write", "Edit", "NotebookEdit", "WebFetch"]);
  const finalPrompt = prompt ?? buildTaskPrompt(task);

  const q = query({
    prompt: finalPrompt,
    options: {
      model,
      cwd,
      resume: resumeSessionId || undefined,
      abortController: abort,
      jsonSchema: SUBMISSION_SCHEMA,
      permissionMode: "acceptEdits",
      canUseTool: async (toolName, input) => {
        // Локальные чтения/правки внутри workspace — свободно; рискованное — через гейт.
        if (!RISKY_TOOLS.has(toolName)) return { behavior: "allow", updatedInput: input };
        const summary = redactText(JSON.stringify(input)).slice(0, 300);
        const verdict = await gate.askToolUse(task, toolName, summary);
        return verdict
          ? { behavior: "allow", updatedInput: input }
          : { behavior: "deny", message: "Владелец запретил это действие" };
      },
    },
  });

  let sessionId = resumeSessionId;
  let resultText = "";
  let structured = null;
  for await (const msg of q) {
    if (msg.type === "system" && msg.subtype === "init") sessionId = msg.session_id;
    if (msg.type === "assistant") {
      const toolUse = (msg.message?.content || []).find((b) => b.type === "tool_use");
      if (toolUse) onProgress({ phase: "started", text: toolUse.name, itemType: "tool" });
    }
    if (msg.type === "result") {
      resultText = typeof msg.result === "string" ? msg.result : JSON.stringify(msg.result ?? "");
      structured = msg.structured_output ?? null;
      sessionId = msg.session_id || sessionId;
    }
  }
  let submission = structured;
  if (!submission) {
    try { submission = JSON.parse(resultText); } catch {
      submission = { status: "ok", summary: resultText, files: [], notes: "сдача без схемы", risks: [] };
    }
  }
  return { submission, sessionId, usage: null, rawText: resultText };
}
