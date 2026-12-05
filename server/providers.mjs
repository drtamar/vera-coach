/**
 * Every AI behind one interface.
 *
 *   chat({ messages, system?, onText?, signal? }) -> { text, usage: {input, output}, model }
 *   json({ system, user, schema, name?, signal? }) -> { data, usage, model }
 *
 * Adapters:
 *   anthropic — Claude through the official SDK (server/llm.mjs builds the client)
 *   openai, xai, local — the OpenAI-compatible Chat Completions API. Grok's API
 *                         speaks it, and so do Ollama and vLLM for open models
 *                         (Llama, Qwen, …), pointed at by VERA_LOCAL_BASE_URL.
 *   gemini — Google's generateContent REST API
 *
 * Which adapter serves which task is configuration (VERA_AI_CHAT, VERA_AI_REVIEW,
 * VERA_AI_GENERATE, VERA_AI_RESEARCH as "provider" or "provider:model"), so they
 * can be compared on real sessions. Keys live only in the server's environment.
 *
 * Failures map onto the project's own errors (server/llm.mjs): LLMUnavailable
 * (no key, bad key, unknown model), LLMRefused (the model declined), LLMMalformed
 * (truncated or unparseable), and `retryable` errors for rate limits and outages.
 */
import { createClient, LLMUnavailable, LLMRefused, LLMMalformed, askForJSON } from './llm.mjs';

/* Defaults are the providers' own documented examples as of this writing; set
   VERA_MODEL_<PROVIDER> to choose another. Check each provider's model list. */
export const DEFAULT_MODELS = {
  anthropic: 'claude-opus-5-5',
  openai: 'gpt-6.2-astra',
  xai: 'grok-4.7',
  gemini: 'gemini-3.8-flash',
  local: null,                      // whatever your local server runs: set VERA_MODEL_LOCAL
};
const BASE_URLS = {
  openai: 'https://api.openai.com/v1',
  xai: 'https://api.x.ai/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};
const KEY_VARS = { anthropic: 'ANTHROPIC_API_KEY', openai: 'OPENAI_API_KEY', xai: 'XAI_API_KEY', gemini: 'GEMINI_API_KEY', local: 'VERA_LOCAL_API_KEY' };
export const TASKS = ['chat', 'review', 'generate', 'research'];
const TIMEOUT_MS = 180_000;

/* ---------------- errors ---------------- */

function httpError(provider, status, detail = '') {
  const tail = detail ? ` ${String(detail).slice(0, 200)}` : '';
  if (status === 401 || status === 403) return new LLMUnavailable(`${provider}: the key was refused (${status}). Check ${KEY_VARS[provider]}.${tail}`);
  if (status === 404) return new LLMUnavailable(`${provider}: model not found (404). Check VERA_MODEL_${provider.toUpperCase()}.${tail}`);
  if (status === 429) return Object.assign(new Error(`${provider}: rate limited.`), { name: 'LLMRateLimited', retryable: true });
  if (status >= 500) return Object.assign(new Error(`${provider}: upstream error ${status}.`), { name: 'LLMUpstream', retryable: true });
  return Object.assign(new Error(`${provider}: request rejected (${status}).${tail}`), { name: 'LLMBadRequest', status });
}
const withTimeout = (signal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS);

/** Lines of `data:` payloads from a server-sent-events response body. */
export async function* sseData(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) yield line.slice(5).trimStart();
    }
  }
  if (buf.startsWith('data:')) yield buf.slice(5).trimStart();
}

function checkMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) throw new LLMMalformed('No messages to send.', null);
  for (const m of messages) {
    if (!['user', 'assistant'].includes(m?.role) || typeof m.content !== 'string') throw new LLMMalformed('Messages must be {role: user|assistant, content: string}.', null);
  }
  if (messages[0].role !== 'user') throw new LLMMalformed('The first message must be from the user.', null);
}

/* ---------------- Claude ---------------- */

