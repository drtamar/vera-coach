/**
 * The server on your own domain: sign-in, sessions, progress storage, what it
 * will and will not serve, and the headers that let the camera work while
 * keeping everything else out.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp, hashPassword, verifyPassword, makeSession, readSession, servablePath,
         inlineScriptHashes, openStore } from '../server/app.mjs';

const pass = [], fail = [];
const t = (n, c, extra = '') => (c ? pass : fail).push(n + (c ? '' : `  ${extra}`));

const PASSWORD = 'correct horse battery staple';
const SECRET = 'x'.repeat(64);
const dataDir = mkdtempSync(join(tmpdir(), 'vera-app-'));
const hash = await hashPassword(PASSWORD);

/* ---------- pure parts ---------- */
t('password: right one verifies', await verifyPassword(PASSWORD, hash));
t('password: wrong one does not', !(await verifyPassword('correct horse battery stapler', hash)));
t('password: the stored form holds no password', !hash.includes(PASSWORD) && /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(hash));
t('password: garbage stored value never verifies', !(await verifyPassword('x', 'plain')) && !(await verifyPassword('x', '')));
const s = makeSession(SECRET, 'me', 30, 1000);
t('session: round trip', readSession(SECRET, s, 2000) === 'me');
t('session: expired is refused', readSession(SECRET, makeSession(SECRET, 'me', 1, 0), 2 * 864e5) === null);
t('session: another secret is refused', readSession('y'.repeat(64), s, 2000) === null);
const [u, exp, sig] = s.split('.');
t('session: a changed user is refused', readSession(SECRET, `${Buffer.from('admin').toString('base64url')}.${exp}.${sig}`, 2000) === null);
t('session: a changed expiry is refused', readSession(SECRET, `${u}.${Number(exp) * 10}.${sig}`, 2000) === null);
t('static: the studio is served', !!servablePath('/studio/index.html'));
t('static: an engine module is served', !!servablePath('/app/sensing/pipeline.mjs'));
t('static: the four browser-side server modules are served', ['generate', 'llm', 'auth', 'tools'].every(f => servablePath(`/server/${f}.mjs`)));
for (const bad of ['/server/app.mjs', '/server/research.mjs', '/data/vera.sqlite', '/deploy/.env', '/.env', '/.git/config',
                   '/studio/../server/app.mjs', '/app/%2e%2e/server/app.mjs', '/package.json', '/studio/', '/app/.secret.mjs',
                   '/registry/../../etc/passwd', '/studio/index.html%00.png']) {
  t(`static: refuses ${bad}`, servablePath(bad) === null);
}
const hashes = inlineScriptHashes('<script type="module">a()</script><script src="x.js"></script>');
t('csp: hashes inline scripts only', hashes.length === 1 && /^'sha256-[A-Za-z0-9+/=]+'$/.test(hashes[0]));

/* ---------- the store ---------- */
{
  const st = await openStore(mkdtempSync(join(tmpdir(), 'vera-store-')));
  t('store: empty to start', st.read('me', 'state').version === 0);
  t('store: first write gets version 1', st.write('me', 'state', { a: 1 }, 0) === 1);
  t('store: a writer that saw version 1 can write', st.write('me', 'state', { a: 2 }, 1) === 2);
  t('store: a writer that saw an older version is refused', st.write('me', 'state', { a: 3 }, 1) === null);
  t('store: the refused write changed nothing', st.read('me', 'state').value.a === 2);
  t('store: a second "first write" is refused', st.write('me', 'state', { a: 4 }, 0) === null);
  st.close();
}

/* ---------- refuses to start unconfigured ---------- */
for (const [why, opts] of [['no password hash', { sessionSecret: SECRET }], ['short secret', { passwordHash: hash, sessionSecret: 'short' }]]) {
  let threw = false; try { await createApp({ ...opts, dataDir }); } catch { threw = true; }
  t(`config: refuses to start with ${why}`, threw);
}

