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
t('frame allows mic: 8 drills offered (5 unmeasured + 3.1, 3.3, 3.4)', allowed.runs.length === 8, allowed.runs.join(','));
t('frame allows mic: tag does not claim it is blocked', !/blocked/.test(allowed.mic), allowed.mic);

const forbidden = await open({ forbidMic: true });
t('frame forbids mic: no page errors', forbidden.errs.length === 0, forbidden.errs.join(' | '));
t('frame forbids mic: only the 5 unmeasured drills offered',
  forbidden.runs.length === 5 && ['3.1', '3.3', '3.4'].every(id => !forbidden.runs.includes(id)), forbidden.runs.join(','));
t('frame forbids mic: tag says so before anything is clicked', /blocked/.test(forbidden.mic), forbidden.mic);
t('frame forbids mic: nobody is told to "allow" it', !/Allow one/.test(forbidden.rec), forbidden.rec);

await b.close(); stop();
console.log(R.join('\n'));
const failed = R.filter(r => r.includes('FAIL')).length;
console.log(`\n${R.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
