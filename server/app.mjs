#!/usr/bin/env node
/**
 * VERA on your own domain.
 *
 * One small server, no dependencies: it serves the app, signs you in, and keeps
 * your progress. It sits behind Caddy (deploy/), which terminates HTTPS — the
 * camera and microphone only work over HTTPS.
 *
 * Why a sign-in for one person: the site is on the public internet, and once AI
 * is connected every request spends money from your keys.
 *
 * What is never served: anything outside the app's own folders, the data
 * directory, the deploy folder, environment files, and every server module the
 * browser does not import.
 */
import http from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, normalize, join, sep } from 'node:path';
import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { adapterFor, priceFor, costOf } from './providers.mjs';
import { voiceChoice, mintVoicePass, voiceInstructions } from './voice.mjs';

const scrypt = promisify(scryptCb);
const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');

/* ---------------- passwords and sessions ---------------- */

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

/** `scrypt$N$r$p$salt$hash`, all hex. Produced by bin/set-password.mjs. */
export async function hashPassword(password, salt = randomBytes(16)) {
  const key = await scrypt(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltHex, keyHex] = parts;
  const want = Buffer.from(keyHex, 'hex');
  let got;
  try {
    got = await scrypt(String(password), Buffer.from(saltHex, 'hex'), want.length, { N: +N, r: +r, p: +p, maxmem: 64 * 1024 * 1024 });
  } catch { return false; }
  return got.length === want.length && timingSafeEqual(got, want);
}

const sign = (secret, data) => createHmac('sha256', secret).update(data).digest('base64url');

export function makeSession(secret, user, days = 30, now = Date.now()) {
  const body = `${Buffer.from(user).toString('base64url')}.${now + days * 864e5}`;
  return `${body}.${sign(secret, body)}`;
}

export function readSession(secret, token, now = Date.now()) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const body = `${parts[0]}.${parts[1]}`;
  const want = Buffer.from(sign(secret, body)), got = Buffer.from(parts[2]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  if (!(Number(parts[1]) > now)) return null;
  try { return Buffer.from(parts[0], 'base64url').toString(); } catch { return null; }
}

const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';')
  .map(c => c.trim().split('=')).filter(([k, v]) => k && v !== undefined).map(([k, ...v]) => [k, v.join('=')]));

/* ---------------- progress store ---------------- */

