/**
 * Drill protocols, run end to end on a virtual clock against synthetic sessions
 * whose answers are known: the script records its times, then measure() reads
 * windows of the session through the real summarize().
 */
import { readFileSync } from 'node:fs';
import { protocolFor, judgedVector, PROTOCOL_METRICS, ASR_LAG_MS } from '../app/coaching/protocols.mjs';
import { summarize, AUDIO_METRICS, VISION_METRICS } from '../app/sensing/pipeline.mjs';
import { runnability, recordSession } from '../app/coaching/session.mjs';

const pass = [], fail = [];
const t = (n, c, extra = '') => (c ? pass : fail).push(n + (c ? '' : `  ${extra}`));
const registry = JSON.parse(readFileSync(new URL('../registry/drills.json', import.meta.url)));
const prompts = JSON.parse(readFileSync(new URL('../registry/prompts.json', import.meta.url)));
const byId = id => registry.drills.find(d => d.id === id);
const near = (a, b, eps = 0.02) => Number.isFinite(a) && Math.abs(a - b) <= eps;

/** Run a protocol's script on a virtual clock. `sayMs` is how long speech takes; null = no voice. */
async function runScript(proto, { sayMs = 3000 } = {}) {
  let clock = 0; const shown = [];
  const ctx = {
    events: {}, ended: false,
    now: () => clock,
    wait: async ms => { clock += ms; },
    show: text => shown.push(text),
    say: async () => { if (sayMs === null) return false; clock += sayMs; return true; },
    end: () => { ctx.ended = true; },
  };
  await proto.script(ctx);
  return { events: ctx.events, shown, ended: ctx.ended, clock };
}

/** Synthetic session: energy/pitch as functions of time (ms), words at given times. */
function session(totalMs, { energy, pitch = () => null, words = [] }) {
  const n = Math.ceil(totalMs / 20);
  const at = Array.from({ length: n }, (_, i) => i * 20);
  const tracks = {
    audio: { at, energy: at.map(energy), pitchHz: at.map(pitch) },
    face: { at: [], ear: [], onLens: [], irisOffset: [], headPose: [], blendshapes: [] },
    loop: { at: [] }, pose: { at: [], lm: [] }, words,
  };
  return { tracks, window: (from, to) => summarize(tracks, { from, to }) };
}
const say = n => Array(n).fill('word').join(' ');

/* ---------- the prompt bank ---------- */
{
  t('prompts: banks are populated', prompts.yap.length >= 10 && prompts.condense.length >= 5 && prompts.hostile.length >= 5);
  t('prompts: every hostile question carries loaded terms that occur in it',
    prompts.hostile.every(q => q.loaded.length && q.loaded.some(l => q.question.toLowerCase().includes(l.toLowerCase()))));
  t('prompts: marked as original', /ORIGINAL/.test(prompts._provenance));
}

/* ---------- 1.3 Yap: onset after the countdown, restarts, pace ---------- */
{
  const p = protocolFor('1.3', prompts, { rng: () => 0 });
  const run = await runScript(p);
  t('1.3: the prompt is shown, then a 3-2-1 countdown', run.shown[0].includes(prompts.yap[0]) && run.shown.some(s => s.endsWith('1…')));
  t('1.3: talking starts after 3 s of countdown', run.events.talkAt === 3000, String(run.events.talkAt));
  const s = session(48000, {
    energy: ms => (ms >= 4200 ? 0.06 : 0.001),
    words: [{ at: 9000, text: 'so the kitchen is small and bright' }, { at: 20000, text: 'um let me start over the kitchen' }],
  });
  const m = p.measure({ window: s.window, words: s.tracks.words, events: run.events }).metrics;
  t('1.3: onset is measured from "talk", not from the prompt (1.2 s)', near(m.speech_onset_latency_s, 1.2), String(m.speech_onset_latency_s));
  t('1.3: the announced restart is counted', m.restarts === 1, String(m.restarts));
  const judged = judgedVector(byId('1.3'), { pre: {}, post: { wpm: 999 }, drillMetrics: m });
  t('1.3: the drill window, not the after-take, is what is judged', judged.wpm === m.wpm && judged.restarts === 1);
  const none = p.measure({ window: session(48000, { energy: () => 0.001 }).window, words: [], events: run.events });
  t('1.3: silence after "talk" is reported, not scored as instant', none.metrics.speech_onset_latency_s === null && /No speech/.test(none.notes[0]));
}

