/**
 * The live voice coach, in the browser.
 *
 * PRIVACY: this is the ONE module that sends your voice and camera picture off
 * the device, and only after you said yes: start() refuses before touching the
 * network, the microphone or the camera unless `consent` is true. Stop it and
 * everything closes. VERA's own measuring (app/sensing) still never sends
 * anything. tests/privacy.test.mjs holds both lines.
 *
 * Three services, each by its documented API:
 *   gemini — WebSocket; hears (16 kHz PCM) and sees (a JPEG every 1.5 s, under its 1-a-second cap)
 *   openai — WebRTC; hears, and sees a still picture every 8 s
 *   xai    — WebSocket (Grok, voice Ara); hears only — its live API documents no picture input
 *
 * During a take the coach does not answer on its own: VERA hands it corrections
 * (say(cue)) and, when the take ends, the numbers to review (endTake(text)).
 */

const GEMINI_WS = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained';
const XAI_WS = 'wss://api.x.ai/v1/realtime';
const OPENAI_CALLS = 'https://api.openai.com/v1/realtime/calls';
const OUT_RATE = 24000;
const FRAME_EVERY_MS = { gemini: 1500, openai: 8000 };
const BETWEEN_TAKES_FRAME_MS = 30_000;

/* ---------------- pure pieces (tested in Node) ---------------- */

export const geminiUrl = (token) => `${GEMINI_WS}?access_token=${encodeURIComponent(token)}`;

export function geminiSetup({ model, voice, instructions, handle = null }) {
  return { setup: {
    model: `models/${model}`,
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
    systemInstruction: { parts: [{ text: instructions }] },
    // VERA decides when you have finished speaking, so a take is one long turn
    realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
    outputAudioTranscription: {},
    // Without compression a session with voice AND video is cut off after 2 minutes.
    contextWindowCompression: { slidingWindow: {} },
    // A connection lasts about 10 minutes; resumption carries the session onto the next one.
    sessionResumption: handle ? { handle } : {},
  } };
}

export function xaiSessionUpdate({ voice, instructions, take = false }) {
  return { type: 'session.update', session: {
    instructions, voice,
    turn_detection: take ? null : { type: 'server_vad' },
    audio: { input: { format: { type: 'audio/pcm', rate: OUT_RATE } }, output: { format: { type: 'audio/pcm', rate: OUT_RATE } } },
  } };
}

export function openaiTakeMode(take) {
  return { type: 'session.update', session: { type: 'realtime', audio: { input: {
    turn_detection: take ? { type: 'server_vad', create_response: false, interrupt_response: false } : { type: 'server_vad' },
  } } } };
}

export const cueInstruction = (say) => `VERA's correction. Say exactly this, warmly, and nothing else: "${String(say).slice(0, 60)}"`;

/** Plain words for the numbers VERA measured, for the spoken review. Unmeasured is said so. */
export function describeTake(t = {}) {
  const f = (v, d = 0) => (Number.isFinite(v) ? v.toFixed(d) : null);
  const lines = [
    f(t.wpm) && `pace ${f(t.wpm)} words a minute (aim 130 to 150)`,
    f(t.filler_density, 3) !== null && `fillers ${(t.filler_density * 100).toFixed(1)}% of words`,
    f(t.pitch_semitone_sd, 1) && `pitch range ${f(t.pitch_semitone_sd, 1)} semitones (aim 2.5 to 6)`,
    f(t.terminal_pitch_slope, 1) && `endings ${t.terminal_pitch_slope < 0 ? 'falling' : 'rising'} (${f(t.terminal_pitch_slope, 1)})`,
    f(t.gaze_fixation_ratio, 2) && `eye contact with the lens ${Math.round(t.gaze_fixation_ratio * 100)}% of the time`,
    f(t.duration_s) && `the take lasted ${f(t.duration_s)} seconds`,
  ].filter(Boolean);
  const cues = Array.isArray(t.cues) && t.cues.length ? ` Corrections given during the take: ${t.cues.join(', ')}.` : '';
  return `The take has ended. VERA measured: ${lines.length ? lines.join('; ') : 'nothing it could rely on'}.${cues} Give the review out loud now.`;
}

export function b64FromBuffer(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function int16FromB64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer, 0, bytes.length >> 1);
}

/* ---------------- the coach ---------------- */

