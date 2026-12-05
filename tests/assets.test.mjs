/**
 * Do the files the vision pipeline loads actually exist?
 *
 * Fixture tests cannot answer this by construction — they never touch the
 * network — which is how a model URL pointing at a nonexistent object survived
 * every suite in this repository. This one asks the hosts.
 *
 * Skips, rather than fails, when the network is unreachable, so it does not
 * break an offline run. A 4xx is a real failure.
 */
import { REMOTE_ASSETS, WASM_FILES } from '../app/sensing/pipeline.mjs';

const pass = [], fail = [];
const t = (n, c, extra = '') => (c ? pass : fail).push(n + (c ? '' : `  ${extra}`));

const urls = {
  bundle: REMOTE_ASSETS.bundle,
  faceModel: REMOTE_ASSETS.faceModel,
  poseModel: REMOTE_ASSETS.poseModel,
  ...Object.fromEntries(WASM_FILES.map(f => [f, `${REMOTE_ASSETS.wasmBase}/${f}`])),
};

async function probe(url) {
  // HEAD is not honoured everywhere; a ranged GET of one byte is
  const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, redirect: 'follow' });
  return { status: res.status, type: res.headers.get('content-type') || '' };
}

let offline = false;
try { await fetch('https://cdn.jsdelivr.net/', { method: 'HEAD' }); }
catch { offline = true; }

if (offline) {
  console.log('  SKIP  network unreachable — asset existence not checked');
  console.log('\n0 passed, 0 failed');
  process.exit(0);
}

for (const [name, url] of Object.entries(urls)) {
  let r;
  try { r = await probe(url); } catch (e) { t(`${name} reachable`, false, String(e)); continue; }
  t(`${name} exists`, r.status === 200 || r.status === 206, `HTTP ${r.status}  ${url}`);
  // A storage bucket answers a missing key with an XML error page, which is a
  // 404 here but can be a 200 behind some proxies. Never accept XML as a model.
  if (name.endsWith('Model')) t(`${name} is not an XML error page`, !/xml/i.test(r.type), r.type);
}

/* The station the coach links to: the studio page and the modules it imports, as the CDN
   serves them. A wrong content type here (text/plain for the page, say) breaks the station
   for everyone even though every file "exists". */
{
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../studio/index.html', import.meta.url), 'utf8');
  const station = /const STATION_URL = '([^']+)'/.exec(src)?.[1];
  t('station: the coach names a station URL', !!station);
  if (station) {
    const base = station.replace(/studio\/index\.html$/, '');
    for (const [path, type] of [['studio/index.html', /html/], ['app/sensing/pipeline.mjs', /javascript/],
                                ['app/coaching/transfer.mjs', /javascript/], ['registry/prompts.json', /json/]]) {
      let r;
      try { r = await probe(base + path); } catch (e) { t(`station serves ${path}`, false, String(e)); continue; }
      t(`station serves ${path} as ${type.source}`, (r.status === 200 || r.status === 206) && type.test(r.type), `HTTP ${r.status} ${r.type}`);
    }
  }
}

console.log(pass.map(s => '  PASS  ' + s).join('\n'));
if (fail.length) console.log('\n' + fail.map(s => '  FAIL  ' + s).join('\n'));
console.log(`\n${pass.length} passed, ${fail.length} failed`);
process.exit(fail.length ? 1 : 0);
