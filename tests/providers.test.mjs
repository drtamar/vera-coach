/**
 * Every AI provider behind one interface — and one contract each must meet.
 *
 * No network: each adapter talks to a fake that answers in that provider's own
 * documented wire format (OpenAI-style SSE chunks, Gemini SSE responses, the
 * Anthropic SDK's stream object). The same checks then run against all five:
 * streamed text arrives in order, usage is counted, JSON comes back parsed, a
 * refusal is a refusal, a bad key is "unavailable", a rate limit is retryable,
 * truncated JSON is malformed, and cancelling stops the call.
 */
import { anthropicAdapter, openaiCompatibleAdapter, geminiAdapter, adapterFor, parseChoice,
         priceFor, costOf, sseData, DEFAULT_MODELS } from '../server/providers.mjs';
import { generateDrill } from '../server/generate.mjs';
import { readFileSync } from 'node:fs';

const pass = [], fail = [];
const t = (n, c, extra = '') => (c ? pass : fail).push(n + (c ? '' : `  ${extra}`));
const enc = new TextEncoder();
const sseBody = (events) => new ReadableStream({ start(c) { for (const e of events) c.enqueue(enc.encode(e)); c.close(); } });
const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

/* ---------- fakes speaking each wire format ---------- */

function openaiFake(behaviour) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    const b = behaviour(body, calls.length);
    if (b.status) return new Response(b.text || 'error', { status: b.status });
    if (body.stream) {
      const chunks = (b.deltas || []).map(d => `data: ${JSON.stringify({ model: 'served-model', choices: [{ delta: { content: d }, finish_reason: null }] })}\n\n`);
      if (b.refusal) chunks.push(`data: ${JSON.stringify({ choices: [{ delta: { refusal: b.refusal }, finish_reason: 'stop' }] })}\n\n`);
      if (b.finish) chunks.push(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: b.finish }] })}\n\n`);
      chunks.push(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } })}\n\n`, 'data: [DONE]\n\n');
      // split one event across two network chunks, as real streams do
      const joined = chunks.join(''); const mid = Math.floor(joined.length / 2);
      return new Response(sseBody([joined.slice(0, mid), joined.slice(mid)]), { status: 200 });
    }
    return jsonRes({ model: 'served-model', choices: [{ message: { content: b.content ?? '', refusal: b.refusal ?? null }, finish_reason: b.finish || 'stop' }],
                     usage: { prompt_tokens: 20, completion_tokens: 30 } });
  };
  return { fetchImpl, calls };
}

function geminiFake(behaviour) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    const b = behaviour(body, calls.length);
    if (b.status) return new Response(b.text || 'error', { status: b.status });
    if (url.includes(':streamGenerateContent')) {
      const ev = (b.deltas || []).map(d => `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: d }] } }], modelVersion: 'served-model' })}\r\n\r\n`);
      ev.push(`data: ${JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: b.finish || 'STOP' }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 5, thoughtsTokenCount: 2 } })}\r\n\r\n`);
      return new Response(sseBody(ev), { status: 200 });
    }
    return jsonRes({ candidates: [{ content: { parts: [{ text: b.content ?? '' }] }, finishReason: b.finish || 'STOP' }],
                     usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 30 }, modelVersion: 'served-model' });
  };
  return { fetchImpl, calls };
}

function anthropicFake(behaviour) {
  const calls = [];
  const finalFor = (b) => ({ model: 'served-model', stop_reason: b.refusal ? 'refusal' : (b.finish || 'end_turn'),
    stop_details: b.refusal ? { category: 'cyber', explanation: b.refusal } : null,
    content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: b.content ?? (b.deltas || []).join('') }],
    usage: { input_tokens: 11, output_tokens: 7 } });
  const client = {
    beta: { messages: { stream(params, opts) {
      calls.push({ kind: 'stream', params, opts });
      const b = behaviour(params, calls.length);
      const handlers = [];
      return {
        on(ev, fn) { if (ev === 'text') handlers.push(fn); return this; },
        async finalMessage() {
          if (opts?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          if (b.status) throw Object.assign(new Error('api error'), { status: b.status });
          for (const d of b.deltas || []) handlers.forEach(h => h(d));
          return finalFor(b);
        },
      };
    } } },
    messages: { async create(params) {
      calls.push({ kind: 'create', params });
      const b = behaviour(params, calls.length);
      if (b.status) throw Object.assign(new Error('api error'), { status: b.status });
      return finalFor(b);
    } },
  };
  return { client, calls };
}

