/**
 * Result codes: the only thing that crosses from the station to the coach.
 * Everything arriving is untrusted, so most of these are ways a code can be wrong.
 */
import { readFileSync } from 'node:fs';
import { encodeResult, decodeResult, checksum, rangeFor, alreadyImported, rememberImport,
         MAX_TRANSCRIPT_CHARS } from '../app/coaching/transfer.mjs';
import { recordSession } from '../app/coaching/session.mjs';

const pass = [], fail = [];
const t = (n, c, extra = '') => (c ? pass : fail).push(n + (c ? '' : `  ${extra}`));
const registry = JSON.parse(readFileSync(new URL('../registry/drills.json', import.meta.url)));

/* every graduation metric must have a plausible range, or a real result would be dropped */
{
  const names = [...new Set(registry.drills.flatMap(d => Object.keys(d.graduation || {})))];
  const missing = names.filter(n => !rangeFor(registry, n));
  t('every graduation metric has a plausible range', missing.length === 0, missing.join(','));
  const bad = Object.entries({ ...registry.metrics, ...registry.measures })
    .filter(([k, m]) => k !== '_note' && !(Array.isArray(m.plausible) && m.plausible[0] < m.plausible[1]));
  t('every plausible range is a real interval', bad.length === 0, bad.map(b => b[0]).join(','));
}

const pre  = { wpm: 171.2, filler_density: 0.061, speech_onset_latency_s: 3.4, restarts: 2, duration_s: 20 };
const post = { wpm: 138.04, filler_density: 0.021, speech_onset_latency_s: 1.1, restarts: 0, duration_s: 20 };

/* round trip */
{
  const code = encodeResult({ kind: 'drill', drill: '1.3', pre, post, at: 1700000000000 });
  t('code is plain text with the VERA1 prefix', /^VERA1\.[A-Za-z0-9_-]+\.[0-9a-f]{8}$/.test(code), code.slice(0, 40));
  const r = decodeResult(code, registry);
  t('round trip decodes', r.ok, r.error);
  t('round trip keeps every value', r.ok && r.result.post.wpm === 138.04 && r.result.pre.restarts === 2, JSON.stringify(r.result?.post));
  t('round trip resolves the drill', r.ok && r.result.drill?.name === 'The Yap Protocol');
  t('nothing dropped from a clean code', r.ok && r.dropped.length === 0, JSON.stringify(r.dropped));
  t('no transcript unless asked for', r.ok && r.result.transcript === null);
  const r2 = decodeResult(`  ${code.slice(0, 30)}\n${code.slice(30)}  `, registry);
  t('whitespace and line breaks from a paste are tolerated', r2.ok, r2.error);
  const c2 = encodeResult({ kind: 'drill', drill: '1.3', pre, post });
  t('two codes for the same numbers have different identities',
    decodeResult(c2, registry).result.nonce !== r.result.nonce);
}

/* transcript is opt-in and bounded */
{
  const code = encodeResult({ kind: 'take', post, transcript: 'I want to tell you about the café — “quietly”.' });
  const r = decodeResult(code, registry);
  t('opt-in transcript survives, unicode intact', r.ok && r.result.transcript === 'I want to tell you about the café — “quietly”.', r.result?.transcript);
  t('a take needs no drill', r.ok && r.result.kind === 'take' && r.result.drill === null);
  const long = decodeResult(encodeResult({ kind: 'take', post, transcript: 'word '.repeat(2000) }), registry);
  t('transcript is capped', long.ok && long.result.transcript.length <= MAX_TRANSCRIPT_CHARS);
}