export class LiveCoach {
  constructor({ onState = () => {}, onTranscript = () => {}, onError = () => {}, fetchImpl = (...a) => fetch(...a) } = {}) {
    this.onState = onState; this.onTranscript = onTranscript; this.onError = onError; this.fetch = fetchImpl;
    this.windows = [];                 // when the coach's voice was playing (performance.now ms) — kept out of VERA's measurements
    this.state = 'off';
    this._timers = []; this._closers = [];
  }

  /** Is the coach's voice coming out of the speakers right now? */
  speaking(at = performance.now()) {
    const w = this.windows[this.windows.length - 1];
    return !!w && at >= w.from && (w.to === null || at < w.to);
  }

  _set(state, extra = {}) { this.state = state; this.onState({ state, provider: this.pass?.provider, sees: !!this.pass?.sees, ...extra }); }

  async start({ consent, persona = 'vera', custom = '' } = {}) {
    // nothing — no network, no microphone, no camera — before a yes
    if (consent !== true) throw Object.assign(new Error('The voice coach needs your OK first.'), { code: 'no_consent' });
    if (this.state !== 'off') return;
    this._consent = { persona, custom };
    // "off" pressed while this was still connecting must win: every step below checks
    // it is still this run before going on, and gives back what it just opened if not.
    const run = this._run = (this._run || 0) + 1;
    const cancelled = () => this._run !== run;
    this._set('connecting');
    try {
      const pass = await this._pass();
      if (cancelled()) return;
      this.pass = pass;
      this.startedAt = performance.now();
      this.media = await this._devices(pass);
      if (cancelled()) { this.media.getTracks().forEach(t => t.stop()); this.media = null; return; }
      if (pass.provider === 'openai') await this._openai();
      else await this._websocket();
      if (cancelled()) { this._release(); return; }
      if (this.pass.sees) this._frames();
      this._timers.push(setTimeout(() => this.stop('time_limit'), (pass.maxMinutes || 20) * 60_000));
      this._set('live', { sending: { voice: true, camera: !!this.pass.sees } });
    } catch (err) {
      if (cancelled()) { this._release(); return; }
      await this.stop('failed');
      this.onError(err);
      throw err;
    }
  }

