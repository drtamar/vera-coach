/**
 * The live voice coach without a browser: the short-lived pass from each service,
 * the session messages, and what is sent across a take — start, a correction,
 * the end-of-take review — for all three services.
 */
import { voiceChoice, mintVoicePass, voiceInstructions, VOICE_PROVIDERS } from '../server/voice.mjs';
import { LiveCoach, geminiSetup, geminiUrl, xaiSessionUpdate, openaiTakeMode, cueInstruction, describeTake,
         b64FromBuffer, int16FromB64 } from '../app/voice/live.mjs';
import { FLOOR } from '../app/coaching/persona.mjs';

const pass = [], fail = [];
const t = (n, c, extra = '') => (c ? pass : fail).push(n + (c ? '' : `  ${extra}`));

/* ---------- choosing the service ---------- */
t('choice: nothing set says how to choose', /VERA_AI_VOICE/.test(voiceChoice({}).error));
t('choice: Claude is refused with the reason', /Claude has no live voice/.test(voiceChoice({ VERA_AI_VOICE: 'anthropic' }).error));
t('choice: a local model is refused with the reason', /no live voice/.test(voiceChoice({ VERA_AI_VOICE: 'local' }).error));
t('choice: a missing key names the variable', /GEMINI_API_KEY/.test(voiceChoice({ VERA_AI_VOICE: 'gemini' }).error));
const g = voiceChoice({ VERA_AI_VOICE: 'gemini', GEMINI_API_KEY: 'gk' });
t('choice: gemini hears and sees, with its documented live model', g.provider === 'gemini' && g.sees && g.model === 'gemini-3.8-live');
const x = voiceChoice({ VERA_AI_VOICE: 'xai', XAI_API_KEY: 'xk' });
t('choice: Grok speaks as Ara by default, and cannot see', x.voice === 'ara' && x.sees === false && x.model === 'grok-voice-latest');
t('choice: the voice can be changed', voiceChoice({ VERA_AI_VOICE: 'xai', XAI_API_KEY: 'k', VERA_VOICE_NAME: 'eve' }).voice === 'eve');
t('choice: a model can be named', voiceChoice({ VERA_AI_VOICE: 'openai:gpt-realtime-x', OPENAI_API_KEY: 'k' }).model === 'gpt-realtime-x');

/* ---------- instructions ---------- */
{
  const i = voiceInstructions({ persona: 'vera', sees: true });
  t('instructions: the honesty floor is always there', i.includes(FLOOR.slice(0, 40)));
  t('instructions: during a take, only VERA\'s corrections, four words at most', /only when VERA hands you a correction/.test(i) && /four words/.test(i));
  t('instructions: told whether it can see', /see them through their camera/.test(i) && /cannot see them/.test(voiceInstructions({ sees: false })));
  t('instructions: never invent a number', /Never invent a number/.test(i));
}