/* ---------- over HTTP ---------- */
let clock = 1_000_000;
const server = await createApp({ passwordHash: hash, sessionSecret: SECRET, dataDir, secureCookies: false, trustProxy: true,
                                 loginLimit: { attempts: 3, windowMs: 60000 }, now: () => clock });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const req = (path, { method = 'GET', body, cookie, app = true, ip } = {}) => fetch(base + path, {
  method, redirect: 'manual',
  headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(app ? { 'x-vera': '1' } : {}),
             ...(cookie ? { cookie } : {}), ...(ip ? { 'x-forwarded-for': ip } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body),
});

{
  const r = await req('/');
  t('http: signed out, / goes to the sign-in page', r.status === 302 && r.headers.get('location') === '/login');
  const app = await req('/studio/index.html');
  t('http: signed out, the app itself is not served', app.status === 302);
  t('http: signed out, the API answers 401', (await req('/api/progress')).status === 401);
  const login = await req('/login');
  const html = await login.text();
  t('http: the sign-in page loads', login.status === 200 && /Sign in to practise/.test(html));
  t('http: its inline script is allowed by hash, nothing else inline', login.headers.get('content-security-policy').includes(inlineScriptHashes(html)[0]));
  t('http: health check needs no sign-in', (await req('/healthz')).status === 200);
}

let cookie;
{
  t('login: wrong password is 401', (await req('/api/login', { method: 'POST', body: { password: 'nope' }, ip: '9.9.9.9' })).status === 401);
  t('login: without the app header it is refused (no cross-site form posts)',
    (await req('/api/login', { method: 'POST', body: { password: PASSWORD }, app: false })).status === 400);
  const ok = await req('/api/login', { method: 'POST', body: { password: PASSWORD } });
  const set = ok.headers.get('set-cookie') || '';
  t('login: right password sets a session cookie', ok.status === 200 && /^vera_session=[^;]+;/.test(set));
  t('login: the cookie is HttpOnly and SameSite', /HttpOnly/.test(set) && /SameSite=Lax/.test(set));
  cookie = set.split(';')[0];
  // brute force from one address is throttled
  for (let i = 0; i < 2; i++) await req('/api/login', { method: 'POST', body: { password: 'nope' }, ip: '9.9.9.9' });
  const blocked = await req('/api/login', { method: 'POST', body: { password: PASSWORD }, ip: '9.9.9.9' });
  t('login: after 3 failures, even the right password waits', blocked.status === 429);
  t('login: another address is not affected', (await req('/api/login', { method: 'POST', body: { password: PASSWORD }, ip: '8.8.8.8' })).status === 200);
  clock += 61000;
  t('login: the throttle lifts after the window', (await req('/api/login', { method: 'POST', body: { password: PASSWORD }, ip: '9.9.9.9' })).status === 200);
}

{
  const r = await req('/', { cookie });
  t('http: signed in, / opens the studio', r.status === 302 && r.headers.get('location') === '/studio/index.html');
  const page = await req('/studio/index.html', { cookie });
  const html = await page.text();
  const csp = page.headers.get('content-security-policy');
  t('http: signed in, the studio is served as HTML', page.status === 200 && /text\/html/.test(page.headers.get('content-type')) && /VERA Studio/.test(html));
  t('headers: camera and microphone allowed for this site only', page.headers.get('permissions-policy').includes('camera=(self)') && page.headers.get('permissions-policy').includes('microphone=(self)'));
  t('headers: the studio\'s inline script is allowed by its hash', inlineScriptHashes(html).every(h => csp.includes(h)));
  t('headers: no unsafe-inline scripts', !/script-src[^;]*'unsafe-inline'/.test(csp));
  t('headers: WASM allowed, framing refused', csp.includes("'wasm-unsafe-eval'") && csp.includes("frame-ancestors 'none'"));
  t('headers: nosniff and no referrer', page.headers.get('x-content-type-options') === 'nosniff' && page.headers.get('referrer-policy') === 'no-referrer');
  const mod = await req('/app/sensing/pipeline.mjs', { cookie });
  t('http: modules are served as JavaScript', mod.status === 200 && /javascript/.test(mod.headers.get('content-type')));
  t('http: the server\'s own code is not served', (await req('/server/app.mjs', { cookie })).status === 404);
  t('http: the database is not served', (await req('/data/vera.sqlite', { cookie })).status === 404);
  t('http: a tampered cookie is treated as signed out', (await req('/api/progress', { cookie: cookie.slice(0, -2) + 'AA' })).status === 401);
}