export async function openStore(dataDir) {
  await mkdir(dataDir, { recursive: true });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(dataDir, 'vera.sqlite'));
  db.exec(`CREATE TABLE IF NOT EXISTS kv (
    user TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    version INTEGER NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (user, key))`);
  const get = db.prepare('SELECT value, version, updated FROM kv WHERE user = ? AND key = ?');
  const insert = db.prepare('INSERT INTO kv (user, key, value, version, updated) VALUES (?, ?, ?, 1, ?)');
  const update = db.prepare('UPDATE kv SET value = ?, version = version + 1, updated = ? WHERE user = ? AND key = ? AND version = ?');
  db.exec(`CREATE TABLE IF NOT EXISTS usage (
    at INTEGER NOT NULL, month TEXT NOT NULL, task TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
    input INTEGER NOT NULL, output INTEGER NOT NULL, cost REAL)`);
  // voice sessions are billed by the minute, so they have their own column (added to older databases too)
  try { db.exec('ALTER TABLE usage ADD COLUMN seconds INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
  const addUsage = db.prepare('INSERT INTO usage (at, month, task, provider, model, input, output, cost, seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const monthRows = db.prepare(`SELECT task, provider, model, SUM(input) AS input, SUM(output) AS output,
    SUM(cost) AS cost, SUM(CASE WHEN cost IS NULL THEN input + output ELSE 0 END) AS unpriced, COUNT(*) AS calls, SUM(seconds) AS seconds
    FROM usage WHERE month = ? GROUP BY task, provider, model`);
  db.exec(`CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, user TEXT NOT NULL, kind TEXT NOT NULL,
    prompt TEXT NOT NULL, review TEXT NOT NULL, rating INTEGER NOT NULL, correction TEXT,
    provider TEXT, model TEXT, persona TEXT, telemetry TEXT NOT NULL)`);
  const addFeedback = db.prepare(`INSERT INTO feedback (at, user, kind, prompt, review, rating, correction, provider, model, persona, telemetry)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const allFeedback = db.prepare('SELECT * FROM feedback WHERE user = ? ORDER BY id');
  const countFeedback = db.prepare('SELECT rating, COUNT(*) AS n, SUM(correction IS NOT NULL) AS corrected FROM feedback WHERE user = ? GROUP BY rating');
  const dropFeedback = db.prepare('DELETE FROM feedback WHERE user = ?');
  return {
    addFeedback(user, f) {
      return Number(addFeedback.run(f.at, user, f.kind, f.prompt, f.review, f.rating, f.correction ?? null,
        f.provider ?? null, f.model ?? null, f.persona ?? null, JSON.stringify(f.telemetry || {})).lastInsertRowid);
    },
    feedback(user) { return allFeedback.all(user).map(r => ({ ...r, id: Number(r.id), telemetry: JSON.parse(r.telemetry) })); },
    feedbackCounts(user) {
      const rows = countFeedback.all(user);
      const n = (rating) => Number(rows.find(r => Number(r.rating) === rating)?.n || 0);
      return { up: n(1), down: n(-1), corrected: rows.reduce((a, r) => a + Number(r.corrected || 0), 0) };
    },
    deleteFeedback(user) { return Number(dropFeedback.run(user).changes); },
    /** One AI call: tokens always, cost when the model's price is known. */
    recordUsage({ at = Date.now(), task, provider, model, input = 0, output = 0, cost, seconds = 0 }) {
      addUsage.run(at, new Date(at).toISOString().slice(0, 7), task, provider, model, input | 0, output | 0, cost ?? null, seconds | 0);
    },
    month(at = Date.now()) {
      const rows = monthRows.all(new Date(at).toISOString().slice(0, 7));
      const sum = k => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
      return { month: new Date(at).toISOString().slice(0, 7), cost: sum('cost'), tokens: sum('input') + sum('output'),
               unpricedTokens: sum('unpriced'), calls: sum('calls'), voiceSeconds: sum('seconds'),
               rows: rows.map(r => ({ ...r, input: Number(r.input), output: Number(r.output), cost: r.cost === null ? null : Number(r.cost), unpriced: Number(r.unpriced), calls: Number(r.calls) })) };
    },
    read(user, key) {
      const row = get.get(user, key);
      return row ? { value: JSON.parse(row.value), version: row.version, updated: row.updated } : { value: null, version: 0, updated: null };
    },
    /** Optimistic: writes only if `version` is what the writer last saw. Returns the new version, or null on a conflict. */
    write(user, key, value, version) {
      const text = JSON.stringify(value), now = Date.now();
      if (version === 0) {
        try { insert.run(user, key, text, now); return 1; } catch { return null; }
      }
      const r = update.run(text, now, user, key, version);
      return r.changes === 1 ? version + 1 : null;
    },
    close() { db.close(); },
  };
}

/* ---------------- static files ---------------- */

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};
/** The only folders served, and the only server modules — the ones the page imports. */
const SERVED_DIRS = ['studio', 'app', 'registry'];
const SERVED_SERVER_FILES = new Set(['generate.mjs', 'llm.mjs', 'auth.mjs', 'tools.mjs']);

export function servablePath(urlPath) {
  let p;
  try { p = decodeURIComponent(urlPath.split('?')[0]); } catch { return null; }
  if (p.includes('\0')) return null;
  const clean = normalize(p).replace(/^[/\\]+/, '');
  if (clean.split(/[/\\]/).some(seg => seg === '..' || seg.startsWith('.'))) return null;
  const [top, ...rest] = clean.split(/[/\\]/);
  if (top === 'server') return rest.length === 1 && SERVED_SERVER_FILES.has(rest[0]) ? join(ROOT, clean) : null;
  if (!SERVED_DIRS.includes(top) || !rest.length) return null;
  if (!TYPES[extname(clean)]) return null;
  const full = join(ROOT, clean);
  return full.startsWith(ROOT + sep) ? full : null;
}

