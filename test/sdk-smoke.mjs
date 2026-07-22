import { query } from '@anthropic-ai/claude-agent-sdk';
const q = query({ prompt: 'Ответь ровно одним словом: готов', options: { model: 'claude-haiku-4-5-20251001', maxTurns: 1, allowedTools: [], cwd: 'C:/timtu' } });
for await (const msg of q) {
  if (msg.type === 'system' && msg.subtype === 'init') console.log('INIT model:', msg.model);
  if (msg.type === 'result') { console.log('RESULT:', JSON.stringify(msg.result).slice(0,120), '| turns:', msg.num_turns, '| session:', msg.session_id); }
}
