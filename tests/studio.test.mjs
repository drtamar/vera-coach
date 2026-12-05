/**
 * The studio, driven in a real browser, under both frame policies it meets.
 *
 * A claude.ai artifact frame does not delegate the microphone: probed in the
 * real viewer, `permissionsPolicy.allowsFeature('microphone')` is false and
 * getUserMedia fails whatever the viewer clicks. A local server allows it.
 * The studio must offer exactly the drills it can measure in each, and must
 * not tell anyone to "allow" a microphone the frame forbids.
 *
 * Skips cleanly when playwright is absent.
 */
import { spawn } from 'node:child_process';

let chromium;
try { ({ chromium } = await import('playwright')); }
catch {
  console.log('  SKIP  playwright not installed (npm i)');
  console.log('\n0 passed, 0 failed');
  process.exit(0);
}

const PORT = 4191;
const PAGE = `http://127.0.0.1:${PORT}/studio/index.html`;
const server = spawn('node', [new URL('../sandbox/serve.mjs', import.meta.url).pathname],
  { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 1200));
const stop = () => { try { server.kill(); } catch {} };
process.on('exit', stop);

const b = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const R = []; const t = (n, ok, x = '') => R.push(`  ${ok ? 'PASS' : 'FAIL'}  ${n}${ok ? '' : '  ' + x}`);

async function open({ forbidMic }) {
  const ctx = await b.newContext({ viewport: { width: 1100, height: 900 } });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('pageerror: ' + e.message));
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push('console: ' + m.text()); });
  if (forbidMic) {
    // what the real artifact viewer reports, measured by the probe
    await p.addInitScript(() => {
      const real = document.permissionsPolicy;
      const fake = { allowsFeature: f => (f === 'microphone' || f === 'camera') ? false : !!real?.allowsFeature?.(f) };
      Object.defineProperty(Document.prototype, 'permissionsPolicy', { get: () => fake, configurable: true });
    });
  }
  await p.goto(PAGE, { waitUntil: 'networkidle' });
  await p.click('[data-tab="drills"], [role="tab"]:has-text("Drills")').catch(() => {});
  await p.waitForTimeout(300);
  const runs = await p.$$eval('#drillList [data-run]', els => els.map(e => e.dataset.run));
  const mic = await p.textContent('#micTag');
  const rec = await p.textContent('#recommend');
  await ctx.close();
  return { runs, mic, rec, errs };
}

const allowed = await open({ forbidMic: false });
t('frame allows mic: no page errors', allowed.errs.length === 0, allowed.errs.join(' | '));
const STATION = ['0.1','0.2','1.1','1.2','1.3','1.4','1.5','1.6','2.1','2.2','3.1','3.2','3.3','3.4','5.1','5.3'];
t('frame allows mic: 16 drills offered (the 5 still blocked are not)',
  allowed.runs.join() === STATION.join(), allowed.runs.join(','));
t('frame allows mic: tag does not claim it is blocked', !/blocked/.test(allowed.mic), allowed.mic);

const forbidden = await open({ forbidMic: true });
t('frame forbids mic: no page errors', forbidden.errs.length === 0, forbidden.errs.join(' | '));
t('frame forbids mic: only the 5 unmeasured drills offered',
  forbidden.runs.length === 5 && ['3.1', '3.3', '3.4'].every(id => !forbidden.runs.includes(id)), forbidden.runs.join(','));
t('frame forbids mic: tag says so before anything is clicked', /blocked/.test(forbidden.mic), forbidden.mic);
t('frame forbids mic: nobody is told to "allow" it', !/Allow one/.test(forbidden.rec), forbidden.rec);

await b.close();

/* ---------- the station, for real: fake mic and camera, clock fast-forwarded ---------- */
const fb = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium',
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });

async function runDrill(id, { drillS, modelWaitMs = 60000 }) {
  const ctx = await fb.newContext({ viewport: { width: 1100, height: 900 } });
  await ctx.grantPermissions(['microphone', 'camera']);
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('pageerror: ' + e.message));
  await p.clock.install();
  await p.goto(PAGE, { waitUntil: 'networkidle' });
  await p.click('[role="tab"][data-v="drills"]');
  await p.click(`#drillList [data-run="${id}"]`);
  const notes = [], panels = [];
  for (const secs of [20, drillS, 20]) {
    await p.click('#phaseBtn');
    // wait for the devices (and, the first time, the models) — real time, not the fake clock
    const t0 = Date.now();
    while (Date.now() - t0 < modelWaitMs) {
      const live = await p.getAttribute('#runCard', 'data-live');
      const note = await p.textContent('#phaseNote');
      if (live === '1' || /would not load|did not open/.test(note)) break;
      await p.waitForTimeout(250);
    }
    notes.push(await p.textContent('#phaseNote'));
    if (secs === drillS) { await p.clock.runFor(1500); await p.waitForTimeout(100); panels.push(await p.textContent('#protoPanel')); }
    // one fake second at a time, with a real pause between, so real audio reaches
    // the analyser: fired in one burst, every read sees an empty buffer and the
    // page (correctly) voids the phase as silent
    for (let s = 0; s <= secs; s++) { await p.clock.runFor(1000); await p.waitForTimeout(40); }
    await p.waitForTimeout(400);
    if (/would not load|did not open/.test(notes.at(-1))) break;
  }
  const verdict = await p.textContent('#verdict');
  const finalNote = await p.textContent('#phaseNote');
  const code = await p.$eval('#verdict [data-code]', e => e.value).catch(() => null);
  await ctx.close();
  return { verdict, notes, finalNote, errs, panels, code };
}

let stationCode = null;
{
  const r = await runDrill('1.3', { drillS: 48 });
  stationCode = r.code;
  t('station 1.3: the verdict offers a code for the coach', /^VERA1\.[\w-]+\.[0-9a-f]{8}$/.test(r.code || ''), String(r.code).slice(0, 40));
  t('station 1.3: a full session runs with no page errors', r.errs.length === 0, r.errs.join(' | '));
  t('station 1.3: the verdict is reached', /Streak \d of 3/.test(r.verdict), r.verdict.slice(0, 200));
  t('station 1.3: speech onset is measured from the microphone', /speech_onset_latency_s\s*=\s*\d/.test(r.verdict), r.verdict);
  // headless Chromium has no speech service: word metrics must say so, not pass on zero words
  t('station 1.3: the drill shows a prompt and counts down before "talk"', /\d…/.test(r.panels[0] || ''), r.panels[0]);
  t('station 1.3: without recognised words, restarts and pace are "not measured", never zero',
    /restarts\s*not measured/.test(r.verdict) && /wpm\s*not measured/.test(r.verdict), r.verdict);
}
{
  const r = await runDrill('5.1', { drillS: 80 });
  t('station 5.1: a full session runs with no page errors', r.errs.length === 0, r.errs.join(' | '));
  t('station 5.1: the hostile question is put to the speaker', /“.+\?”/.test(r.panels[0] || ''), r.panels[0]);
  t('station 5.1: the verdict covers all three bars',
    ['bridge_latency_s', 'pitch_spike_ratio', 'negative_word_echoes'].every(m => r.verdict.includes(m)), r.verdict.slice(0, 300));
  // headless Chromium has no voices: the question is shown, and the page says how that changes the timing
  t('station 5.1: with no voice, the speaker is told the latency can only overstate', /can only overstate/.test(r.verdict), r.verdict);
}