{
  const g0 = await (await req('/api/progress', { cookie })).json();
  t('progress: empty to start', g0.state === null && g0.version === 0);
  const put1 = await req('/api/progress', { method: 'PUT', cookie, body: { state: { drills: { '1.3': { streak: 1 } } }, version: 0 } });
  t('progress: saved', put1.status === 200 && (await put1.json()).version === 1);
  const g1 = await (await req('/api/progress', { cookie })).json();
  t('progress: read back from the server', g1.state.drills['1.3'].streak === 1 && g1.version === 1);
  const stale = await req('/api/progress', { method: 'PUT', cookie, body: { state: { drills: {} }, version: 0 } });
  t('progress: a write from a stale tab is refused, not silently merged', stale.status === 409);
  t('progress: and nothing was lost', (await (await req('/api/progress', { cookie })).json()).state.drills['1.3'].streak === 1);
  t('progress: a write without the app header is refused', (await req('/api/progress', { method: 'PUT', cookie, app: false, body: { state: {}, version: 1 } })).status === 400);
  t('progress: not an object is refused', (await req('/api/progress', { method: 'PUT', cookie, body: { state: [1], version: 1 } })).status === 400);
  const big = await req('/api/progress', { method: 'PUT', cookie, body: { state: { x: 'a'.repeat(3 * 1024 * 1024) }, version: 1 } }).catch(e => ({ status: 'network error: ' + e.message }));
  t('progress: an oversized write gets a clear 413, not a dropped connection', big.status === 413, String(big.status));
  const logout = await req('/api/logout', { method: 'POST', cookie, body: {} });
  t('logout: clears the cookie', /vera_session=;/.test(logout.headers.get('set-cookie') || ''));
}