/* ---------- 3.2 Pasta-Sauce: three shrinking rounds ---------- */
{
  const p = protocolFor('3.2', prompts, { rng: () => 0 });
  const run = await runScript(p);
  const r = run.events.rounds;
  t('3.2: three rounds of 60, 30 and 15 s', r.length === 3 && r.map(x => (x.to - x.from) / 1000).join() === '60,30,15', JSON.stringify(r));
  t('3.2: the phase is long enough for all of it', p.seconds * 1000 >= run.clock, `${p.seconds} vs ${run.clock / 1000}`);
  // 140, 70 and 30 words, the last chunk of round 1 arriving just after it ends (recogniser lag)
  const words = [
    { at: r[0].from + 20000, text: say(100) }, { at: r[0].to + ASR_LAG_MS - 200, text: say(40) },
    { at: r[1].from + 15000, text: say(70) }, { at: r[2].from + 10000, text: say(30) },
  ];
  const s = session(run.clock, { energy: () => 0.06, words });
  const out = p.measure({ window: s.window, words, events: run.events });
  t('3.2: reduction = (140 − 30) / 140', near(out.metrics.word_count_reduction, 110 / 140, 0.001), String(out.metrics.word_count_reduction));
  t('3.2: words arriving just after a round still count to it', /140 → 70 → 30/.test(out.notes[0]), out.notes[0]);
  t('3.2: pace across the rounds is 240 words in 105 s', near(out.metrics.wpm, 240 / 105 * 60, 0.01), String(out.metrics.wpm));
  t('3.2: graduates at ≥ 0.75 and 130–155 wpm', recordSession({}, byId('3.2'), { post: {}, judged: judgedVector(byId('3.2'), { post: {}, drillMetrics: out.metrics }) }).passed);
  const silent = p.measure({ window: session(run.clock, { energy: () => 0.06 }).window, words: [], events: run.events });
  t('3.2: no words recognised means not measured, with the reason', !('word_count_reduction' in silent.metrics) && /No words/.test(silent.notes[0]));
}

/* ---------- 5.1 ABC: spoken question, bridge, echoes, pitch spike ---------- */
{
  const qi = prompts.hostile.findIndex(q => q.loaded.includes('disaster'));
  const p = protocolFor('5.1', prompts, { rng: () => qi / prompts.hostile.length });
  t('5.1: the hostile question is the one picked', /disaster/.test(p.question));
  const run = await runScript(p);
  const qEnd = run.events.questionEnd;
  t('5.1: question end is recorded after it is spoken', qEnd === 1500 + 3000 && run.events.questionHeard === true, String(qEnd));
  t('5.1: the phase ends when the answer window closes', run.ended && run.clock === qEnd + 60000);
  const words = [
    { at: qEnd + 2500, text: "I hear the concern, but it wasn't a disaster" },
    { at: qEnd + 6000, text: "what's critical here is what customers got" },
    { at: qEnd + 20000, text: 'here is the number' },
  ];
  const calm = session(run.clock, { energy: () => 0.06, pitch: ms => (ms >= qEnd ? 190 : 180), words });
  const m = p.measure({ window: calm.window, words, events: run.events, pre: { pitch_median_hz: 180 } }).metrics;
  t('5.1: bridge latency is to the first bridge phrase (6 s, an upper bound)', near(m.bridge_latency_s, 6), String(m.bridge_latency_s));
  t('5.1: repeating "disaster" is an echo', m.negative_word_echoes === 1, String(m.negative_word_echoes));
  t('5.1: a steady pitch is a small ratio (190 / 180 − 1)', near(m.pitch_spike_ratio, 10 / 180, 0.001), String(m.pitch_spike_ratio));
  const spiky = session(run.clock, { energy: () => 0.06, pitch: ms => (ms >= qEnd && ms < qEnd + 3000 ? 230 : 180), words });
  t('5.1: a defensive jump in pitch is caught', p.measure({ window: spiky.window, words, events: run.events, pre: { pitch_median_hz: 180 } }).metrics.pitch_spike_ratio > 0.1);
  // one octave error frame must not fake a spike: the 95th percentile ignores it
  const octave = session(run.clock, { energy: () => 0.06, pitch: ms => (ms === qEnd + 1000 ? 380 : 185), words });
  t('5.1: a single octave-error frame does not count as a spike', p.measure({ window: octave.window, words, events: run.events, pre: { pitch_median_hz: 180 } }).metrics.pitch_spike_ratio < 0.1);
  const noBridge = p.measure({ window: calm.window, words: words.slice(0, 1), events: run.events, pre: { pitch_median_hz: 180 } });
  t('5.1: no bridge phrase is "not measured" with the reason, never a passing number',
    noBridge.metrics.bridge_latency_s === null && noBridge.notes.some(n => /No bridge phrase/.test(n)));
  // a voice that fails after a long wait must not start the clock late
  const hung = await (async () => {
    let clock = 0; const ctx = { events: {}, now: () => clock, wait: async ms => { clock += ms; }, show() {},
      say: async () => { clock += 10000; return false; }, end() {} };
    await p.script(ctx); return ctx.events;
  })();
  t('5.1: a voice that fails is timed from when the question appeared, never later', hung.questionEnd === 1500, String(hung.questionEnd));
  const silent = await runScript(p, { sayMs: null });
  t('5.1: with no voice, the question is shown and the speaker is told how it is timed',
    silent.events.questionHeard === false &&
    p.measure({ window: calm.window, words, events: silent.events, pre: { pitch_median_hz: 180 } }).notes.some(n => /can only overstate/.test(n)));
}