/* The camera drill runs one 20 s phase in REAL time. A fake clock also fakes
   requestAnimationFrame, so fast-forwarding a camera phase would queue thousands of
   model inferences at once — a test artefact, not something a person meets. */
{
  const ctx = await fb.newContext({ viewport: { width: 1100, height: 900 } });
  await ctx.grantPermissions(['microphone', 'camera']);
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('pageerror: ' + e.message));
  await p.goto(PAGE, { waitUntil: 'networkidle' });
  await p.click('[role="tab"][data-v="drills"]');
  await p.click('#drillList [data-run="1.1"]');
  await p.click('#phaseBtn');
  const t0 = Date.now(); let note = '', live = null;
  while (Date.now() - t0 < 90000) {
    live = await p.getAttribute('#runCard', 'data-live');
    note = await p.textContent('#phaseNote');
    if (live === '1' || /would not load|did not open/.test(note)) break;
    await p.waitForTimeout(250);
  }
  if (/would not load/.test(note)) {
    t('station 1.1: models unavailable here, and the page says so plainly', true);
  } else {
    t('station 1.1: camera and models came up', live === '1', note);
    const preview = await p.isVisible('#camPreview');
    t('station 1.1: the speaker sees their own preview while measured', preview);
    await p.waitForFunction(() => !document.querySelector('#phaseBtn').disabled, null, { timeout: 60000 });
    note = await p.textContent('#phaseNote');
    t('station 1.1: a camera with no face in it measures no face, and says why',
      /saw your face in only \d+%/.test(note), note);
    t('station 1.1: the preview is gone once the phase ends', !(await p.isVisible('#camPreview')));
    t('station 1.1: no page errors', errs.length === 0, errs.join(' | '));
  }
  await ctx.close();
}
/* ---------- the coach: paste the station's code in ---------- */
{
  const ctx = await fb.newContext({ viewport: { width: 1100, height: 900 } });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push('pageerror: ' + e.message));
  await p.addInitScript(() => {
    const fake = { allowsFeature: f => !(f === 'microphone' || f === 'camera') };
    Object.defineProperty(Document.prototype, 'permissionsPolicy', { get: () => fake, configurable: true });
  });
  await p.goto(PAGE, { waitUntil: 'networkidle' });
  await p.click('[role="tab"][data-v="drills"]');
  t('coach: the import box is shown where the frame forbids the mic', await p.isVisible('#importCard'));
  const links = await p.$$eval('#drillList [data-station]', els => els.map(e => e.dataset.station + '|' + e.getAttribute('href')));
  t('coach: each drill only the station can measure links there (11)', links.length === 11
    && links.every(l => /^[\d.]+\|https:\/\/rawcdn\.githack\.com\/drtamar\/vera-coach\/[0-9a-f]{40}\/studio\/index\.html#drill=[\d.]+$/.test(l)), links.join(' '));
  await p.fill('#importCode', 'VERA1.garbage.00000000');
  await p.click('#importBtn');
  t('coach: a damaged code is refused with a reason', /changed or cut short/.test(await p.textContent('#importOut')));
  if (stationCode) {
    await p.fill('#importCode', stationCode);
    await p.click('#importBtn');
    const out = await p.textContent('#importOut');
    t('coach: the station\'s 1.3 result is imported and judged', /The Yap Protocol/.test(out) && /Streak 0 of 3/.test(out), out.slice(0, 200));
    t('coach: the verdict matches the station — onset measured, words not', /speech_onset_latency_s\s*=\s*\d/.test(out) && /restarts\s*not measured/.test(out), out);
    await p.fill('#importCode', stationCode);
    await p.click('#importBtn');
    t('coach: the same code a second time is refused', /Already imported/.test(await p.textContent('#importOut')));
    await p.reload({ waitUntil: 'networkidle' });
    await p.click('[role="tab"][data-v="drills"]');
    await p.fill('#importCode', stationCode);
    await p.click('#importBtn');
    t('coach: and still refused after a reload', /Already imported/.test(await p.textContent('#importOut')));
  }
  t('coach: no page errors', errs.length === 0, errs.join(' | '));
  await ctx.close();
}
/* ---------- the station opens straight onto a drill the coach linked ---------- */
{
  const ctx = await fb.newContext(); await ctx.grantPermissions(['microphone', 'camera']);
  const p = await ctx.newPage();
  await p.goto(PAGE + '#drill=3.2', { waitUntil: 'networkidle' });
  t('station: #drill=3.2 opens that drill ready to run',
    await p.isVisible('#runCard') && /Pasta-Sauce/.test(await p.textContent('#runName')));
  await ctx.close();
}
await fb.close(); stop();
console.log(R.join('\n'));
const failed = R.filter(r => r.includes('FAIL')).length;
console.log(`\n${R.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
