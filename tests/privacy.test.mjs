/**
 * The privacy invariant: raw media never leaves the device.
 *
 * This is the one test that must never be allowed to fail. It works two ways:
 * a static scan asserting the sensing modules contain no network egress at all,
 * and a shape check asserting the telemetry vector carries only numbers.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const pass = [], fail = [];
const t = (n, c, extra='') => (c ? pass : fail).push(n + (c ? '' : `  ${extra}`));

const ROOT = new URL('..', import.meta.url).pathname;

function walk(dir, out = []) {
  for (const e of readdirSync(dir)) {
    if (e === 'node_modules' || e === '.git') continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.mjs') || p.endsWith('.js')) out.push(p);
  }
  return out;
}

const EGRESS = /\b(fetch|XMLHttpRequest|WebSocket|sendBeacon|EventSource|RTCPeerConnection)\b/;
const MEDIA  = /\b(MediaStream|MediaRecorder|captureStream|toDataURL|toBlob|getImageData|createObjectURL)\b/;

/* ---------- 1. sensing modules must have no network egress whatsoever ---------- */
{
  const sensing = walk(join(ROOT, 'app', 'sensing'));
  t('scan: sensing modules found', sensing.length >= 3, `${sensing.length}`);
  for (const f of sensing) {
    const src = readFileSync(f, 'utf8');
    const name = relative(ROOT, f);
    // the MediaPipe WASM/model imports are static asset loads, not data egress
    const lines = src.split('\n').filter(l => EGRESS.test(l) && !/^\s*(\*|\/\/)/.test(l));
    t(`egress: ${name} makes no network calls`, lines.length === 0, lines.join(' | '));
  }
}

/* ---------- 2. no module both touches media and calls the network ---------- */
/* server/ is included deliberately: it is the half that WILL make network calls,
   so it is exactly where a media reference would be a breach. */
{
  for (const f of [...walk(join(ROOT, 'app')), ...walk(join(ROOT, 'server'))]) {
    const src = readFileSync(f, 'utf8');
    const code = src.split('\n').filter(l => !/^\s*(\*|\/\/)/.test(l)).join('\n');
    const name = relative(ROOT, f);
    const touchesMedia = MEDIA.test(code);
    const callsNetwork = EGRESS.test(code);
    // the live voice coach is the one exception, by your choice — held to its own rules below
    if (name === join('app', 'voice', 'live.mjs')) continue;
    t(`isolation: ${name} does not combine media access with network egress`,
      !(touchesMedia && callsNetwork),
      touchesMedia && callsNetwork ? 'BOTH PRESENT' : '');
  }
}

/* ---------- 2c. voice and camera leave only from the coach module, only after a yes ----------
   With the live voice coach switched on, your voice and camera picture go to the
   AI service you chose. That is allowed in exactly one file, and that file must
   refuse to start — no network, no microphone, no camera — without consent. */
{
  const STREAMING = /\b(WebSocket|RTCPeerConnection|createDataChannel)\b/;
  const files = [...walk(join(ROOT, 'app')), ...walk(join(ROOT, 'server')), join(ROOT, 'studio', 'index.html')];
  const streaming = files.filter(f => STREAMING.test(readFileSync(f, 'utf8').split('\n').filter(l => !/^\s*(\*|\/\/)/.test(l)).join('\n')))
    .map(f => relative(ROOT, f));
  t('voice: only app/voice/live.mjs opens a live connection', streaming.length === 1 && streaming[0] === join('app', 'voice', 'live.mjs'), streaming.join(', '));
  const sensing = walk(join(ROOT, 'app', 'sensing')).map(f => readFileSync(f, 'utf8'));
  t('voice: the measuring modules still never import the coach', sensing.every(src => !/voice\/live/.test(src)));

  const { LiveCoach } = await import('../app/voice/live.mjs');
  for (const consent of [undefined, false, 'yes', 1]) {
    let fetched = 0, err = null;
    const coach = new LiveCoach({ fetchImpl: async () => { fetched++; return new Response('{}'); } });
    try { await coach.start({ consent }); } catch (e) { err = e; }
    t(`voice: without a clear yes (${JSON.stringify(consent)}), nothing is fetched, opened or sent`,
      err?.code === 'no_consent' && fetched === 0 && coach.state === 'off');
  }
  const src = readFileSync(join(ROOT, 'app', 'voice', 'live.mjs'), 'utf8');
  const startBody = src.slice(src.indexOf('async start('), src.indexOf('/* ----- WebSocket services'));
  const gate = startBody.indexOf("consent !== true"), firstFetch = startBody.indexOf('this.fetch('), firstMedia = startBody.indexOf('getUserMedia');
  t('voice: the consent check comes before the first request and the first device', gate > 0 && gate < firstFetch && gate < firstMedia);
  t('voice: stopping releases the microphone and camera', /media\?\.getTracks\(\)\.forEach\(t => t\.stop\(\)\)/.test(src));
}

