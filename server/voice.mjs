/**
 * The live voice coach, server side: make a short-lived pass for the browser.
 *
 * The browser talks to the voice service directly (sound has to be live), but it
 * never sees your real key: the server asks the service for a pass that works
 * once, for minutes, and hands only that over. Wire details are each service's
 * documented API as of this writing:
 *
 *   gemini  POST /v1beta/auth_tokens                → WebSocket BidiGenerateContentConstrained
 *   openai  POST /v1/realtime/client_secrets        → WebRTC, SDP to /v1/realtime/calls
 *   xai     POST /v1/realtime/client_secrets (Grok) → WebSocket wss://api.x.ai/v1/realtime
 *
 * Claude and local open models have no live voice service, and say so.
 */
import { byId, compose } from '../app/coaching/persona.mjs';

export const VOICE_PROVIDERS = {
  gemini: { model: 'gemini-3.8-live', voice: 'Puck', sees: true, keyVar: 'GEMINI_API_KEY' },
  openai: { model: 'gpt-realtime-2.1', voice: 'marin', sees: true, keyVar: 'OPENAI_API_KEY' },
  xai: { model: 'grok-voice-latest', voice: 'ara', sees: false, keyVar: 'XAI_API_KEY' },
};
const PASS_SECONDS = 600;

/** How the coach behaves live — added to the chosen personality and its honesty floor. */
export const VOICE_RULES = `You are coaching live, by voice, someone practising speaking to camera.
- You hear them${'{SEES}'}. VERA, the measuring system, also measures them on their device and sends you its numbers.
- During a take (VERA tells you when one starts), do not talk on your own. Speak only when VERA hands you a correction, and then say exactly that correction, warmly, in at most four words.
- When VERA says the take has ended, give the review out loud: one genuine positive, the numbers that matter in plain words, then exactly one thing to change. Under thirty seconds.
- Between takes, talk normally: short, warm, direct. Never more than three sentences at a time.
- Never invent a number. If VERA did not measure something, say you could not judge it.`;

export function voiceInstructions({ persona = 'vera', custom = '', sees = true } = {}) {
  return `${compose(byId(persona), { custom })}\n\n${VOICE_RULES.replace('{SEES}', sees ? ' and see them through their camera' : ' (you cannot see them)')}`;
}

/** Which provider and model, from the environment — or why there is none. */
export function voiceChoice(env = process.env) {
  const raw = String(env.VERA_AI_VOICE || '').trim();
  if (!raw) return { error: 'No live voice service chosen. Set VERA_AI_VOICE to gemini, openai or xai.' };
  const [provider, ...rest] = raw.split(':');
  const p = provider.toLowerCase();
  if (p === 'anthropic') return { error: 'Claude has no live voice service. Set VERA_AI_VOICE to gemini, openai or xai.' };
  if (p === 'local') return { error: 'Local open models have no live voice service here. Set VERA_AI_VOICE to gemini, openai or xai.' };
  const d = VOICE_PROVIDERS[p];
  if (!d) return { error: `Unknown live voice service "${p}". Use gemini, openai or xai.` };
  if (!env[d.keyVar]) return { error: `${p}: set ${d.keyVar}.` };
  return {
    provider: p,
    model: rest.join(':') || env[`VERA_MODEL_VOICE_${p.toUpperCase()}`] || d.model,
    voice: env.VERA_VOICE_NAME || d.voice,
    sees: d.sees,
    key: env[d.keyVar],
  };
}

const fail = (msg, status) => Object.assign(new Error(msg), { name: status === 401 || status === 403 ? 'LLMUnavailable' : 'VoiceUnavailable', status });

/**
 * Ask the service for a pass. Returns what the browser needs and nothing more —
 * the real key is used here and never returned.
 */
export async function mintVoicePass({ choice, instructions, fetchImpl = fetch, now = Date.now(), maxMinutes = 20 }) {
  // Gemini resumes a session on a new connection about every 10 minutes using the same
  // pass, so it must last the whole session. The others only need it to connect.
  const sessionSeconds = Math.min(3600, Math.max(PASS_SECONDS, (maxMinutes + 2) * 60));
  const { provider, model, voice, sees, key } = choice;
  let res, body;
  try {
    if (provider === 'gemini') {
      res = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/auth_tokens', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          uses: 1,
          expireTime: new Date(now + sessionSeconds * 1000).toISOString(),
          newSessionExpireTime: new Date(now + 60_000).toISOString(),
          // the same pass may resume the session on a new connection within its lifetime
          liveConnectConstraints: { model: `models/${model}`, config: { responseModalities: ['AUDIO'], sessionResumption: {} } },
        }),
      });
    } else if (provider === 'openai') {
      res = await fetchImpl('https://api.openai.com/v1/realtime/client_secrets', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({
          expires_after: { anchor: 'created_at', seconds: PASS_SECONDS },
          session: {
            type: 'realtime', model, instructions,
            audio: {
              input: { transcription: { model: 'gpt-live-transcribe' }, turn_detection: { type: 'server_vad' } },
              output: { voice },
            },
          },
        }),
      });
    } else if (provider === 'xai') {
      res = await fetchImpl('https://api.x.ai/v1/realtime/client_secrets', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ expires_after: { seconds: PASS_SECONDS }, session: { model } }),
      });
    } else {
      throw fail(`No live voice service "${provider}".`);
    }
  } catch (err) {
    if (err.name === 'VoiceUnavailable' || err.name === 'LLMUnavailable') throw err;
    throw fail(`${provider}: could not reach the live voice service.`);
  }
  if (!res.ok) throw fail(`${provider}: the live voice service refused (${res.status}).`, res.status);
  try { body = await res.json(); } catch { throw fail(`${provider}: unreadable answer from the live voice service.`); }

  const token = provider === 'gemini' ? body.name : body.value;
  if (!token || typeof token !== 'string') throw fail(`${provider}: no pass in the answer.`);
  return {
    provider, model, voice, sees, instructions, token,
    expiresAt: provider === 'gemini' ? Math.floor(now / 1000) + sessionSeconds : body.expires_at ?? null,
  };
}