/* ---------- 5.3 Accordion: energy held, landing on the cue ---------- */
{
  const p = protocolFor('5.3', prompts);
  const run = await runScript(p);
  const cueEnd = run.events.cueEnd;
  t('5.3: the cue comes at the midpoint (300 s) and is spoken', cueEnd === 303000 && run.events.cueHeard, String(cueEnd));
  const stop = cueEnd + 58000;                        // landed 2 s early
  const s = session(run.clock, { energy: ms => (ms >= stop ? 0.001 : ms < 60000 ? 0.08 : ms >= stop - 60000 ? 0.075 : 0.07) });
  const m = p.measure({ window: s.window, words: [], events: run.events }).metrics;
  t('5.3: timing error is 2 s', near(m.conclusion_timing_error_s, 2, 0.05), String(m.conclusion_timing_error_s));
  t('5.3: energy decay is 1 − 0.075 / 0.08', near(m.vocal_energy_decay, 1 - 0.075 / 0.08, 0.002), String(m.vocal_energy_decay));
  t('5.3: graduates (decay < 0.1, error ≤ 5 s)', recordSession({}, byId('5.3'), { post: {}, judged: judgedVector(byId('5.3'), { post: {}, drillMetrics: m }) }).passed);
  const fading = session(run.clock, { energy: ms => (ms >= stop ? 0.001 : ms < 60000 ? 0.08 : 0.05) });
  t('5.3: fading energy fails', p.measure({ window: fading.window, words: [], events: run.events }).metrics.vocal_energy_decay > 0.1);
}

/* ---------- 1.2 Second Circle: pitch against the baseline ---------- */
{
  const d = byId('1.2');
  t('1.2: no in-phase script', protocolFor('1.2', prompts) === null);
  t('1.2: pitch shift is after-take minus baseline, in semitones',
    judgedVector(d, { pre: { pitch_median_st: 30 }, post: { pitch_median_st: 29.5 } }).pitch_baseline_shift === -0.5);
  t('1.2: no voiced baseline means no shift, not zero',
    judgedVector(d, { pre: { pitch_median_st: null }, post: { pitch_median_st: 29.5 } }).pitch_baseline_shift === null);
  t('1.2: drills that do not need it do not get it', !('pitch_baseline_shift' in judgedVector(byId('3.1'), { pre: { pitch_median_st: 1 }, post: { pitch_median_st: 2 } })));
}

/* ---------- what the station can now run ---------- */
{
  const station = { produced: new Set([...AUDIO_METRICS, ...VISION_METRICS, ...PROTOCOL_METRICS]) };
  const ids = registry.drills.filter(d => runnability(d, station).runnable).map(d => d.id);
  t('station: 16 drills runnable', ids.length === 16, ids.join());
  const blocked = registry.drills.filter(d => !runnability(d, station).runnable)
    .map(d => `${d.id}:${runnability(d, station).missing.join('+')}`);
  t('station: the 5 still blocked are named, each with its missing metric',
    blocked.join(' ') === '2.3:eye_flash_clean_events 4.1:transcription_stumbles 4.2:scroll_lead_s+tempo_variance_wpm 4.3:reflection_glance_duration_s 5.2:recovery_pause_s',
    blocked.join(' '));
  const noCam = { produced: new Set([...AUDIO_METRICS, ...PROTOCOL_METRICS]) };
  const mic = registry.drills.filter(d => runnability(d, noCam).runnable).map(d => d.id).join();
  t('station without a camera: 12 — every camera drill drops out, 1.2 too (it needs the shoulders)',
    mic === '0.1,0.2,1.3,1.4,1.5,1.6,3.1,3.2,3.3,3.4,5.1,5.3', mic);
}

for (const p of pass) console.log('  PASS  ' + p);
for (const f of fail) console.log('  FAIL  ' + f);
console.log(`\n${pass.length} passed, ${fail.length} failed`);
process.exit(fail.length ? 1 : 0);
