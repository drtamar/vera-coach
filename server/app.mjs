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
  return {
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
    // the face and body models are fetched from Google's model bucket
    "connect-src 'self' https://cdn.jsdelivr.net https://storage.googleapis.com",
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
const readBody = (req) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

export async function createApp({
  passwordHash, sessionSecret, user = 'me', dataDir, secureCookies = true, trustProxy = false,
  loginLimit = { attempts: 5, windowMs: 10 * 60 * 1000 }, now = () => Date.now(),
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
      const recent = (failures.get(ip) || []).filter(x => t - x < loginLimit.windowMs);
      if (recent.length >= loginLimit.attempts) return send(res, 429, { error: 'too many attempts' });
      let password = '';
      try { password = JSON.parse(await readBody(req)).password; } catch { return send(res, 400, { error: 'bad request' }); }
      if (typeof password === 'string' && await verifyPassword(password, passwordHash)) {
        failures.delete(ip);
        return send(res, 200, { ok: true }, { 'set-cookie': cookie(makeSession(sessionSecret, user, 30, t), 30 * 86400) });
      }
      failures.set(ip, [...recent, t]);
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