/* ---------------- security headers ---------------- */

/** Hashes of the page's inline scripts, so the policy allows exactly those and nothing injected. */
export function inlineScriptHashes(html) {
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .filter(m => !/\bsrc\s*=/.test(m[0].slice(0, m[0].indexOf('>'))))
    .map(m => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
}

export function securityHeaders({ scriptHashes = [] } = {}) {
  const csp = [
    "default-src 'self'",
    // the vision runtime and its WASM come from jsDelivr; WASM needs wasm-unsafe-eval
    `script-src 'self' https://cdn.jsdelivr.net 'wasm-unsafe-eval' ${scriptHashes.join(' ')}`.trim(),
    // the face and body models are fetched from Google's model bucket; the three live voice
    // services are reached only by the voice coach, only while it is switched on
    "connect-src 'self' https://cdn.jsdelivr.net https://storage.googleapis.com https://api.openai.com wss://api.x.ai wss://generativelanguage.googleapis.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
  return {
    'content-security-policy': csp,
    'permissions-policy': 'camera=(self), microphone=(self), geolocation=(), payment=()',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'cross-origin-opener-policy': 'same-origin',
  };
}

/* ---------------- the sign-in page ---------------- */

const LOGIN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>VERA — sign in</title>
<style>
:root{--bg:#F3F4F6;--panel:#fff;--ink:#151921;--ink2:#5A6371;--line:#D9DDE4;--acc:#D8372A;--bad:#B4281C}
@media (prefers-color-scheme:dark){:root{--bg:#12151B;--panel:#1A1E26;--ink:#E3E6EB;--ink2:#959DAB;--line:#2A303B;--acc:#F0574A;--bad:#F0655A}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,sans-serif;padding:16px}
form{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:24px;width:100%;max-width:340px}
h1{margin:0 0 4px;font-size:22px}p{margin:0 0 16px;color:var(--ink2);font-size:13.5px}
input{width:100%;font:inherit;padding:10px 12px;border-radius:8px;border:1px solid var(--line);background:transparent;color:inherit}
button{margin-top:12px;width:100%;min-height:44px;font:inherit;font-weight:600;border:0;border-radius:8px;background:var(--acc);color:#fff;cursor:pointer}
#err{color:var(--bad);font-size:13.5px;min-height:20px;margin-top:8px}
</style></head><body>
<form id="f"><h1>VERA</h1><p>Sign in to practise.</p>
<label for="pw" style="font-size:13px">Password</label>
<input id="pw" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Sign in</button><div id="err" role="alert"></div></form>
<script type="module">
document.getElementById('f').addEventListener('submit', async e => {
  e.preventDefault();
  const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vera': '1' },
    body: JSON.stringify({ password: document.getElementById('pw').value }) });
  if (r.ok) location.href = '/';
  else document.getElementById('err').textContent = r.status === 429 ? 'Too many attempts. Wait a few minutes.' : 'That password is not right.';
});
</script></body></html>`;

/* ---------------- the server ---------------- */

const MAX_BODY = 2 * 1024 * 1024;
const MAX_PROMPT_CHARS = 200_000;
const DEFAULT_CAP_USD = 25;
const AI_TASKS = ['chat', 'review', 'generate', 'research'];
/**
 * Training examples in the chat format most fine-tuning tools take (OpenAI, and the
 * common open-model trainers): what the coach was asked, and the answer you want.
 * Only reviews you approved, or corrected — a corrected one teaches your correction,
 * a rejected one without a correction teaches nothing and is left out.
 */
export function trainingExamples(rows) {
  return rows
    .filter(r => r.correction || r.rating === 1)
    .map(r => ({ messages: [
      { role: 'user', content: r.prompt },
      { role: 'assistant', content: r.correction || r.review },
    ] }));
}

/** The error codes the studio already knows how to explain. */
function codeFor(err) {
  switch (err?.name) {
    case 'LLMRefused': return 'refused';
    case 'LLMUnavailable': return 'unavailable';
    case 'LLMRateLimited': return 'rate_limited';
    case 'LLMMalformed': return 'empty_completion';
    case 'AbortError': return 'cancelled';
    default: return 'upstream';
  }
}
/* Past the limit the rest is read and dropped, not cut off: cutting the connection
   would turn a clear "too large" into a network error the page keeps retrying. */
const readBody = (req) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', c => { size += c.length; if (size <= MAX_BODY) chunks.push(c); });
  req.on('end', () => size > MAX_BODY ? reject(Object.assign(new Error('too large'), { status: 413 })) : resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

export async function createApp({
  passwordHash, sessionSecret, user = 'me', dataDir, secureCookies = true, trustProxy = false,
  loginLimit = { attempts: 5, windowMs: 10 * 60 * 1000 }, now = () => Date.now(),
  env = process.env, aiFor = (task) => adapterFor(task, env), voiceFetch = fetch,
}) {
  if (!passwordHash || !String(passwordHash).startsWith('scrypt$')) throw new Error('VERA_PASSWORD_HASH is missing. Run: node bin/set-password.mjs');
  if (!sessionSecret || String(sessionSecret).length < 32) throw new Error('VERA_SESSION_SECRET must be at least 32 characters. Generate one with: openssl rand -hex 32');
  const store = await openStore(dataDir);
  const failures = new Map();       // ip -> [timestamps]

  const send = (res, status, body, headers = {}) => {
    const isJson = typeof body === 'object' && body !== null && !Buffer.isBuffer(body);
    res.writeHead(status, {
      ...securityHeaders(),
      'cache-control': 'no-store',
      ...(isJson ? { 'content-type': 'application/json; charset=utf-8' } : {}),
      ...headers,
    });
    res.end(isJson ? JSON.stringify(body) : body);
  };
  const cookie = (value, maxAge) => `vera_session=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureCookies ? '; Secure' : ''}`;
  const signedIn = (req) => readSession(sessionSecret, cookies(req).vera_session, now()) === user;
  /* Behind Caddy the client address arrives in X-Forwarded-For, which Caddy sets itself.
     Trusted only when told the server is behind a proxy — otherwise anyone could send
     the header and dodge the sign-in throttle. */
  const ipOf = (req) => trustProxy
    ? String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim()
    : String(req.socket.remoteAddress || '');
  /* A write from a page must carry this header. A cross-site form cannot set it, and
     SameSite=Lax already withholds the cookie from cross-site POSTs. */
  const fromApp = (req) => req.headers['x-vera'] === '1' && /^application\/json\b/.test(req.headers['content-type'] || '');

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;

    if (path === '/healthz') return send(res, 200, { ok: true });

    if (path === '/login') {
      if (req.method !== 'GET') return send(res, 405, { error: 'method' });
      if (signedIn(req)) return send(res, 302, '', { location: '/' });
      return send(res, 200, LOGIN_HTML, { 'content-type': 'text/html; charset=utf-8', ...securityHeaders({ scriptHashes: inlineScriptHashes(LOGIN_HTML) }) });
    }

    if (path === '/api/login') {
      if (req.method !== 'POST' || !fromApp(req)) return send(res, 400, { error: 'bad request' });
      const ip = ipOf(req), t = now();
      // Counted the moment it arrives, before any waiting: guesses sent in parallel all
      // count, instead of each reading the same old tally and overwriting the others.
      const recent = (failures.get(ip) || []).filter(x => t - x < loginLimit.windowMs);
      if (recent.length >= loginLimit.attempts) return send(res, 429, { error: 'too many attempts' });
      recent.push(t);
      failures.set(ip, recent);
      let password = '';
      try { password = JSON.parse(await readBody(req)).password; } catch (e) { return send(res, e.status || 400, { error: 'bad request' }); }
      if (typeof password === 'string' && await verifyPassword(password, passwordHash)) {
        failures.delete(ip);
        return send(res, 200, { ok: true }, { 'set-cookie': cookie(makeSession(sessionSecret, user, 30, t), 30 * 86400) });
      }
      return send(res, 401, { error: 'wrong password' });
    }

    if (path === '/api/logout') {
      if (req.method !== 'POST' || !fromApp(req)) return send(res, 400, { error: 'bad request' });
      return send(res, 200, { ok: true }, { 'set-cookie': cookie('', 0) });
    }

    // everything below needs you signed in
    if (!signedIn(req)) {
      if (path.startsWith('/api/')) return send(res, 401, { error: 'sign in' });
      return send(res, 302, '', { location: '/login' });
    }

    if (path === '/api/session') return send(res, 200, { user });

    if (path === '/api/progress') {
      if (req.method === 'GET') {
        const r = store.read(user, 'state');
        return send(res, 200, { state: r.value, version: r.version, updated: r.updated });
      }
      if (req.method === 'PUT') {
        if (!fromApp(req)) return send(res, 400, { error: 'bad request' });
        let body;
        try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, e.status || 400, { error: e.status === 413 ? 'too large' : 'bad request' }); }
        if (!body || typeof body.state !== 'object' || Array.isArray(body.state) || body.state === null || !Number.isInteger(body.version)) {
          return send(res, 400, { error: 'expected {state: object, version: integer}' });
        }
        const v = store.write(user, 'state', body.state, body.version);
        if (v === null) return send(res, 409, { error: 'changed elsewhere', current: store.read(user, 'state').version });
        return send(res, 200, { version: v });
      }
      return send(res, 405, { error: 'method' });
    }

    if (path === '/api/ai/status') {
      const tasks = {};
      for (const task of AI_TASKS) {
        const r = aiFor(task);
        tasks[task] = r.adapter ? { provider: r.adapter.name, model: r.adapter.model } : { error: r.error };
      }
      const v = voiceChoice(env);
      const voice = v.error ? { error: v.error } : { provider: v.provider, model: v.model, voice: v.voice, sees: v.sees };
      return send(res, 200, { tasks, voice, month: store.month(now()), cap: budget() });
    }

    if (path === '/api/ai/complete') {
      if (req.method !== 'POST' || !fromApp(req)) return send(res, 400, { error: 'bad request' });
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { return send(res, e.status || 400, { error: 'bad request' }); }
      return completeAI(req, res, body);
    }

    if (path === '/api/voice/session') {
      if (req.method !== 'POST' || !fromApp(req)) return send(res, 400, { error: 'bad request' });
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad request' }); }
      // your voice and camera leave the device only after you said yes, in this request
      if (body?.consent !== true) return send(res, 403, { code: 'no_consent', error: 'The voice coach needs your OK before anything is sent.' });
      const over = overBudget();
      if (over) return send(res, 402, { code: 'over_budget', error: over });
      const choice = voiceChoice(env);
      if (choice.error) return send(res, 503, { code: 'unavailable', error: choice.error });
      try {
        const pass = await mintVoicePass({ choice, fetchImpl: voiceFetch, now: now(), maxMinutes: Number(env.VERA_VOICE_MAX_MINUTES) || 20,
          instructions: voiceInstructions({ persona: body.persona, custom: typeof body.custom === 'string' ? body.custom.slice(0, 4000) : '', sees: choice.sees }) });
        return send(res, 200, { ...pass, maxMinutes: Number(env.VERA_VOICE_MAX_MINUTES) || 20 });
      } catch (err) {
        return send(res, 502, { code: err.name === 'LLMUnavailable' ? 'unavailable' : 'upstream', error: err.message });
      }
    }

    if (path === '/api/voice/usage') {
      if (req.method !== 'POST' || !fromApp(req)) return send(res, 400, { error: 'bad request' });
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'bad request' }); }
      const seconds = Number(body?.seconds);
      const provider = String(body?.provider || '');
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 4 * 3600 || !['gemini', 'openai', 'xai'].includes(provider)) {
        return send(res, 400, { error: 'expected {provider, model, seconds}' });
      }
      const perMinute = Number(env[`VERA_PRICE_VOICE_${provider.toUpperCase()}`]);
      const cost = Number.isFinite(perMinute) ? (seconds / 60) * perMinute : null;
      store.recordUsage({ at: now(), task: 'voice', provider, model: String(body.model || '').slice(0, 80), seconds: Math.round(seconds), cost });
      return send(res, 200, { cost });
    }

    /* ---------- learning from you: ratings, kept only with your consent ---------- */
    if (path === '/api/feedback' && req.method === 'POST') {
      if (!fromApp(req)) return send(res, 400, { error: 'bad request' });
      let b;
      try { b = JSON.parse(await readBody(req)); } catch (e) { return send(res, e.status || 400, { error: 'bad request' }); }
      if (b?.consent !== true) return send(res, 403, { code: 'no_consent', error: 'Saving sessions for training is off.' });
      const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
      const f = {
        at: now(), kind: ['review', 'voice_review'].includes(b.kind) ? b.kind : null,
        prompt: text(b.prompt, 20_000), review: text(b.review, 8_000),
        rating: b.rating === 1 || b.rating === -1 ? b.rating : null,
        correction: text(b.correction, 8_000),
        provider: text(b.provider, 40), model: text(b.model, 80), persona: text(b.persona, 40),
        // numbers only — no sound, no picture, nothing else
        telemetry: Object.fromEntries(Object.entries(b.telemetry || {}).filter(([k, v]) => typeof v === 'number' && Number.isFinite(v) && /^[a-z_]{1,40}$/.test(k)).slice(0, 60)),
      };
      if (!f.kind || !f.prompt || !f.review || f.rating === null) return send(res, 400, { error: 'expected {consent, kind, prompt, review, rating: 1|-1}' });
      return send(res, 200, { id: store.addFeedback(user, f), counts: store.feedbackCounts(user) });
    }
    if (path === '/api/feedback' && req.method === 'GET') return send(res, 200, store.feedbackCounts(user));
    if (path === '/api/feedback' && req.method === 'DELETE') {
      if (!fromApp(req)) return send(res, 400, { error: 'bad request' });
      return send(res, 200, { deleted: store.deleteFeedback(user) });
    }
    if (path === '/api/feedback/export' && req.method === 'GET') {
      const format = url.searchParams.get('format') === 'raw' ? 'raw' : 'chat';
      const rows = store.feedback(user);
      const lines = format === 'raw'
        ? rows.map(r => JSON.stringify({ at: new Date(r.at).toISOString(), kind: r.kind, rating: r.rating, prompt: r.prompt, review: r.review,
                                          correction: r.correction, provider: r.provider, model: r.model, persona: r.persona, telemetry: r.telemetry }))
        : trainingExamples(rows).map(e => JSON.stringify(e));
      return send(res, 200, lines.join('\n') + (lines.length ? '\n' : ''), {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'content-disposition': `attachment; filename="vera-${format === 'raw' ? 'sessions' : 'training'}-${new Date(now()).toISOString().slice(0, 10)}.jsonl"`,
      });
    }

    if (path.startsWith('/api/')) return send(res, 404, { error: 'not found' });

    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed', { 'content-type': 'text/plain' });
    if (path === '/') return send(res, 302, '', { location: '/studio/index.html' });

    const full = servablePath(path);
    if (!full) return send(res, 404, 'not found', { 'content-type': 'text/plain' });
    let file;
    try { file = await readFile(full); } catch { return send(res, 404, 'not found', { 'content-type': 'text/plain' }); }
    const type = TYPES[extname(full)];
    const extra = type.startsWith('text/html') ? securityHeaders({ scriptHashes: inlineScriptHashes(file.toString('utf8')) }) : {};
    return send(res, 200, file, { 'content-type': type, ...extra });
  }

  /* ---------- AI: the coach's chat and reviews, through whichever provider is configured ---------- */

  const budget = () => ({
    usd: env.VERA_MONTHLY_CAP_USD === undefined ? DEFAULT_CAP_USD : Number(env.VERA_MONTHLY_CAP_USD),
    tokens: env.VERA_MONTHLY_TOKEN_CAP ? Number(env.VERA_MONTHLY_TOKEN_CAP) : null,
  });
  /** Over the cap? Checked before every call: a month can overshoot by the calls already running. */
  function overBudget() {
    const m = store.month(now()), cap = budget();
    if (Number.isFinite(cap.usd) && cap.usd > 0 && m.cost >= cap.usd) return `This month's AI spend ($${m.cost.toFixed(2)}) reached the cap of $${cap.usd}. Raise VERA_MONTHLY_CAP_USD to continue.`;
    if (cap.tokens && m.tokens >= cap.tokens) return `This month's AI use (${m.tokens} tokens) reached the cap of ${cap.tokens}. Raise VERA_MONTHLY_TOKEN_CAP to continue.`;
    return null;
  }

  function toMessages(input) {
    if (typeof input === 'string') return [{ role: 'user', content: input }];
    if (!Array.isArray(input) || !input.length || input.length > 80) return null;
    const msgs = input.map(m => ({ role: m?.role, content: m?.content }));
    // checked here, so a malformed request is a 400 — not an error halfway through a stream
    if (msgs.some(m => !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string') || msgs[0].role !== 'user') return null;
    return msgs;
  }

  async function completeAI(req, res, body) {
    const task = body?.task;
    if (!['chat', 'review'].includes(task)) return send(res, 400, { error: 'task must be chat or review' });
    const messages = toMessages(body.input);
    if (!messages) return send(res, 400, { error: 'input must be a string, or a list of {role: user|assistant, content: string} starting with the user' });
    const chars = messages.reduce((a, m) => a + (typeof m.content === 'string' ? m.content.length : 0), 0);
    if (chars > MAX_PROMPT_CHARS) return send(res, 413, { code: 'prompt_too_large', error: 'That conversation got too long.' });
    const over = overBudget();
    if (over) return send(res, 402, { code: 'over_budget', error: over });
    const { adapter, error } = aiFor(task);
    if (!adapter) return send(res, 503, { code: 'unavailable', error });

    // Streamed as server-sent events: {delta} as text arrives, then {done} or {error}.
    res.writeHead(200, { ...securityHeaders(), 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    const event = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    const ctl = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ctl.abort(); });
    let streamed = '';
    try {
      const out = await adapter.chat({ messages, onText: delta => { streamed += delta; event({ delta }); }, signal: ctl.signal });
      const price = priceFor(adapter.name, out.model, env);
      const cost = costOf(out.usage, price);
      store.recordUsage({ at: now(), task, provider: adapter.name, model: out.model, input: out.usage.input, output: out.usage.output, cost });
      event({ done: true, provider: adapter.name, model: out.model, usage: out.usage, cost });
    } catch (err) {
      // Stopped or failed after the answer had started: those tokens were billed even
      // though no usage report came back. Estimate them (about 4 characters a token) so
      // the cap does not undercount.
      if (streamed) {
        const usage = { input: Math.ceil(chars / 4), output: Math.ceil(streamed.length / 4) };
        store.recordUsage({ at: now(), task, provider: adapter.name, model: `${adapter.model} (estimated)`, ...usage,
                            cost: costOf(usage, priceFor(adapter.name, adapter.model, env)) });
      }
      if (!res.writableEnded) event({ error: codeFor(err), message: String(err?.message || err).slice(0, 300) });
    }
    if (!res.writableEnded) res.end();
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => { try { send(res, 500, { error: 'server error' }); } catch {} });
  });
  server.on('close', () => store.close());
  return server;
}

/* ---------------- run ---------------- */

if (import.meta.url === `file://${process.argv[1]}`) {
  const env = process.env;
  let server;
  try {
    server = await createApp({
      passwordHash: env.VERA_PASSWORD_HASH,
      sessionSecret: env.VERA_SESSION_SECRET,
      user: env.VERA_USER || 'me',
      dataDir: env.VERA_DATA_DIR || join(ROOT, 'data'),
      secureCookies: env.VERA_INSECURE_COOKIES !== '1',
      trustProxy: env.VERA_TRUST_PROXY === '1',
    });
  } catch (e) {
    console.error(`\n  VERA cannot start: ${e.message}\n`);
    process.exit(1);
  }
  const port = Number(env.PORT) || 8080, host = env.HOST || '0.0.0.0';
  server.listen(port, host, () => console.log(`  VERA listening on ${host}:${port}`));
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)));
}