/* without a proxy in front, a forged X-Forwarded-For cannot dodge the throttle */
{
  const direct = await createApp({ passwordHash: hash, sessionSecret: SECRET, dataDir: mkdtempSync(join(tmpdir(), 'vera-direct-')),
                                   secureCookies: false, loginLimit: { attempts: 2, windowMs: 60000 } });
  await new Promise(r => direct.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${direct.address().port}/api/login`;
  const tryAs = ip => fetch(at, { method: 'POST', headers: { 'content-type': 'application/json', 'x-vera': '1', 'x-forwarded-for': ip },
                                  body: JSON.stringify({ password: 'nope' }) }).then(r => r.status);
  await tryAs('1.1.1.1'); await tryAs('2.2.2.2');
  t('throttle: a forged forwarding header does not reset the count when no proxy is trusted', (await tryAs('3.3.3.3')) === 429);
  await new Promise(r => direct.close(r));
}

/* ---------- the AI endpoints, against a fake provider ---------- */
{
  let behaviour = () => ({ deltas: ['Cut ', 'the background.'], usage: { input: 1000, output: 500 }, model: 'claude-opus-5-5' });
  const fake = (name) => ({ name, model: 'claude-opus-5-5', async chat({ messages, onText, signal }) {
    const b = behaviour(messages);
    if (b.throw) throw b.throw;
    for (const d of b.deltas) { if (signal?.aborted) throw Object.assign(new Error('x'), { name: 'AbortError' }); onText(d); }
    return { text: b.deltas.join(''), usage: b.usage, model: b.model };
  } });
  const env = { VERA_MONTHLY_CAP_USD: '0.05' };
  const aiFor = (task) => task === 'chat' || task === 'review' ? { adapter: fake('anthropic') } : { error: `No AI chosen for ${task}.` };
  const aiApp = await createApp({ passwordHash: hash, sessionSecret: SECRET, dataDir: mkdtempSync(join(tmpdir(), 'vera-ai-')), secureCookies: false, env, aiFor });
  await new Promise(r => aiApp.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${aiApp.address().port}`;
  const c = 'vera_session=' + makeSession(SECRET, 'me');
  const ask = (body, cookieHeader = c) => fetch(at + '/api/ai/complete', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-vera': '1', cookie: cookieHeader }, body: JSON.stringify(body) });
  const events = async (r) => (await r.text()).split('\n\n').filter(Boolean).map(l => JSON.parse(l.replace(/^data: /, '')));

  const st = await (await fetch(at + '/api/ai/status', { headers: { cookie: c } })).json();
  t('ai: status names the provider per task', st.tasks.chat.provider === 'anthropic' && st.tasks.review.model === 'claude-opus-5-5');
  t('ai: status explains an unconfigured task', /No AI chosen for research/.test(st.tasks.research.error));
  t('ai: status shows the monthly cap', st.cap.usd === 0.05 && st.month.cost === 0);

  const r1 = await ask({ task: 'chat', input: [{ role: 'user', content: 'Help me open the video.' }] });
  const ev1 = await events(r1);
  t('ai: the reply streams as events', /text\/event-stream/.test(r1.headers.get('content-type')) && ev1.filter(e => e.delta).map(e => e.delta).join('') === 'Cut the background.');
  const done = ev1.find(e => e.done);
  t('ai: the last event carries model, tokens and cost', done?.model === 'claude-opus-5-5' && done.usage.input === 1000 && Math.abs(done.cost - (1000 * 4 + 500 * 20) / 1e6) < 1e-12, JSON.stringify(done));
  const st2 = await (await fetch(at + '/api/ai/status', { headers: { cookie: c } })).json();
  t('ai: the call is recorded for the month', st2.month.calls === 1 && st2.month.tokens === 1500 && Math.abs(st2.month.cost - 0.014) < 1e-9, JSON.stringify(st2.month));

  // a plain string is accepted as one user message
  t('ai: a plain string is one user message', (await events(await ask({ task: 'review', input: 'Review this take.' }))).some(e => e.done));
  // spend is now 0.028; one more call reaches 0.042, the next 0.056 — over the 0.05 cap
  await events(await ask({ task: 'chat', input: 'again' }));
  await events(await ask({ task: 'chat', input: 'again' }));
  const capped = await ask({ task: 'chat', input: 'once more' });
  const cj = await capped.json();
  t('ai: over the monthly cap, calls stop with a reason', capped.status === 402 && cj.code === 'over_budget' && /VERA_MONTHLY_CAP_USD/.test(cj.error), JSON.stringify(cj));

  t('ai: an unknown task is refused', (await ask({ task: 'research', input: 'x' })).status === 400);
  t('ai: a non-message input is refused', (await ask({ task: 'chat', input: 42 })).status === 400);
  t('ai: signed out, no AI', (await ask({ task: 'chat', input: 'x' }, 'vera_session=nope')).status === 401);
  t('ai: without the app header, no AI (no cross-site spending)', (await fetch(at + '/api/ai/complete', { method: 'POST', headers: { 'content-type': 'application/json', cookie: c }, body: '{"task":"chat","input":"x"}' })).status === 400);
  await new Promise(r => aiApp.close(r));

  // a fresh app with room in the budget, for the failure paths
  const aiApp2 = await createApp({ passwordHash: hash, sessionSecret: SECRET, dataDir: mkdtempSync(join(tmpdir(), 'vera-ai2-')), secureCookies: false, env: {}, aiFor });
  await new Promise(r => aiApp2.listen(0, '127.0.0.1', r));
  const at2 = `http://127.0.0.1:${aiApp2.address().port}`;
  const ask2 = (body) => fetch(at2 + '/api/ai/complete', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vera': '1', cookie: c }, body: JSON.stringify(body) });
  t('ai: too long a conversation is refused before it costs anything', (await ask2({ task: 'chat', input: 'x'.repeat(200_001) })).status === 413);
  behaviour = () => ({ throw: Object.assign(new Error('declined'), { name: 'LLMRefused' }) });
  t('ai: a refusal arrives as the "refused" code the studio explains', (await events(await ask2({ task: 'chat', input: 'x' }))).some(e => e.error === 'refused'));
  behaviour = () => ({ throw: Object.assign(new Error('bad key'), { name: 'LLMUnavailable' }) });
  t('ai: a bad key arrives as "unavailable"', (await events(await ask2({ task: 'chat', input: 'x' }))).some(e => e.error === 'unavailable'));
  const st3 = await (await fetch(at2 + '/api/ai/status', { headers: { cookie: c } })).json();
  t('ai: failed calls are not billed', st3.month.calls === 0);
  t('ai: the default cap is $25 a month', st3.cap.usd === 25);
  await new Promise(r => aiApp2.close(r));
}

/* ---------- password guesses sent all at once are still counted ---------- */
{
  const burst = await createApp({ passwordHash: hash, sessionSecret: SECRET, dataDir: mkdtempSync(join(tmpdir(), 'vera-burst-')), secureCookies: false,
                                  loginLimit: { attempts: 5, windowMs: 60000 } });
  await new Promise(r => burst.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${burst.address().port}/api/login`;
  const statuses = await Promise.all(Array.from({ length: 40 }, () => fetch(at, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-vera': '1' }, body: '{"password":"wrong guess"}' }).then(r => r.status)));
  const checked = statuses.filter(x => x === 401).length;
  t('throttle: 40 guesses at once — only the first 5 are checked', checked === 5 && statuses.filter(x => x === 429).length === 35, `${checked} checked`);
  await new Promise(r => burst.close(r));
}

/* ---------- malformed chat, and an answer cut off half way ---------- */
{
  let behaviour = 'ok';
  const fake = { name: 'anthropic', model: 'claude-opus-5-5', async chat({ onText }) {
    onText('a'.repeat(400));
    if (behaviour === 'cut') throw Object.assign(new Error('connection lost'), { name: 'LLMUpstream' });
    return { text: 'a'.repeat(400), usage: { input: 10, output: 100 }, model: 'claude-opus-5-5' };
  } };
  const a2 = await createApp({ passwordHash: hash, sessionSecret: SECRET, dataDir: mkdtempSync(join(tmpdir(), 'vera-cut-')), secureCookies: false,
                               env: {}, aiFor: () => ({ adapter: fake }) });
  await new Promise(r => a2.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${a2.address().port}`;
  const c = 'vera_session=' + makeSession(SECRET, 'me');
  const ask = body => fetch(at + '/api/ai/complete', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vera': '1', cookie: c }, body: JSON.stringify(body) });
  for (const [why, input] of [['a bad role', [{ role: 'system', content: 'x' }]], ['non-text content', [{ role: 'user', content: 5 }]], ['starting with the assistant', [{ role: 'assistant', content: 'x' }, { role: 'user', content: 'y' }]], ['an empty list', []]]) {
    const r = await ask({ task: 'chat', input });
    t(`ai: ${why} is a plain 400 before any streaming`, r.status === 400 && /json/.test(r.headers.get('content-type')), String(r.status));
  }
  behaviour = 'cut';
  await (await ask({ task: 'chat', input: 'x'.repeat(4000) })).text();
  const m = (await (await fetch(at + '/api/ai/status', { headers: { cookie: c } })).json()).month;
  t('ai: an answer cut off half way still counts toward the cap (estimated)', m.calls === 1 && m.tokens === 1000 + 100 && m.cost > 0 && /estimated/.test(m.rows[0].model), JSON.stringify(m));
  await new Promise(r => a2.close(r));
}

/* ---------- learning from you: ratings, only with consent ---------- */
{
  const { trainingExamples } = await import('../server/app.mjs');
  const fa = await createApp({ passwordHash: hash, sessionSecret: SECRET, dataDir: mkdtempSync(join(tmpdir(), 'vera-fb-')), secureCookies: false });
  await new Promise(r => fa.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${fa.address().port}`;
  const c = 'vera_session=' + makeSession(SECRET, 'me');
  const H = { 'content-type': 'application/json', 'x-vera': '1', cookie: c };
  const rate = body => fetch(at + '/api/feedback', { method: 'POST', headers: H, body: JSON.stringify(body) });
  const item = { kind: 'review', prompt: 'Review this take: pace 171.', review: 'Good energy. Slow down.', telemetry: { wpm: 171, filler_density: 0.02 } };

  t('learn: nothing is saved without the switch on', (await rate({ ...item, rating: 1 })).status === 403);
  const ok = await rate({ ...item, consent: true, rating: 1, telemetry: { wpm: 171, note: 'text', frames: [1, 2], NaNy: NaN, evil_key_$: 3 } });
  const okj = await ok.json();
  t('learn: with it on, a rating is saved', ok.status === 200 && okj.counts.up === 1);
  await rate({ ...item, consent: true, rating: -1, review: 'Bad advice.', correction: 'You rushed the middle. Breathe after the headline.' });
  await rate({ ...item, consent: true, rating: -1, review: 'Wrong.' });
  t('learn: a rating must be up or down', (await rate({ ...item, consent: true, rating: 5 })).status === 400);
  t('learn: a review must have its prompt and text', (await rate({ kind: 'review', consent: true, rating: 1 })).status === 400);

  const raw = (await (await fetch(at + '/api/feedback/export?format=raw', { headers: { cookie: c } })).text()).trim().split('\n').map(JSON.parse);
  t('learn: only numbers are kept from the measurements — no text, no lists, nothing odd', JSON.stringify(raw[0].telemetry) === '{"wpm":171}', JSON.stringify(raw[0].telemetry));
  t('learn: "everything" export has all three, with ratings', raw.length === 3 && raw.map(r => r.rating).join() === '1,-1,-1');
  const res = await fetch(at + '/api/feedback/export', { headers: { cookie: c } });
  const train = (await res.text()).trim().split('\n').map(JSON.parse);
  t('learn: the training file downloads as JSON lines', /attachment; filename="vera-training-\d{4}-\d\d-\d\d\.jsonl"/.test(res.headers.get('content-disposition')));
  t('learn: training keeps the approved review and the corrected one — not the plain rejection', train.length === 2
    && train[0].messages[1].content === 'Good energy. Slow down.' && train[1].messages[1].content === 'You rushed the middle. Breathe after the headline.');
  t('learn: each example is the question and the answer you wanted', train.every(e => e.messages[0].role === 'user' && e.messages[1].role === 'assistant'));
  t('learn: trainingExamples is a pure rule', trainingExamples([{ rating: -1, correction: null, prompt: 'p', review: 'r' }]).length === 0);
  t('learn: signed out, no download', (await fetch(at + '/api/feedback/export')).status === 401);
  const counts = await (await fetch(at + '/api/feedback', { headers: { cookie: c } })).json();
  t('learn: counts show what is usable', counts.up === 1 && counts.down === 2 && counts.corrected === 1);
  const del = await fetch(at + '/api/feedback', { method: 'DELETE', headers: H });
  t('learn: delete removes everything', (await del.json()).deleted === 3 && (await (await fetch(at + '/api/feedback/export', { headers: { cookie: c } })).text()) === '');
  t('learn: delete needs the app header', (await fetch(at + '/api/feedback', { method: 'DELETE', headers: { cookie: c } })).status === 400);
  await new Promise(r => fa.close(r));
}

/* ---------- the live voice coach's pass ---------- */
{
  const passCalls = [];
  const voiceFetch = async (url, init) => { passCalls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ name: 'auth_tokens/live-pass' }), { status: 200 }); };
  const env = { VERA_AI_VOICE: 'gemini', GEMINI_API_KEY: 'secret-gemini-key', VERA_PRICE_VOICE_GEMINI: '0.06' };
  const vApp = await createApp({ passwordHash: hash, sessionSecret: SECRET, dataDir: mkdtempSync(join(tmpdir(), 'vera-voice-')), secureCookies: false, env, voiceFetch });
  await new Promise(r => vApp.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${vApp.address().port}`;
  const c = 'vera_session=' + makeSession(SECRET, 'me');
  const post = (path, body, cookie = c) => fetch(at + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-vera': '1', cookie }, body: JSON.stringify(body) });

  const noYes = await post('/api/voice/session', { persona: 'vera' });
  t('voice: no pass without a clear yes', noYes.status === 403 && (await noYes.json()).code === 'no_consent' && passCalls.length === 0);
  const ok = await post('/api/voice/session', { consent: true, persona: 'vera' });
  const pj = await ok.json();
  t('voice: with a yes, a short-lived pass comes back', ok.status === 200 && pj.token === 'auth_tokens/live-pass' && pj.provider === 'gemini' && pj.sees === true);
  t('voice: the real key never reaches the browser', !JSON.stringify(pj).includes('secret-gemini-key'));
  t('voice: the coach\'s instructions include the honesty rules and the live rules', /four words/.test(pj.instructions) && /Never invent a number/.test(pj.instructions));
  t('voice: sessions have a time limit (20 minutes by default)', pj.maxMinutes === 20);
  t('voice: signed out, no pass', (await post('/api/voice/session', { consent: true }, 'vera_session=x')).status === 401);
  const st = await (await fetch(at + '/api/ai/status', { headers: { cookie: c } })).json();
  t('voice: status names the voice service and whether it sees', st.voice.provider === 'gemini' && st.voice.sees === true && !JSON.stringify(st).includes('secret-gemini-key'));

  const u = await post('/api/voice/usage', { provider: 'gemini', model: 'gemini-3.8-live', seconds: 300 });
  t('voice: minutes are recorded and priced per minute', u.status === 200 && Math.abs((await u.json()).cost - 0.3) < 1e-9);
  const st2 = await (await fetch(at + '/api/ai/status', { headers: { cookie: c } })).json();
  t('voice: minutes count as seconds, not as tokens', st2.month.voiceSeconds === 300 && st2.month.tokens === 0 && Math.abs(st2.month.cost - 0.3) < 1e-9);
  t('voice: nonsense usage is refused', (await post('/api/voice/usage', { provider: 'acme', seconds: 5 })).status === 400 && (await post('/api/voice/usage', { provider: 'gemini', seconds: -1 })).status === 400);
  await new Promise(r => vApp.close(r));

  const claude = await createApp({ passwordHash: hash, sessionSecret: SECRET, dataDir: mkdtempSync(join(tmpdir(), 'vera-voice2-')), secureCookies: false,
                                   env: { VERA_AI_VOICE: 'anthropic', VERA_MONTHLY_CAP_USD: '0' }, voiceFetch });
  await new Promise(r => claude.listen(0, '127.0.0.1', r));
  const r2 = await fetch(`http://127.0.0.1:${claude.address().port}/api/voice/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-vera': '1', cookie: c }, body: '{"consent":true}' });
  const j2 = await r2.json();
  t('voice: choosing Claude is refused with the reason', r2.status === 503 && /Claude has no live voice/.test(j2.error));
  await new Promise(r => claude.close(r));

  const capped = await createApp({ passwordHash: hash, sessionSecret: SECRET, dataDir: mkdtempSync(join(tmpdir(), 'vera-voice3-')), secureCookies: false,
                                   env: { ...env, VERA_MONTHLY_CAP_USD: '0.1' }, voiceFetch });
  await new Promise(r => capped.listen(0, '127.0.0.1', r));
  const cat = `http://127.0.0.1:${capped.address().port}`;
  await fetch(cat + '/api/voice/usage', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vera': '1', cookie: c }, body: JSON.stringify({ provider: 'gemini', model: 'm', seconds: 600 }) });
  const r3 = await fetch(cat + '/api/voice/session', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vera': '1', cookie: c }, body: '{"consent":true}' });
  t('voice: over the monthly cap, no new session', r3.status === 402 && (await r3.json()).code === 'over_budget');
  await new Promise(r => capped.close(r));
}

/* the store survives a restart */
{
  await new Promise(r => server.close(r));
  const again = await createApp({ passwordHash: hash, sessionSecret: SECRET, dataDir, secureCookies: false });
  await new Promise(r => again.listen(0, '127.0.0.1', r));
  const r = await fetch(`http://127.0.0.1:${again.address().port}/api/progress`, { headers: { cookie: 'vera_session=' + makeSession(SECRET, 'me'), 'x-vera': '1' } })
    .then(r => r.json()).catch(() => null);
  t('restart: progress survives the server restarting', r?.state?.drills?.['1.3']?.streak === 1, JSON.stringify(r));
  await new Promise(r => again.close(r));
}

rmSync(dataDir, { recursive: true, force: true });
for (const p of pass) console.log('  PASS  ' + p);
for (const f of fail) console.log('  FAIL  ' + f);
console.log(`\n${pass.length} passed, ${fail.length} failed`);
process.exit(fail.length ? 1 : 0);