export function anthropicAdapter({ model = DEFAULT_MODELS.anthropic, client = null, effort = 'medium' } = {}) {
  const get = async () => client || await createClient({ platform: 'anthropic' });
  return {
    name: 'anthropic', model,
    async chat({ messages, system, onText, signal }) {
      checkMessages(messages);
      const c = await get();
      let stream, final;
      try {
        // Opus 5.5: thinking is always on (adaptive); effort defaults to medium, so it is set
        // explicitly. Server-side fallbacks re-run a declined request on another Claude model.
        stream = c.beta.messages.stream({
          model, max_tokens: 64000,
          thinking: { type: 'adaptive' },
          output_config: { effort },
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          ...(system ? { system } : {}),
          messages,
        }, { signal: withTimeout(signal) });
        if (onText) stream.on('text', delta => onText(delta));
        final = await stream.finalMessage();
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
        if (Number.isInteger(err?.status)) throw httpError('anthropic', err.status, err.message);
        throw err;
      }
      if (final.stop_reason === 'refusal') throw new LLMRefused(final.stop_details?.explanation || 'The model declined this request.', final.stop_details?.category ?? null);
      const text = (final.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
      return { text, usage: { input: final.usage?.input_tokens ?? 0, output: final.usage?.output_tokens ?? 0 }, model: final.model || model };
    },
    async json({ system, user, schema }) {
      const c = await get();
      const r = await askForJSON({ client: c, system, user, schema, model, platform: 'anthropic' });
      return { data: r.data, usage: { input: r.usage?.input_tokens ?? 0, output: r.usage?.output_tokens ?? 0 }, model: r.model || model };
    },
  };
}

/* ---------------- OpenAI-compatible: OpenAI, Grok, local open models ---------------- */

export function openaiCompatibleAdapter({ name, baseUrl, apiKey, model, fetchImpl = fetch, usageInStream = true }) {
  if (!model) throw new LLMUnavailable(`${name}: no model set. Set VERA_MODEL_${name.toUpperCase()}.`);
  const headers = { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
  const toMessages = (system, messages) => [...(system ? [{ role: 'system', content: system }] : []), ...messages];
  const post = async (body, signal) => {
    let res;
    try {
      res = await fetchImpl(`${baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal: withTimeout(signal) });
    } catch (err) {
      if (signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      throw Object.assign(new Error(`${name}: could not reach ${baseUrl}.`), { name: 'LLMUpstream', retryable: true });
    }
    if (!res.ok) throw httpError(name, res.status, await res.text().catch(() => ''));
    return res;
  };
  const finishCheck = (finish, refusal) => {
    if (refusal) throw new LLMRefused(refusal, null);
    if (finish === 'content_filter') throw new LLMRefused('The model declined this request.', 'content_filter');
  };

  return {
    name, model,
    async chat({ messages, system, onText, signal }) {
      checkMessages(messages);
      const res = await post({ model, messages: toMessages(system, messages), stream: true,
                               ...(usageInStream ? { stream_options: { include_usage: true } } : {}) }, signal);
      let text = '', usage = { input: 0, output: 0 }, finish = null, refusal = '', served = model;
      for await (const data of sseData(res.body)) {
        if (data === '[DONE]') break;
        let chunk; try { chunk = JSON.parse(data); } catch { continue; }
        if (chunk.error) throw httpError(name, 500, chunk.error.message);
        if (chunk.model) served = chunk.model;
        const choice = chunk.choices?.[0];
        const delta = choice?.delta?.content;
        if (delta) { text += delta; onText?.(delta); }
        if (choice?.delta?.refusal) refusal += choice.delta.refusal;
        if (choice?.finish_reason) finish = choice.finish_reason;
        if (chunk.usage) usage = { input: chunk.usage.prompt_tokens ?? 0, output: chunk.usage.completion_tokens ?? 0 };
      }
      finishCheck(finish, refusal);
      return { text, usage, model: served };
    },
    async json({ system, user, schema, name: schemaName = 'result', signal }) {
      const base = { model, messages: toMessages(system, [{ role: 'user', content: user }]) };
      // strict schema first; a server that rejects strict mode gets the schema non-strict,
      // and one that rejects json_schema altogether gets JSON mode with the schema in the prompt
      const formats = [
        { type: 'json_schema', json_schema: { name: schemaName, schema, strict: true } },
        { type: 'json_schema', json_schema: { name: schemaName, schema } },
        { type: 'json_object' },
      ];
      let res, lastErr;
      for (const response_format of formats) {
        const body = { ...base, response_format };
        if (response_format.type === 'json_object') {
          body.messages = toMessages(`${system || ''}\n\nReply with only a JSON object matching this JSON Schema:\n${JSON.stringify(schema)}`.trim(), [{ role: 'user', content: user }]);
        }
        try { res = await post(body, signal); break; }
        catch (err) { lastErr = err; if (err.name !== 'LLMBadRequest') throw err; }
      }
      if (!res) throw lastErr;
      const out = await res.json();
      const choice = out.choices?.[0];
      finishCheck(choice?.finish_reason, choice?.message?.refusal);
      if (choice?.finish_reason === 'length') throw new LLMMalformed('Response hit the token ceiling and is truncated.', null);
      const content = choice?.message?.content || '';
      if (!content.trim()) throw new LLMMalformed('Model returned no content.', out);
      let data;
      try { data = JSON.parse(content); } catch { throw new LLMMalformed('Model output was not valid JSON.', content.slice(0, 500)); }
      return { data, usage: { input: out.usage?.prompt_tokens ?? 0, output: out.usage?.completion_tokens ?? 0 }, model: out.model || model };
    },
  };
}

/* ---------------- Gemini ---------------- */

const GEMINI_BLOCKED = new Set(['SAFETY', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'RECITATION', 'IMAGE_SAFETY']);

export function geminiAdapter({ apiKey, model = DEFAULT_MODELS.gemini, baseUrl = BASE_URLS.gemini, fetchImpl = fetch }) {
  const headers = { 'content-type': 'application/json', 'x-goog-api-key': apiKey };
  const contents = (messages) => messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  const call = async (method, body, signal) => {
    let res;
    try {
      res = await fetchImpl(`${baseUrl}/models/${encodeURIComponent(model)}:${method}`, { method: 'POST', headers, body: JSON.stringify(body), signal: withTimeout(signal) });
    } catch {
      if (signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
      throw Object.assign(new Error('gemini: could not reach the API.'), { name: 'LLMUpstream', retryable: true });
    }
    if (!res.ok) throw httpError('gemini', res.status, await res.text().catch(() => ''));
    return res;
  };
  const blocked = (r) => {
    if (r?.promptFeedback?.blockReason) throw new LLMRefused(`The request was blocked (${r.promptFeedback.blockReason}).`, r.promptFeedback.blockReason);
    const f = r?.candidates?.[0]?.finishReason;
    if (f && GEMINI_BLOCKED.has(f)) throw new LLMRefused(`The model declined (${f}).`, f);
    return f;
  };
  const usageOf = (u) => ({ input: u?.promptTokenCount ?? 0, output: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0) });
  const textOf = (r) => (r?.candidates?.[0]?.content?.parts || []).filter(p => typeof p.text === 'string' && !p.thought).map(p => p.text).join('');

  return {
    name: 'gemini', model,
    async chat({ messages, system, onText, signal }) {
      checkMessages(messages);
      const res = await call('streamGenerateContent?alt=sse', {
        contents: contents(messages),
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      }, signal);
      let text = '', usage = { input: 0, output: 0 }, served = model;
      for await (const data of sseData(res.body)) {
        let chunk; try { chunk = JSON.parse(data); } catch { continue; }
        if (chunk.error) throw httpError('gemini', chunk.error.code || 500, chunk.error.message);
        blocked(chunk);
        const delta = textOf(chunk);
        if (delta) { text += delta; onText?.(delta); }
        if (chunk.usageMetadata) usage = usageOf(chunk.usageMetadata);
        if (chunk.modelVersion) served = chunk.modelVersion;
      }
      return { text, usage, model: served };
    },
    async json({ system, user, schema, signal }) {
      const res = await call('generateContent', {
        contents: contents([{ role: 'user', content: user }]),
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        generationConfig: { responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema } } },
      }, signal);
      const out = await res.json();
      const finish = blocked(out);
      if (finish === 'MAX_TOKENS') throw new LLMMalformed('Response hit the token ceiling and is truncated.', null);
      const content = textOf(out);
      if (!content.trim()) throw new LLMMalformed('Model returned no content.', out);
      let data;
      try { data = JSON.parse(content); } catch { throw new LLMMalformed('Model output was not valid JSON.', content.slice(0, 500)); }
      return { data, usage: usageOf(out.usageMetadata), model: out.modelVersion || model };
    },
  };
}

/* ---------------- configuration ---------------- */

/** "openai" or "openai:some-model" → { provider, model } */
export function parseChoice(value) {
  if (!value) return null;
  const [provider, ...rest] = String(value).trim().split(':');
  return { provider: provider.toLowerCase(), model: rest.join(':') || null };
}

/**
 * Build the adapter for one task from the environment, or explain why not.
 * Returns { adapter } or { error } — never throws, so the server can report
 * "not connected" per task instead of failing to start.
 */
export function adapterFor(task, env = process.env, { fetchImpl = fetch, anthropicClient = null } = {}) {
  const choice = parseChoice(env[`VERA_AI_${task.toUpperCase()}`]) || parseChoice(env.VERA_AI_DEFAULT);
  if (!choice) return { error: `No AI chosen for ${task}. Set VERA_AI_${task.toUpperCase()} (or VERA_AI_DEFAULT) to anthropic, openai, xai, gemini or local.` };
  const { provider } = choice;
  if (!(provider in KEY_VARS)) return { error: `Unknown provider "${provider}". Use anthropic, openai, xai, gemini or local.` };
  const model = choice.model || env[`VERA_MODEL_${provider.toUpperCase()}`] || DEFAULT_MODELS[provider];
  const key = env[KEY_VARS[provider]];
  if (task === 'research' && provider !== 'anthropic') {
    return { error: `Research needs a model with built-in web search; only anthropic is wired for it so far.` };
  }
  try {
    if (provider === 'anthropic') {
      // the SDK also finds an `ant auth login` profile, so a missing env key is not fatal here
      return { adapter: anthropicAdapter({ model, client: anthropicClient }) };
    }
    if (provider === 'gemini') {
      if (!key) return { error: `gemini: set ${KEY_VARS.gemini}.` };
      return { adapter: geminiAdapter({ apiKey: key, model, fetchImpl }) };
    }
    if (provider === 'local') {
      const baseUrl = env.VERA_LOCAL_BASE_URL;
      if (!baseUrl) return { error: 'local: set VERA_LOCAL_BASE_URL to your Ollama or vLLM server, e.g. http://ollama:11434/v1.' };
      return { adapter: openaiCompatibleAdapter({ name: 'local', baseUrl: baseUrl.replace(/\/$/, ''), apiKey: key, model, fetchImpl, usageInStream: false }) };
    }
    if (!key) return { error: `${provider}: set ${KEY_VARS[provider]}.` };
    return { adapter: openaiCompatibleAdapter({ name: provider, baseUrl: BASE_URLS[provider], apiKey: key, model, fetchImpl }) };
  } catch (err) {
    return { error: err.message };
  }
}

/* ---------------- cost ---------------- */

/** USD per million tokens. Claude prices are Anthropic's published first-party rates;
    for other providers set VERA_PRICE_<PROVIDER>="input,output" — prices change often. */
export const KNOWN_PRICES = {
  'claude-opus-5-5': [4, 20], 'claude-sonnet-5-5': [2, 10], 'claude-haiku-5-5': [0.1, 0.5],
  'claude-fable-5-2': [8, 40], 'claude-opus-5': [5, 25], 'claude-sonnet-5': [2, 10],
};
export function priceFor(provider, model, env = process.env) {
  const fromEnv = env[`VERA_PRICE_${String(provider).toUpperCase()}`];
  if (fromEnv) {
    const [i, o] = fromEnv.split(',').map(Number);
    if (Number.isFinite(i) && Number.isFinite(o)) return [i, o];
  }
  return KNOWN_PRICES[model] || null;
}
export function costOf(usage, price) {
  if (!price) return null;
  return (usage.input * price[0] + usage.output * price[1]) / 1e6;
}