  /** A short-lived pass from our own server (it holds the real key). */
  async _pass() {
    const r = await this.fetch('/api/voice/session', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-vera': '1' }, body: JSON.stringify({ consent: true, ...this._consent }) });
    const pass = await r.json();
    if (!r.ok) throw Object.assign(new Error(pass.error || `HTTP ${r.status}`), { code: pass.code || 'upstream' });
    return pass;
  }

  /** Microphone, and the camera if the service can see. No camera: the coach still hears, and says so. */
  async _devices(pass) {
    const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (!pass.sees) return navigator.mediaDevices.getUserMedia({ audio, video: false });
    try {
      return await navigator.mediaDevices.getUserMedia({ audio, video: { width: 640, height: 480, facingMode: 'user' } });
    } catch (err) {
      if (!['NotAllowedError', 'NotFoundError', 'NotReadableError', 'OverconstrainedError'].includes(err?.name)) throw err;
      const media = await navigator.mediaDevices.getUserMedia({ audio, video: false });
      pass.sees = false;
      pass.instructions += '\n\nThe camera is off for this session: you cannot see them. Coach by voice only.';
      this.onError(new Error('No camera for the coach — it can hear you, but not see you, this session.'));
      return media;
    }
  }

  /** Give back everything opened so far, without the end-of-session bookkeeping. */
  _release() {
    this._timers.forEach(id => { clearTimeout(id); clearInterval(id); });
    this._timers = [];
    this.media?.getTracks().forEach(t => t.stop());
    this.media = null;
    for (const close of this._closers.splice(0)) close();
  }

  /* ----- WebSocket services: Gemini and Grok ----- */

  /** Open (or, for Gemini, re-open with a resumption handle) the service's WebSocket. */
  async _socket(handle = null) {
    const { provider, token } = this.pass;
    const ws = provider === 'gemini' ? new WebSocket(geminiUrl(token)) : new WebSocket(XAI_WS, [`xai-client-secret.${token}`]);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(Object.assign(new Error(`${provider}: could not connect to the live voice service.`), { code: 'upstream' }));
    });
    ws.onerror = () => this.onError(new Error(`${provider}: the connection failed.`));
    // only the current connection ending is the end of the session — not one we are moving off
    ws.onclose = () => { if (this.ws === ws && !this.reconnecting && this.state !== 'off') this.stop('closed'); };
    ws.onmessage = (ev) => this._onMessage(ev.data);
    this.ws = ws;
    this._send(provider === 'gemini' ? geminiSetup({ ...this.pass, handle }) : xaiSessionUpdate(this.pass));
    return ws;
  }

  /** Gemini is about to close this connection: carry the session onto a new one. */
  async _resume() {
    if (this.reconnecting || this.state === 'off' || !this.resumeHandle) return;
    this.reconnecting = true;
    const old = this.ws;
    try {
      try { await this._socket(this.resumeHandle); }
      catch {
        // the pass was refused: ask our server for a fresh one, once
        this.pass = { ...this.pass, token: (await this._pass()).token };
        await this._socket(this.resumeHandle);
      }
      try { old.close(); } catch {}
      if (this.vad) this.vad.on = false;
      if (this.inTake) this._send({ realtimeInput: { activityStart: {} } });   // keep listening to the take
    } catch {
      this.reconnecting = false;
      this.onError(new Error('The voice service ended the session and it could not be resumed. Turn the coach on again.'));
      this.stop('closed');
      return;
    }
    this.reconnecting = false;
  }

  async _websocket() {
    const { provider } = this.pass;
    const inRate = provider === 'gemini' ? 16000 : OUT_RATE;
    await this._socket();
    this._closers.push(() => { try { this.ws?.close(); } catch {} });

    // playback: one 24 kHz context, chunks scheduled back to back
    this.playCtx = new AudioContext({ sampleRate: OUT_RATE });
    this.playAt = 0; this.sources = new Set();
    this._closers.push(() => this.playCtx.close().catch(() => {}));

    // capture: the worklet hands over 50 ms chunks at the service's rate
    const ctx = new AudioContext();
    this._closers.push(() => ctx.close().catch(() => {}));
    await ctx.audioWorklet.addModule(new URL('./pcm-worklet.js', import.meta.url));
    const node = new AudioWorkletNode(ctx, 'pcm-capture', { processorOptions: { targetRate: inRate } });
    ctx.createMediaStreamSource(new MediaStream(this.media.getAudioTracks())).connect(node);
    this.vad = { on: false, loud: 0, quiet: 0 };
    node.port.onmessage = ({ data }) => {
      if (this.state === 'off') return;
      const audio = b64FromBuffer(data.pcm);
      if (provider === 'gemini') {
        if (!this.inTake) this._geminiVad(data.rms);
        this._send({ realtimeInput: { audio: { data: audio, mimeType: `audio/pcm;rate=${inRate}` } } });
      } else {
        this._send({ type: 'input_audio_buffer.append', audio });
      }
    };
  }

  /** Between takes, Gemini is told when you start and stop talking (VERA's own speech detector). */
  _geminiVad(rms) {
    const v = this.vad;
    const loud = rms > 0.02 && !this.speaking();          // the coach's own voice is not you talking
    v.loud = loud ? v.loud + 1 : 0;
    v.quiet = loud ? 0 : v.quiet + 1;
    if (!v.on && v.loud >= 3) { v.on = true; this._send({ realtimeInput: { activityStart: {} } }); }
    if (v.on && v.quiet >= 14) { v.on = false; this._send({ realtimeInput: { activityEnd: {} } }); }   // ~700 ms of quiet
  }

  _onMessage(raw) {
    let m; try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch { return; }
    // Gemini
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) { this.resumeHandle = m.sessionResumptionUpdate.newHandle; return; }
    if (m.goAway) { this._resume(); return; }
    if (m.serverContent) {
      const sc = m.serverContent;
      for (const p of sc.modelTurn?.parts || []) if (p.inlineData?.data && /audio\/pcm/.test(p.inlineData.mimeType || '')) this._play(p.inlineData.data);
      if (sc.outputTranscription?.text) this.onTranscript({ who: 'coach', text: sc.outputTranscription.text });
      if (sc.interrupted) this._hush();
      return;
    }
    if (m.error && !m.type) { this.onError(new Error(m.error.message || 'voice service error')); return; }
    // Grok (OpenAI-style events)
    switch (m.type) {
      case 'response.output_audio.delta': this._play(m.delta); break;
      case 'response.output_audio_transcript.delta': this.onTranscript({ who: 'coach', text: m.delta }); break;
      case 'conversation.item.input_audio_transcription.completed': this.onTranscript({ who: 'you', text: m.transcript }); break;
      case 'input_audio_buffer.speech_started': if (!this.inTake) this._hush(); break;
      case 'error': this.onError(new Error(m.error?.message || 'voice service error')); break;
    }
  }

  _play(b64) {
    const pcm = int16FromB64(b64);
    if (!pcm.length) return;
    const buf = this.playCtx.createBuffer(1, pcm.length, OUT_RATE);
    const ch = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 0x8000;
    const src = this.playCtx.createBufferSource();
    src.buffer = buf; src.connect(this.playCtx.destination);
    const startAt = Math.max(this.playCtx.currentTime, this.playAt);
    src.start(startAt);
    this.playAt = startAt + buf.duration;
    this.sources.add(src); src.onended = () => this.sources.delete(src);
    // the playing window, on the same clock VERA's measurements use
    const now = performance.now(), from = now + (startAt - this.playCtx.currentTime) * 1000, to = now + (this.playAt - this.playCtx.currentTime) * 1000;
    const last = this.windows[this.windows.length - 1];
    if (last && last.to !== null && from <= last.to + 30) last.to = to; else this.windows.push({ from, to });
  }

  /** You started talking over the coach: stop its voice. */
  _hush() {
    for (const s of this.sources || []) { try { s.stop(); } catch {} }
    this.sources?.clear();
    if (this.playCtx) this.playAt = this.playCtx.currentTime;
    const last = this.windows[this.windows.length - 1];
    if (last && (last.to === null || last.to > performance.now())) last.to = performance.now();
  }

  _send(obj) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(obj)); else if (this.dc?.readyState === 'open') this.dc.send(JSON.stringify(obj)); }

  /* ----- WebRTC service: OpenAI ----- */

  async _openai() {
    const pc = new RTCPeerConnection();
    this.pc = pc;
    this._closers.push(() => { try { pc.close(); } catch {} });
    const audio = document.createElement('audio');
    audio.autoplay = true;
    pc.ontrack = (e) => { audio.srcObject = e.streams[0]; };
    this._closers.push(() => { audio.srcObject = null; });
    pc.addTrack(this.media.getAudioTracks()[0]);
    const dc = pc.createDataChannel('oai-events');
    this.dc = dc;
    dc.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'output_audio_buffer.started') this.windows.push({ from: performance.now(), to: null });
      else if (m.type === 'output_audio_buffer.stopped' || m.type === 'output_audio_buffer.cleared') {
        const w = this.windows[this.windows.length - 1]; if (w && w.to === null) w.to = performance.now();
      } else if (m.type === 'response.output_audio_transcript.delta') this.onTranscript({ who: 'coach', text: m.delta });
      else if (m.type === 'conversation.item.input_audio_transcription.completed') this.onTranscript({ who: 'you', text: m.transcript });
      else if (m.type === 'error') this.onError(new Error(m.error?.message || 'voice service error'));
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const r = await this.fetch(OPENAI_CALLS, { method: 'POST', body: offer.sdp,
      headers: { authorization: `Bearer ${this.pass.token}`, 'content-type': 'application/sdp' } });
    if (!r.ok) throw Object.assign(new Error(`openai: the call was refused (${r.status}).`), { code: 'upstream' });
    await pc.setRemoteDescription({ type: 'answer', sdp: await r.text() });
    await new Promise((resolve) => { if (dc.readyState === 'open') resolve(); else dc.onopen = resolve; });
  }

  /* ----- pictures, for the services that can see ----- */

  _frames() {
    const video = document.createElement('video');
    video.muted = true; video.playsInline = true;
    video.srcObject = new MediaStream(this.media.getVideoTracks());
    video.play().catch(() => {});
    const canvas = document.createElement('canvas');
    canvas.width = 480; canvas.height = 360;
    const g = canvas.getContext('2d');
    const every = FRAME_EVERY_MS[this.pass.provider] || 2000;
    let last = 0;
    const tick = () => {
      if (this.state === 'off' || !video.videoWidth) return;
      // OpenAI keeps every picture in the conversation, and each one costs: often during a take, rarely between
      if (this.pass.provider === 'openai' && !this.inTake && performance.now() - last < BETWEEN_TAKES_FRAME_MS) return;
      last = performance.now();
      g.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob(async (blob) => {
        if (!blob || this.state === 'off') return;
        const data = b64FromBuffer(await blob.arrayBuffer());
        if (this.pass.provider === 'gemini') this._send({ realtimeInput: { video: { data, mimeType: 'image/jpeg' } } });
        else this._send({ type: 'conversation.item.create', item: { type: 'message', role: 'user',
          content: [{ type: 'input_image', image_url: `data:image/jpeg;base64,${data}` }] } });
      }, 'image/jpeg', 0.6);
    };
    const id = setInterval(tick, every);
    this._timers.push(id);
    this._closers.push(() => { video.srcObject = null; });
  }

  /* ----- the take ----- */

  beginTake() {
    if (this.state !== 'live') return;
    this.inTake = true;
    const p = this.pass.provider;
    if (p === 'gemini') {
      if (this.vad?.on) { this.vad.on = false; this._send({ realtimeInput: { activityEnd: {} } }); }
      this._send({ realtimeInput: { activityStart: {} } });
    } else if (p === 'xai') {
      this._send({ type: 'input_audio_buffer.clear' });
      this._send(xaiSessionUpdate({ ...this.pass, take: true }));
    } else {
      this._send(openaiTakeMode(true));
    }
    this._set('take', { sending: { voice: true, camera: !!this.pass.sees } });
  }

  /** One correction from VERA, spoken by the coach. */
  say(cue) {
    if (this.state !== 'take' && this.state !== 'live') return;
    const p = this.pass.provider, text = cueInstruction(cue);
    if (p === 'gemini') {
      // close the listening turn, ask for the correction, then keep listening to the take
      this._send({ realtimeInput: { activityEnd: {} } });
      this._send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true } });
      if (this.inTake) this._send({ realtimeInput: { activityStart: {} } });
    } else {
      this._send({ type: 'response.create', response: { instructions: text } });
    }
  }

  /** The take is over: hand over what VERA measured and ask for the spoken review. */
  endTake(summary) {
    if (!this.inTake) return;
    this.inTake = false;
    const p = this.pass.provider;
    if (p === 'gemini') {
      this._send({ realtimeInput: { activityEnd: {} } });
      this._send({ clientContent: { turns: [{ role: 'user', parts: [{ text: summary }] }], turnComplete: true } });
    } else {
      if (p === 'xai') this._send({ type: 'input_audio_buffer.commit' });
      this._send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: summary }] } });
      this._send(p === 'xai' ? xaiSessionUpdate(this.pass) : openaiTakeMode(false));
      this._send({ type: 'response.create' });
    }
    this._set('live', { sending: { voice: true, camera: !!this.pass.sees } });
  }

  /** A take that was cancelled or voided: back to conversation, no review. */
  cancelTake() {
    if (!this.inTake) return;
    this.inTake = false;
    const p = this.pass.provider;
    if (p === 'gemini') this._send({ realtimeInput: { activityEnd: {} } });
    else if (p === 'xai') { this._send({ type: 'input_audio_buffer.clear' }); this._send(xaiSessionUpdate(this.pass)); }
    else this._send(openaiTakeMode(false));
    this._set('live', { sending: { voice: true, camera: !!this.pass.sees } });
  }

  /** Stop everything: connection, microphone, camera. Then record the minutes. */
  async stop(reason = 'stopped') {
    if (this.state === 'off' && !this._closers.length) return;
    const was = this.pass, seconds = this.startedAt ? (performance.now() - this.startedAt) / 1000 : 0;
    this.state = 'off';
    this._run = (this._run || 0) + 1;          // a start still connecting will see this and give up
    this._hush?.();
    this._release();
    this.ws = null; this.dc = null; this.pc = null; this.inTake = false; this.startedAt = null;
    this.onState({ state: 'off', reason, sending: { voice: false, camera: false } });
    if (was && seconds > 1) {
      // keepalive: still delivered when the tab is closing
      this.fetch('/api/voice/usage', { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json', 'x-vera': '1' },
        body: JSON.stringify({ provider: was.provider, model: was.model, seconds }) }).catch(() => {});
    }
  }
}