/* ways a code arrives broken */
{
  const code = encodeResult({ kind: 'drill', drill: '1.3', pre, post });
  const [p, payload, sum] = code.split('.');
  const reject = (name, c, why) => { const r = decodeResult(c, registry); t(name, !r.ok && why.test(r.error), r.error || 'accepted'); };
  reject('truncated paste is refused', code.slice(0, -10), /copy it again|incomplete/);
  reject('missing checksum is refused', `${p}.${payload}`, /incomplete/);
  reject('a changed character is refused', `${p}.${payload.slice(0, 20)}${payload[20] === 'A' ? 'B' : 'A'}${payload.slice(21)}.${sum}`, /changed|cut short/);
  reject('wrong prefix is refused', `VERA2.${payload}.${sum}`, /VERA1/);
  reject('empty paste is refused', '   ', /Paste/);
  reject('a non-string is refused', null, /Not a result/);
  reject('an absurdly long paste is refused', 'VERA1.' + 'A'.repeat(7000) + '.00000000', /longer/);

  const forge = (body) => { const pl = Buffer.from(JSON.stringify(body)).toString('base64url'); return `VERA1.${pl}.${checksum(pl)}`; };
  const base = { v: 1, kind: 'drill', drill: '1.3', at: 1, nonce: 'abcdef0123456789', post };
  reject('unknown drill is refused', forge({ ...base, drill: '9.9' }), /No drill/);
  reject('other version is refused', forge({ ...base, v: 2 }), /different version/);
  reject('unknown kind is refused', forge({ ...base, kind: 'video' }), /does not say/);
  reject('missing nonce is refused', forge({ ...base, nonce: undefined }), /identity/);
  reject('code with nothing usable is refused', forge({ ...base, post: { colour: 3, wpm: 'fast' } }), /no measurement/);

  const r = decodeResult(forge({ ...base, post: { ...post, wpm: 9000, gaze_fixation_ratio: 1.7, made_up: 4, blink_rate: '12', pixels: [1, 2, 3] } }), registry);
  t('a partly bad code is kept, minus the bad values', r.ok && r.result.post.filler_density === 0.021 && !('wpm' in r.result.post));
  t('each dropped value is named with its reason', r.ok && r.dropped.length === 5
    && r.dropped.some(d => /wpm: 9000 is outside/.test(d)) && r.dropped.some(d => /made_up: not a metric/.test(d))
    && r.dropped.some(d => /blink_rate: not a number/.test(d)), JSON.stringify(r.dropped));
}

/* a protocol drill carries its judged vector separately from the after-take */
{
  const judged = { ...post, word_count_reduction: 0.8, wpm: 141 };
  const r = decodeResult(encodeResult({ kind: 'drill', drill: '3.2', pre, post, judged }), registry);
  t('judged vector survives alongside the after-take', r.ok && r.result.judged.word_count_reduction === 0.8 && r.result.post.wpm === 138.04);
  t('a code without one decodes judged as null', decodeResult(encodeResult({ kind: 'drill', drill: '1.3', post }), registry).result.judged === null);
}

/* encoding only ever writes numbers */
{
  const code = encodeResult({ kind: 'drill', drill: '1.3', post: { wpm: 140, track: [1, 2, 3], note: 'x', nan: NaN, inf: Infinity } });
  const body = JSON.parse(Buffer.from(code.split('.')[1], 'base64url').toString());
  t('encoding drops arrays, strings and non-finite numbers', Object.keys(body.post).join() === 'wpm', JSON.stringify(body.post));
  let threw = false; try { encodeResult({ kind: 'drill', post }); } catch { threw = true; }
  t('a drill code without a drill id is a caller bug, and throws', threw);
}

/* the coach side: an import counts once, and feeds the same session record */
{
  const store = {}; let seen = [];
  const code = encodeResult({ kind: 'drill', drill: '1.3', pre, post });
  const r = decodeResult(code, registry);
  t('first import is new', !alreadyImported(seen, r.result.nonce));
  const outcome = recordSession(store, r.result.drill, { pre: r.result.pre, post: r.result.post, at: r.result.at });
  seen = rememberImport(seen, r.result.nonce);
  t('an imported session is judged by the drill\'s own bar', outcome.passed === true, JSON.stringify(outcome.checks));
  t('it counts toward the streak', store['1.3'].streak === 1);
  t('the same code a second time is recognised', alreadyImported(seen, decodeResult(code, registry).result.nonce));
  t('the remembered list is bounded', rememberImport(Array.from({ length: 300 }, (_, i) => String(i)), 'x').length === 200);
}

for (const p of pass) console.log('  PASS  ' + p);
for (const f of fail) console.log('  FAIL  ' + f);
console.log(`\n${pass.length} passed, ${fail.length} failed`);
process.exit(fail.length ? 1 : 0);