const builds = {
  anthropic: (beh) => { const f = anthropicFake(beh); return { adapter: anthropicAdapter({ client: f.client }), calls: f.calls }; },
  openai: (beh) => { const f = openaiFake(beh); return { adapter: openaiCompatibleAdapter({ name: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'm', fetchImpl: f.fetchImpl }), calls: f.calls }; },
  xai: (beh) => { const f = openaiFake(beh); return { adapter: openaiCompatibleAdapter({ name: 'xai', baseUrl: 'https://api.x.ai/v1', apiKey: 'k', model: 'grok-4.7', fetchImpl: f.fetchImpl }), calls: f.calls }; },
  local: (beh) => { const f = openaiFake(beh); return { adapter: openaiCompatibleAdapter({ name: 'local', baseUrl: 'http://ollama:11434/v1', model: 'qwen', fetchImpl: f.fetchImpl, usageInStream: false }), calls: f.calls }; },
  gemini: (beh) => { const f = geminiFake(beh); return { adapter: geminiAdapter({ apiKey: 'k', fetchImpl: f.fetchImpl }), calls: f.calls }; },
};
const msgs = [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Hi.' }, { role: 'user', content: 'Coach me.' }];
const schema = { type: 'object', properties: { a: { type: 'integer' } }, required: ['a'], additionalProperties: false };

/* ---------- the shared contract ---------- */
for (const [name, build] of Object.entries(builds)) {
  {
    const { adapter } = build(() => ({ deltas: ['Front-', 'load ', 'the point.'] }));
    const seen = [];
    const r = await adapter.chat({ messages: msgs, onText: d => seen.push(d) });
    t(`${name}: streamed text arrives in order`, seen.join('') === 'Front-load the point.' && seen.length === 3, JSON.stringify(seen));
    t(`${name}: the reply is the whole text`, r.text === 'Front-load the point.', r.text);
    t(`${name}: tokens are counted`, r.usage.input === 11 && r.usage.output >= 5, JSON.stringify(r.usage));
  }
  {
    const { adapter } = build(() => ({ content: '{"a": 3}' }));
    const r = await adapter.json({ system: 'S', user: 'U', schema });
    t(`${name}: JSON comes back parsed`, r.data?.a === 3, JSON.stringify(r.data));
  }
  {
    const { adapter } = build(() => ({ deltas: [], refusal: 'No.' , finish: name === 'gemini' ? 'SAFETY' : undefined }));
    let err; try { await adapter.chat({ messages: msgs }); } catch (e) { err = e; }
    t(`${name}: a refusal is a refusal`, err?.name === 'LLMRefused', `${err?.name} ${err?.message}`);
  }
  for (const [status, want, retry] of [[401, 'LLMUnavailable', false], [429, 'LLMRateLimited', true], [503, 'LLMUpstream', true]]) {
    const { adapter } = build(() => ({ status }));
    let err; try { await adapter.chat({ messages: msgs }); } catch (e) { err = e; }
    t(`${name}: HTTP ${status} → ${want}${retry ? ' (retryable)' : ''}`, err?.name === want && !!err.retryable === retry, `${err?.name} ${err?.message}`);
  }
  {
    const { adapter } = build(() => ({ content: '{"a": 3', finish: name === 'gemini' ? 'MAX_TOKENS' : name === 'anthropic' ? 'max_tokens' : 'length' }));
    let err; try { await adapter.json({ system: 'S', user: 'U', schema }); } catch (e) { err = e; }
    t(`${name}: truncated JSON is malformed, not half-trusted`, err?.name === 'LLMMalformed', `${err?.name} ${err?.message}`);
  }
  {
    const { adapter } = build(() => ({ deltas: ['x'] }));
    let err; try { await adapter.chat({ messages: [{ role: 'assistant', content: 'no user first' }] }); } catch (e) { err = e; }
    t(`${name}: a conversation must start with the user`, err?.name === 'LLMMalformed');
    const ctl = new AbortController(); ctl.abort();
    let aerr; try { await adapter.chat({ messages: msgs, signal: ctl.signal }); } catch (e) { aerr = e; }
    t(`${name}: cancelling stops the call`, aerr?.name === 'AbortError', `${aerr?.name} ${aerr?.message}`);
  }
}

/* ---------- each provider's own wire details ---------- */
{
  const { adapter, calls } = builds.openai(() => ({ deltas: ['ok'] }));
  await adapter.chat({ messages: msgs, system: 'Be VERA.' });
  const c = calls[0];
  t('openai: posts to /chat/completions with a bearer key', c.url === 'https://api.openai.com/v1/chat/completions' && c.headers.authorization === 'Bearer k');
  t('openai: system goes first as a system message', c.body.messages[0].role === 'system' && c.body.messages[0].content === 'Be VERA.' && c.body.messages.length === 4);
  t('openai: asks for usage in the stream', c.body.stream === true && c.body.stream_options?.include_usage === true);
}
{
  const { adapter, calls } = builds.openai(() => ({ content: '{"a":1}' }));
  await adapter.json({ system: 'S', user: 'U', schema, name: 'drill' });
  const f = calls[0].body.response_format;
  t('openai: JSON asked for with a strict schema', f.type === 'json_schema' && f.json_schema.strict === true && f.json_schema.name === 'drill' && f.json_schema.schema?.required?.[0] === 'a', JSON.stringify(f));
}
{
  // a server that rejects strict mode, then json_schema entirely (some local servers)
  const { adapter, calls } = builds.local((body) => body.response_format.type === 'json_object' ? { content: '{"a":2}' } : { status: 400, text: 'unsupported' });
  const r = await adapter.json({ system: 'S', user: 'U', schema });
  t('local: falls back strict → non-strict → JSON mode', calls.length === 3 && r.data.a === 2 && calls[2].body.messages[0].content.includes('"required":["a"]'), calls.map(c => c.body.response_format.type + (c.body.response_format.json_schema?.strict ? '+strict' : '')).join(' → '));
  t('local: no key is sent when none is set', !('authorization' in calls[0].headers));
}
{
  const { adapter, calls } = builds.local(() => ({ deltas: ['hi'] }));
  await adapter.chat({ messages: msgs });
  t('local: does not ask for stream usage (not every local server supports it)', !('stream_options' in calls[0].body));
}
{
  const { adapter, calls } = builds.xai(() => ({ deltas: ['hi'] }));
  await adapter.chat({ messages: msgs });
  t('xai: Grok through its OpenAI-compatible endpoint', calls[0].url === 'https://api.x.ai/v1/chat/completions' && calls[0].body.model === 'grok-4.7');
}
{
  const { adapter, calls } = builds.gemini(() => ({ deltas: ['ok'] }));
  await adapter.chat({ messages: msgs, system: 'Be VERA.' });
  const c = calls[0];
  t('gemini: streams from streamGenerateContent with alt=sse and an x-goog-api-key', /models\/gemini-3\.8-flash:streamGenerateContent\?alt=sse$/.test(c.url) && c.headers['x-goog-api-key'] === 'k');
  t('gemini: assistant turns are sent as "model"', c.body.contents.map(x => x.role).join() === 'user,model,user');
  t('gemini: system goes in systemInstruction', c.body.systemInstruction.parts[0].text === 'Be VERA.');
  const j = builds.gemini(() => ({ content: '{"a":1}' }));
  await j.adapter.json({ system: 'S', user: 'U', schema });
  const rf = j.calls[0].body.generationConfig?.responseFormat?.text;
  t('gemini: JSON asked for with the JSON schema', rf?.mimeType === 'APPLICATION_JSON' && rf?.schema?.required?.[0] === 'a', JSON.stringify(rf));
}
{
  const { adapter, calls } = builds.anthropic(() => ({ deltas: ['ok'] }));
  await adapter.chat({ messages: msgs, system: 'Be VERA.' });
  const p = calls[0].params;
  t('anthropic: Claude Opus 5.5 by default', p.model === 'claude-opus-5-5' && DEFAULT_MODELS.anthropic === 'claude-opus-5-5');
  t('anthropic: adaptive thinking, effort set explicitly', p.thinking?.type === 'adaptive' && p.output_config?.effort === 'medium' && !('budget_tokens' in p.thinking));
  t('anthropic: declined requests fall back server-side', p.fallbacks === 'default' && p.betas.includes('server-side-fallback-2026-07-01'));
  t('anthropic: system as the system parameter', p.system === 'Be VERA.' && p.messages.length === 3);
}

/* ---------- choosing a provider per task ---------- */
{
  const env = { VERA_AI_CHAT: 'openai', OPENAI_API_KEY: 'k', VERA_AI_REVIEW: 'gemini:gemini-pro-x', GEMINI_API_KEY: 'g',
                VERA_AI_GENERATE: 'xai', VERA_AI_RESEARCH: 'openai' };
  t('config: "provider:model" picks both', parseChoice('gemini:gemini-pro-x').model === 'gemini-pro-x');
  t('config: chat → openai', adapterFor('chat', env).adapter?.name === 'openai');
  t('config: review → gemini with the named model', adapterFor('review', env).adapter?.model === 'gemini-pro-x');
  t('config: a missing key says which variable to set', /XAI_API_KEY/.test(adapterFor('generate', env).error || ''));
  t('config: research says plainly it needs web search', /web search/.test(adapterFor('research', env).error || ''));
  t('config: nothing chosen says how to choose', /VERA_AI_CHAT/.test(adapterFor('chat', {}).error || ''));
  t('config: VERA_AI_DEFAULT covers unset tasks', adapterFor('review', { VERA_AI_DEFAULT: 'openai', OPENAI_API_KEY: 'k' }).adapter?.name === 'openai');
  t('config: an unknown provider is named', /Unknown provider "acme"/.test(adapterFor('chat', { VERA_AI_CHAT: 'acme' }).error || ''));
  t('config: VERA_MODEL_<PROVIDER> overrides the default model', adapterFor('chat', { VERA_AI_CHAT: 'openai', OPENAI_API_KEY: 'k', VERA_MODEL_OPENAI: 'my-model' }).adapter?.model === 'my-model');
  t('config: local needs its server address', /VERA_LOCAL_BASE_URL/.test(adapterFor('chat', { VERA_AI_CHAT: 'local', VERA_MODEL_LOCAL: 'qwen' }).error || ''));
  t('config: local needs a model name', /VERA_MODEL_LOCAL/.test(adapterFor('chat', { VERA_AI_CHAT: 'local', VERA_LOCAL_BASE_URL: 'http://x/v1' }).error || ''));
  t('config: anthropic needs no env key (the SDK also finds a signed-in profile)', adapterFor('chat', { VERA_AI_CHAT: 'anthropic' }).adapter?.name === 'anthropic');
}

/* ---------- cost ---------- */
{
  t('cost: Claude priced from published rates', JSON.stringify(priceFor('anthropic', 'claude-opus-5-5', {})) === '[4,20]');
  t('cost: other providers priced only when you set it', priceFor('openai', 'x', {}) === null && JSON.stringify(priceFor('openai', 'x', { VERA_PRICE_OPENAI: '1.5,6' })) === '[1.5,6]');
  t('cost: tokens × price', Math.abs(costOf({ input: 1e6, output: 5e5 }, [4, 20]) - 14) < 1e-9 && costOf({ input: 1, output: 1 }, null) === null);
}

/* ---------- SSE parsing survives events split across network chunks ---------- */
{
  const out = [];
  for await (const d of sseData(sseBody(['data: {"a"', ':1}\n\nda', 'ta: [DONE]\n\n']))) out.push(d);
  t('sse: an event split across chunks is reassembled', out.join('|') === '{"a":1}|[DONE]', out.join('|'));
}

/* ---------- drill generation through any provider ---------- */
{
  const registry = JSON.parse(readFileSync(new URL('../registry/drills.json', import.meta.url)));
  let asked = null;
  const provider = { name: 'fake', model: 'f', json: async (req) => { asked = req; throw Object.assign(new Error('declined'), { name: 'LLMRefused' }); } };
  const r = await generateDrill({ metric: 'wpm', registry, provider });
  t('generate: uses the provider it is given', asked?.schema && asked.name === 'drill' && /wpm/.test(asked.user));
  t('generate: a provider failure is reported, not thrown', r.ok === false && /declined/.test(r.errors[0]));
}

for (const p of pass) console.log('  PASS  ' + p);
for (const f of fail) console.log('  FAIL  ' + f);
console.log(`\n${pass.length} passed, ${fail.length} failed`);
process.exit(fail.length ? 1 : 0);