/* ---------- 2b. the server half must not reach into the sensing half ----------
   server/ now genuinely calls the network (drill generation). The isolation
   check above passes trivially for it, because the SDK hides the transport.
   So assert the structural boundary directly: nothing under server/ may import
   the sensing pipeline, which is the only place raw media exists. */
{
  for (const f of walk(join(ROOT, 'server'))) {
    const src = readFileSync(f, 'utf8');
    const name = relative(ROOT, f);
    const importsSensing = /from\s+['"][^'"]*sensing\//.test(src);
    t(`boundary: ${name} does not import the sensing pipeline`, !importsSensing);
  }
  const gen = readFileSync(join(ROOT, 'server', 'generate.mjs'), 'utf8');
  t('boundary: generate.mjs never references a MediaStream or frame buffer',
    !/MediaStream|videoEl|getUserMedia|Float32Array|ImageData/.test(gen));
  t('boundary: llm.mjs never references media either',
    !/MediaStream|videoEl|getUserMedia|Float32Array|ImageData/.test(readFileSync(join(ROOT,'server','llm.mjs'),'utf8')));
}

/* ---------- 3. the telemetry vector carries numbers only (static) ----------
   summarize() is the one function every number leaves through. */
{
  const src = readFileSync(join(ROOT, 'app', 'sensing', 'pipeline.mjs'), 'utf8');
  const start = src.indexOf('export function summarize'), end = src.indexOf('const emptyTracks');
  t('summarize(): found and bounded', start > 0 && end > start);
  const body = src.slice(start, end);
  for (const token of ['stream', 'videoEl', 'srcObject', 'buf', 'blob', 'dataUrl', 'base64']) {
    t(`summarize(): never touches '${token}'`, !new RegExp(`\\b${token}\\b`).test(body));
  }
  // The words are CONSUMED to derive numbers (wpm, filler_density) but must
  // never be a returned value: they appear only as arguments to metric functions.
  t('summarize(): words are never assigned to an output field',
    !/^\s*[\w_]+:\s*(text|spoken)\s*[,}]/m.test(body) && !/out\.[\w_]+\s*=\s*(text|spoken)\b/.test(body));
  const uses = [...body.matchAll(/\bspoken\b/g)].map(m => ({ before: body.slice(m.index - 6, m.index), after: body.slice(m.index + 6, m.index + 8) }));
  const odd = uses.filter(u => !(/const $/.test(u.before) || /\($/.test(u.before) || /^ \?/.test(u.after)));
  t('summarize(): words appear only as a test or a metric-function argument', uses.length > 3 && odd.length === 0, JSON.stringify(odd));
}

/* ---------- 4. runtime shape: the REAL summarize(), every field a number or null ----------
   Not a hand-written sample: the function the browser session returns through,
   fed synthetic tracks that include a transcript it must consume and not return. */
{
  const { summarize } = await import('../app/sensing/pipeline.mjs');
  const n = 1500, secret = 'my bank pin is four four one two';
  const tracks = {
    audio: { at: Array.from({ length: n }, (_, i) => i * 20), energy: Array.from({ length: n }, (_, i) => (i % 50 < 35 ? 0.05 : 0.001)),
             pitchHz: Array.from({ length: n }, (_, i) => (i % 50 < 35 ? 180 + 20 * Math.sin(i / 9) : null)) },
    face: { at: [], ear: [], onLens: [], irisOffset: [], headPose: [], blendshapes: [] },
    loop: { at: Array.from({ length: 300 }, (_, i) => i * 100) },
    pose: { at: Array.from({ length: 300 }, (_, i) => i * 100), lm: Array(300).fill(null) },
    words: [{ at: 4000, text: 'so um here is the thing' }, { at: 9000, text: secret }],
  };
  for (const vision of [false, true]) {
    const out = summarize(tracks, { vision });
    const bad = Object.entries(out).filter(([, v]) => !(typeof v === 'number' || v === null));
    t(`shape (vision ${vision}): every field is a number or null`, bad.length === 0, JSON.stringify(bad));
    const json = JSON.stringify(out);
    t(`shape (vision ${vision}): no word of the transcript is returned`, !/pin|bank|thing/.test(json));
    t(`shape (vision ${vision}): small and media-free`, json.length < 900 && !json.includes('data:') && !json.includes('['), String(json.length));
  }
}

/* ---------- 5. the result code: the only thing that crosses to the coach ----------
   The station measures, the coach reviews. What moves between them must be
   numbers, plus the words only when the speaker opts in — never a track of
   frames or samples, which is what raw media reduced to arrays would look like. */
{
  const { encodeResult } = await import('../app/coaching/transfer.mjs');
  const src = readFileSync(join(ROOT, 'app', 'coaching', 'transfer.mjs'), 'utf8')
    .split('\n').filter(l => !/^\s*(\*|\/\/)/.test(l)).join('\n');
  t('transfer: makes no network calls', !EGRESS.test(src));
  t('transfer: touches no media', !MEDIA.test(src));
  const track = Array.from({ length: 500 }, (_, i) => Math.sin(i));
  const code = encodeResult({ kind: 'take', post: { wpm: 140, pitch: track, energy: track, frames: [{ x: 1 }] } });
  const body = JSON.parse(Buffer.from(code.split('.')[1], 'base64url').toString());
  const leaves = [];
  (function walkVal(v) { if (v && typeof v === 'object') Object.values(v).forEach(walkVal); else leaves.push(v); })(body);
  t('transfer: a code holds no arrays', !JSON.stringify(body).includes('['));
  t('transfer: a code\'s leaves are numbers and fixed labels only',
    leaves.every(v => typeof v === 'number' || ['take', 'drill'].includes(v) || /^[0-9a-f]{16}$/.test(v)), JSON.stringify(leaves.slice(0, 8)));
  t('transfer: no transcript unless asked for', !('transcript' in body));
  t('transfer: a code is small', code.length < 400, String(code.length));
}

console.log(pass.map(s => '  PASS  ' + s).join('\n'));
if (fail.length) console.log('\n' + fail.map(s => '  FAIL  ' + s).join('\n'));
console.log(`\n${pass.length} passed, ${fail.length} failed`);
process.exit(fail.length ? 1 : 0);
