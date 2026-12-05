/**
 * Carrying a measured session from the station to the coach.
 *
 * The split exists because one page cannot hold both halves: a claude.ai artifact
 * frame permits neither camera nor microphone, and the subscription-backed coach
 * exists only inside claude.ai. So the station measures and the coach reviews,
 * and this is the only thing that crosses between them: numbers, and — only when
 * the speaker ticks a box — the words they said. Never sound, never frames.
 *
 * A result code is plain text so it survives any route a person might use to move
 * it: copy and paste, a note to self, a message. Its checksum catches a paste that
 * lost its tail; it is NOT a signature. Anyone can write a code by hand. This is a
 * tool for coaching yourself, and the coach says so rather than pretending a code
 * proves anything.
 *
 * Everything arriving is untrusted. Decoding keeps only known metric names, only
 * finite numbers, and only values a real measurement could produce, and it reports
 * what it dropped instead of dropping it silently.
 */

export const PREFIX = 'VERA1';
export const MAX_CODE_CHARS = 6000;          // numbers fit in well under 2k; the cap is for the optional transcript
export const MAX_TRANSCRIPT_CHARS = 3000;
const KINDS = new Set(['drill', 'take']);

/* FNV-1a, 32-bit. Integrity against truncation and typos, nothing more. */
export function checksum(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const toB64url = (text) => {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64url = (s) => {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};

const randomNonce = () => {
  const a = new Uint8Array(8);
  globalThis.crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
};

/** Only finite numbers survive into a code; everything else is the caller's bug. */
const numbersOnly = (vec) => {
  const out = {};
  for (const [k, v] of Object.entries(vec || {})) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = Math.round(v * 10000) / 10000;
  }
  return out;
};

/**
 * Build a result code. `transcript` is included only when passed, and only the
 * words — a station that never offers the checkbox never sends any.
 */
export function encodeResult({ kind, drill = null, at = Date.now(), pre = null, post, judged = null, transcript = null, nonce = randomNonce() }) {
  if (!KINDS.has(kind)) throw new Error(`kind must be drill or take, got ${kind}`);
  if (kind === 'drill' && !drill) throw new Error('a drill result needs the drill id');
  const body = { v: 1, kind, at: Math.round(at), nonce, post: numbersOnly(post) };
  if (drill) body.drill = String(drill);
  if (pre) body.pre = numbersOnly(pre);
  // what the verdict was judged on, when a drill's protocol adds to the after-take
  if (judged) body.judged = numbersOnly(judged);
  if (typeof transcript === 'string' && transcript.trim()) body.transcript = transcript.trim().slice(0, MAX_TRANSCRIPT_CHARS);
  const payload = toB64url(JSON.stringify(body));
  return `${PREFIX}.${payload}.${checksum(payload)}`;
}

/** Plausible range for a metric name, from either registry table. */
export function rangeFor(registry, name) {
  const m = registry.metrics?.[name] || registry.measures?.[name];
  return Array.isArray(m?.plausible) ? m.plausible : null;
}

function cleanVector(vec, registry, where, dropped) {
  const out = {};
  if (!vec || typeof vec !== 'object' || Array.isArray(vec)) return out;
  for (const [k, v] of Object.entries(vec)) {
    const range = rangeFor(registry, k);
    if (!range) { dropped.push(`${where}.${k}: not a metric VERA knows`); continue; }
    if (typeof v !== 'number' || !Number.isFinite(v)) { dropped.push(`${where}.${k}: not a number`); continue; }
    if (v < range[0] || v > range[1]) { dropped.push(`${where}.${k}: ${v} is outside what can be measured (${range[0]}–${range[1]})`); continue; }
    out[k] = v;
  }
  return out;
}

/**
 * Read a result code. Never throws: returns `{ ok:false, error }` for a code that
 * cannot be trusted at all, and `{ ok:true, result, dropped }` otherwise, where
 * `dropped` names every value that was refused and why.
 */
export function decodeResult(code, registry) {
  const fail = (error) => ({ ok: false, error });
  if (typeof code !== 'string') return fail('Not a result code.');
  const text = code.trim().replace(/\s+/g, '');
  if (!text) return fail('Paste a result code first.');
  if (text.length > MAX_CODE_CHARS) return fail('That is far longer than any result code.');
  const parts = text.split('.');
  if (parts[0] !== PREFIX) return fail('Not a VERA result code — it should start with VERA1.');
  if (parts.length !== 3) return fail('The code is incomplete — copy it again, all of it.');
  const [, payload, sum] = parts;
  if (checksum(payload) !== sum) return fail('The code was changed or cut short on the way — copy it again, all of it.');

  let body;
  try { body = JSON.parse(fromB64url(payload)); } catch { return fail('The code is damaged and cannot be read.'); }
  if (!body || typeof body !== 'object' || body.v !== 1) return fail('This code comes from a different version of VERA.');
  if (!KINDS.has(body.kind)) return fail('The code does not say what it measured.');
  if (typeof body.nonce !== 'string' || !/^[0-9a-f]{8,32}$/.test(body.nonce)) return fail('The code has no valid identity.');
  if (!Number.isFinite(body.at)) return fail('The code has no time.');

  let drill = null;
  if (body.kind === 'drill') {
    drill = (registry.drills || []).find((d) => d.id === body.drill);
    if (!drill) return fail(`No drill ${String(body.drill).slice(0, 12)} in this curriculum.`);
  }

  const dropped = [];
  const post = cleanVector(body.post, registry, 'post', dropped);
  const pre = body.pre ? cleanVector(body.pre, registry, 'pre', dropped) : null;
  const judged = body.judged ? cleanVector(body.judged, registry, 'judged', dropped) : null;
  if (!Object.keys(post).length) return fail('The code carries no measurement VERA can use.');
  const transcript = typeof body.transcript === 'string' ? body.transcript.slice(0, MAX_TRANSCRIPT_CHARS) : null;

  return {
    ok: true,
    dropped,
    result: { kind: body.kind, drill, drillId: drill?.id ?? null, at: body.at, nonce: body.nonce, pre, post, judged, transcript },
  };
}

/**
 * Has this exact result been counted already? The store keeps the nonces it has
 * imported so a pasted code cannot count toward a streak twice.
 */
export function alreadyImported(seen, nonce) {
  return Array.isArray(seen) && seen.includes(nonce);
}
export const rememberImport = (seen, nonce, keep = 200) => [...(Array.isArray(seen) ? seen : []), nonce].slice(-keep);