/* ---------- the pass, per service ---------- */
function fakeFetch(answer) {
  const calls = [];
  return { calls, fetchImpl: async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(answer.body), { status: answer.status || 200 }); } };
}
{
  const f = fakeFetch({ body: { name: 'auth_tokens/abc' } });
  const p = await mintVoicePass({ choice: g, instructions: 'I', fetchImpl: f.fetchImpl, now: 1_700_000_000_000 });
  const c = f.calls[0];
  t('gemini pass: from /v1beta/auth_tokens with the key in its header', c.url === 'https://generativelanguage.googleapis.com/v1beta/auth_tokens' && c.init.headers['x-goog-api-key'] === 'gk');
  t('gemini pass: single use, locked to the live model and to audio', c.body.uses === 1 && c.body.liveConnectConstraints.model === 'models/gemini-3.8-live' && c.body.liveConnectConstraints.config.responseModalities[0] === 'AUDIO');
  t('gemini pass: a minute to start, then it lasts the whole session (Gemini resumes on it every ~10 minutes)',
    c.body.newSessionExpireTime === new Date(1_700_000_060_000).toISOString() && c.body.expireTime === new Date(1_700_000_000_000 + 22 * 60_000).toISOString(), c.body.expireTime);
  t('gemini pass: allows session resumption', JSON.stringify(c.body.liveConnectConstraints.config.sessionResumption) === '{}');
  const long = fakeFetch({ body: { name: 'x' } });
  await mintVoicePass({ choice: g, instructions: 'I', fetchImpl: long.fetchImpl, now: 0, maxMinutes: 500 });
  t('gemini pass: never longer than an hour', long.calls[0].body.expireTime === new Date(3600_000).toISOString());
  t('gemini pass: the browser gets the pass, never the key', p.token === 'auth_tokens/abc' && !JSON.stringify(p).includes('gk'));
}
{
  const o = voiceChoice({ VERA_AI_VOICE: 'openai', OPENAI_API_KEY: 'ok' });
  const f = fakeFetch({ body: { value: 'ek_123', expires_at: 99 } });
  const p = await mintVoicePass({ choice: o, instructions: 'Coach live.', fetchImpl: f.fetchImpl });
  const c = f.calls[0];
  t('openai pass: from /v1/realtime/client_secrets with a bearer key', c.url === 'https://api.openai.com/v1/realtime/client_secrets' && c.init.headers.authorization === 'Bearer ok');
  t('openai pass: the session carries model, instructions, voice and transcription', c.body.session.type === 'realtime' && c.body.session.model === 'gpt-realtime-2.1'
    && c.body.session.instructions === 'Coach live.' && c.body.session.audio.output.voice === 'marin' && c.body.session.audio.input.transcription.model === 'gpt-live-transcribe');
  t('openai pass: expires in ten minutes', c.body.expires_after.seconds === 600);
  t('openai pass: key stays on the server', p.token === 'ek_123' && !JSON.stringify(p).includes('"ok"'));
}
{
  const f = fakeFetch({ body: { value: 'xai-realtime-client-secret-1', expires_at: 5 } });
  const p = await mintVoicePass({ choice: x, instructions: 'I', fetchImpl: f.fetchImpl });
  t('xai pass: from api.x.ai /v1/realtime/client_secrets, bound to the voice model', f.calls[0].url === 'https://api.x.ai/v1/realtime/client_secrets' && f.calls[0].body.session.model === 'grok-voice-latest');
  t('xai pass: key stays on the server', p.token === 'xai-realtime-client-secret-1' && !JSON.stringify(p).includes('xk'));
}
{
  const f = fakeFetch({ status: 401, body: {} });
  let err; try { await mintVoicePass({ choice: g, instructions: 'I', fetchImpl: f.fetchImpl }); } catch (e) { err = e; }
  t('pass: a refused key is "unavailable"', err?.name === 'LLMUnavailable');
  const f2 = fakeFetch({ body: {} });
  let err2; try { await mintVoicePass({ choice: g, instructions: 'I', fetchImpl: f2.fetchImpl }); } catch (e) { err2 = e; }
  t('pass: an answer with no pass is an error, not an empty token', /no pass/.test(err2?.message || ''));
}

/* ---------- session messages ---------- */
{
  const s = geminiSetup({ model: 'gemini-3.8-live', voice: 'Puck', instructions: 'I' }).setup;
  t('gemini setup: audio replies in the chosen voice, instructions as system', s.model === 'models/gemini-3.8-live' && s.generationConfig.responseModalities[0] === 'AUDIO'
    && s.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName === 'Puck' && s.systemInstruction.parts[0].text === 'I');
  t('gemini setup: VERA decides turns (automatic detection off), coach speech transcribed', s.realtimeInputConfig.automaticActivityDetection.disabled === true && 'outputAudioTranscription' in s);
  t('gemini url: the constrained endpoint, pass as access_token', geminiUrl('a/b c') === 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=a%2Fb%20c');
  const xs = xaiSessionUpdate({ voice: 'ara', instructions: 'I' }).session;
  t('xai session: Ara, PCM 24 kHz both ways, replies on pauses between takes', xs.voice === 'ara' && xs.turn_detection.type === 'server_vad' && xs.audio.input.format.rate === 24000 && xs.audio.output.format.type === 'audio/pcm');
  t('xai session: no automatic replies during a take', xaiSessionUpdate({ voice: 'ara', instructions: 'I', take: true }).session.turn_detection === null);
  const ot = openaiTakeMode(true).session.audio.input.turn_detection;
  t('openai take mode: still detects speech, never answers or interrupts on its own', ot.type === 'server_vad' && ot.create_response === false && ot.interrupt_response === false);
  t('openai after the take: normal turns again', openaiTakeMode(false).session.audio.input.turn_detection.create_response === undefined);
  t('cue: exactly the correction, nothing else', /Say exactly this, warmly, and nothing else: "slow down"/.test(cueInstruction('slow down')));
}

/* ---------- the take, message by message, for each service ---------- */
function coachWith(provider, sees = true) {
  const sent = [];
  const c = new LiveCoach({ fetchImpl: async () => new Response('{}') });
  c.pass = { provider, sees, voice: 'ara', instructions: 'I', model: 'm' };
  c.state = 'live';
  const sink = { send: m => sent.push(JSON.parse(m)) };
  if (provider === 'openai') c.dc = { readyState: 'open', ...sink }; else c.ws = { readyState: 1, ...sink };
  return { c, sent };
}
const review = describeTake({ wpm: 171, filler_density: 0.02, duration_s: 41, cues: ['slow down'] });
{
  const { c, sent } = coachWith('gemini');
  c.beginTake(); c.say('slow down'); c.endTake(review);
  const kinds = sent.map(m => m.realtimeInput ? Object.keys(m.realtimeInput)[0] : m.clientContent ? 'say:' + m.clientContent.turns[0].parts[0].text.slice(0, 40) : '?');
  t('gemini take: starts one long listening turn', kinds[0] === 'activityStart');
  t('gemini correction: closes the turn, asks for the cue, keeps listening', kinds[1] === 'activityEnd' && /VERA's correction/.test(kinds[2]) && kinds[3] === 'activityStart', kinds.join(' → '));
  t('gemini end: closes the turn and hands over the numbers for the review', kinds[4] === 'activityEnd' && /The take has ended/.test(kinds[5]) && sent[5].clientContent.turnComplete === true, kinds.join(' → '));
  t('gemini: back to normal conversation after the take', c.state === 'live' && !c.inTake);
}
{
  const { c, sent } = coachWith('xai', false);
  c.beginTake(); c.say('slow down'); c.endTake(review);
  const types = sent.map(m => m.type);
  t('xai take: buffer cleared, automatic replies off', types[0] === 'input_audio_buffer.clear' && sent[1].session.turn_detection === null);
  t('xai correction: one response with the cue as its instructions', types[2] === 'response.create' && /"slow down"/.test(sent[2].response.instructions));
  t('xai end: the take is committed, the numbers added, replies back on, review asked for',
    types.slice(3).join() === 'input_audio_buffer.commit,conversation.item.create,session.update,response.create'
    && /The take has ended/.test(sent[4].item.content[0].text) && sent[5].session.turn_detection.type === 'server_vad', types.join(','));
}
{
  const { c, sent } = coachWith('openai');
  c.beginTake(); c.say('look at the lens'); c.endTake(review);
  t('openai take: listening without answering', sent[0].type === 'session.update' && sent[0].session.audio.input.turn_detection.create_response === false);
  t('openai correction: one response with the cue', sent[1].type === 'response.create' && /look at the lens/.test(sent[1].response.instructions));
  t('openai end: numbers in, normal turns back, review asked for', sent.slice(2).map(m => m.type).join() === 'conversation.item.create,session.update,response.create');
}
{
  const { c, sent } = coachWith('gemini');
  c.state = 'off'; c.say('x'); c.beginTake();
  t('nothing is sent once the coach is off', sent.length === 0);
}

/* ---------- Gemini's session limits ---------- */
{
  const s1 = geminiSetup({ model: 'm', voice: 'v', instructions: 'I' }).setup;
  t('gemini: compression on, so a voice + video session is not cut off at 2 minutes', JSON.stringify(s1.contextWindowCompression) === '{"slidingWindow":{}}');
  t('gemini: asks for resumption from the start', JSON.stringify(s1.sessionResumption) === '{}');
  t('gemini: a resumed connection carries the handle', geminiSetup({ model: 'm', voice: 'v', instructions: 'I', handle: 'h-42' }).setup.sessionResumption.handle === 'h-42');

  const { c, sent } = coachWith('gemini');
  const opened = [];
  c._socket = async (handle) => { opened.push(handle); c.ws = { readyState: 1, send: m => sent.push(JSON.parse(m)), close() {} }; };
  c._onMessage(JSON.stringify({ sessionResumptionUpdate: { resumable: true, newHandle: 'h-1' } }));
  c._onMessage(JSON.stringify({ sessionResumptionUpdate: { resumable: false, newHandle: 'ignored' } }));
  t('gemini: keeps the latest resumable handle only', c.resumeHandle === 'h-1');
  c.inTake = true;
  c._onMessage(JSON.stringify({ goAway: { timeLeft: '10s' } }));
  await new Promise(r => setTimeout(r, 10));
  t('gemini: on "going away", reconnects with the handle', opened.join() === 'h-1');
  t('gemini: mid-take, keeps listening on the new connection', sent.at(-1)?.realtimeInput?.activityStart !== undefined);
  t('gemini: the session carries on', c.state === 'live' && !c.reconnecting);

  const failing = coachWith('gemini');
  let reason = null;
  failing.c.onState = ({ state, reason: r }) => { if (state === 'off') reason = r; };
  failing.c.resumeHandle = 'h-2';
  failing.c._socket = async () => { throw new Error('refused'); };
  const errors = []; failing.c.onError = e => errors.push(e.message);
  await failing.c._resume();
  t('gemini: if resuming fails, the coach stops and says why', reason === 'closed' && /could not be resumed/.test(errors[0] || ''));
}

/* ---------- "off" while still connecting must win ---------- */
{
  const realNav = globalThis.navigator;
  const tracks = [];
  const fakeTrack = () => { const tr = { stopped: false, stop() { tr.stopped = true; } }; tracks.push(tr); return tr; };
  let gum = 0;
  const setDevices = (impl) => Object.defineProperty(globalThis, 'navigator', { value: { mediaDevices: { getUserMedia: impl } }, configurable: true });

  // pressed during the pass request: no device is ever opened
  let releasePass;
  setDevices(async () => { gum++; return { getTracks: () => [fakeTrack()], getAudioTracks: () => [], getVideoTracks: () => [] }; });
  const c1 = new LiveCoach({ fetchImpl: () => new Promise(r => { releasePass = () => r(new Response(JSON.stringify({ provider: 'gemini', sees: true, token: 't' }), { status: 200 })); }) });
  const p1 = c1.start({ consent: true });
  await new Promise(r => setTimeout(r, 5));
  await c1.stop();
  releasePass(); await p1;
  t('off during connecting: the microphone and camera are never opened', gum === 0 && c1.state === 'off', `${gum} device requests, state ${c1.state}`);

  // pressed while the browser is asking for the devices: they are given back the moment they arrive
  let grant;
  setDevices(() => new Promise(r => { grant = () => r({ getTracks: () => [fakeTrack(), fakeTrack()], getAudioTracks: () => [], getVideoTracks: () => [] }); }));
  const c2 = new LiveCoach({ fetchImpl: async () => new Response(JSON.stringify({ provider: 'gemini', sees: true, token: 't' }), { status: 200 }) });
  let connected = false; c2._websocket = async () => { connected = true; };
  const p2 = c2.start({ consent: true });
  await new Promise(r => setTimeout(r, 5));
  await c2.stop();
  grant(); await p2;
  t('off during the permission prompt: the devices are released as soon as they arrive, nothing connects',
    tracks.slice(-2).every(tr => tr.stopped) && !connected && c2.state === 'off');

  // no camera: the coach still hears, and says so
  const asked = [];
  setDevices(async (c) => { asked.push(!!c.video); if (c.video) throw Object.assign(new Error('no camera'), { name: 'NotFoundError' });
    return { getTracks: () => [fakeTrack()], getAudioTracks: () => [], getVideoTracks: () => [] }; });
  const notes = [];
  const c3 = new LiveCoach({ fetchImpl: async () => new Response(JSON.stringify({ provider: 'gemini', sees: true, token: 't', instructions: 'I' }), { status: 200 }),
                             onError: e => notes.push(e.message) });
  c3._websocket = async () => {}; c3._frames = () => { throw new Error('should not send pictures'); };
  await c3.start({ consent: true });
  t('no camera: retries with the microphone alone and carries on', asked.join() === 'true,false' && c3.state === 'live' && c3.pass.sees === false);
  t('no camera: the coach is told it cannot see, and you are told too', /cannot see them/.test(c3.pass.instructions) && /can hear you, but not see you/.test(notes[0] || ''));
  await c3.stop();
  Object.defineProperty(globalThis, 'navigator', { value: realNav, configurable: true });
}

/* ---------- Gemini: a refused pass on resume gets one fresh pass ---------- */
{
  const { c, sent } = coachWith('gemini');
  c.resumeHandle = 'h-9'; c.pass.token = 'old';
  const tokens = [];
  c._socket = async () => { tokens.push(c.pass.token); if (c.pass.token === 'old') throw new Error('refused'); c.ws = { readyState: 1, send: m => sent.push(JSON.parse(m)), close() {} }; };
  c.fetch = async () => new Response(JSON.stringify({ token: 'fresh' }), { status: 200 });
  c._consent = {};
  await c._resume();
  t('resume: a refused pass is replaced by a fresh one, once', tokens.join() === 'old,fresh' && c.state === 'live');
}

/* ---------- a cancelled take: back to conversation, no review ---------- */
for (const provider of ['gemini', 'xai', 'openai']) {
  const { c, sent } = coachWith(provider);
  c.beginTake(); const before = sent.length;
  c.cancelTake();
  const after = sent.slice(before);
  t(`${provider}: a cancelled take asks for no review`, !JSON.stringify(after).includes('take has ended') && !after.some(m => m.type === 'response.create'));
  t(`${provider}: and the coach is back in conversation`, c.state === 'live' && !c.inTake && after.length >= 1);
  const n = sent.length; c.cancelTake();
  t(`${provider}: cancelling with no take open sends nothing`, sent.length === n);
}

/* ---------- the review text ---------- */
{
  t('review: pace and fillers in plain words', /pace 171 words a minute \(aim 130 to 150\)/.test(review) && /fillers 2\.0% of words/.test(review));
  t('review: the corrections given are named', /Corrections given during the take: slow down/.test(review));
  t('review: unmeasured things are not mentioned as if measured', !/pitch|eye contact/.test(review));
  t('review: with nothing measured, it says so', /nothing it could rely on/.test(describeTake({})));
}

/* ---------- the coach's voice is kept out of VERA's measurements ---------- */
{
  const c = new LiveCoach();
  c.windows.push({ from: 1000, to: 2000 });
  t('speaking: true inside the window the coach is heard', c.speaking(1500) && !c.speaking(999) && !c.speaking(2000));
  c.windows.push({ from: 3000, to: null });
  t('speaking: an open window (still playing) counts', c.speaking(5000));
}

/* ---------- audio encoding ---------- */
{
  const pcm = Int16Array.from([0, 1, -1, 32767, -32768, 1234]);
  const back = int16FromB64(b64FromBuffer(pcm.buffer));
  t('audio: 16-bit PCM survives base64 both ways', back.length === 6 && back.every((v, i) => v === pcm[i]));
}
t('providers: every service has a model, a voice and whether it sees', Object.values(VOICE_PROVIDERS).every(p => p.model && p.voice && typeof p.sees === 'boolean'));

for (const p of pass) console.log('  PASS  ' + p);
for (const f of fail) console.log('  FAIL  ' + f);
console.log(`\n${pass.length} passed, ${fail.length} failed`);
process.exit(fail.length ? 1 : 0);
