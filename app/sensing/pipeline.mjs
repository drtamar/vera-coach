/**
 * Browser wiring: camera and microphone -> telemetry vector.
 *
 * PRIVACY INVARIANT: this module holds the only references to MediaStream and
 * raw frame data in the application, and it has no network calls. Nothing it
 * returns contains media — only numbers. Enforced by tests/privacy.test.mjs.
 */

import {
  eyeAspectRatio, blinkRate, irisOffset, onLens, gazeFixationRatio,
  horizontalDeviationDeg, headPose, headTiltAngle, yawDeviationDeg,
  inTruthPlane, truthPlaneOccupancy, handsBelowFrameRuns,
  torsoLateralDisplacementCm, clavicularRiseMm, auEvents,
} from './vision.mjs';
import {
  yinPitch, pitchSemitoneSD, terminalPitchSlope, rms, silenceProfile,
  wordsPerMinute, fillerDensity, hedgeDensity, apologyCount,
  restartCount, speechOnsetIndex, median, pitchMedianSemitones, percentile, lastSpeechEndIndex,
} from './audio.mjs';

/**
 * Every external asset the vision pipeline loads, in one exported place so a
 * test can check that each one actually exists. The pose URL here pointed at a
 * file that never existed (`pose_landmarker.task` instead of
 * `pose_landmarker_lite.task`) for the whole life of this module, and no
 * fixture test could have caught it — fixtures never touch the network.
 */
export const VISION_VERSION = '0.10.14';
export const REMOTE_ASSETS = {
  bundle: `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VISION_VERSION}/vision_bundle.mjs`,
  wasmBase: `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VISION_VERSION}/wasm`,
  faceModel: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
  poseModel: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
};
/** Files FilesetResolver fetches from `wasmBase`. */
export const WASM_FILES = ['vision_wasm_internal.js', 'vision_wasm_internal.wasm'];

const AUDIO_FRAME = 2048;
const AUDIO_TICK_MS = 20;

/**
 * Below this share of frames with a face (or a body), the camera did not see
 * the speaker well enough to say anything about them. Those metrics are then
 * reported as not measured rather than computed from a handful of frames.
 * Above it, a frame with no face counts as looking away: the conservative
 * reading, which errs toward failing a gaze bar, never toward passing one.
 */
export const MIN_SEEN_SHARE = 0.5;

/** Metrics this pipeline derives from the camera. Everything else is audio or words. */
export const VISION_METRICS = new Set([
  'gaze_fixation_ratio', 'blink_rate', 'head_yaw_deviation_deg', 'head_tilt_angle',
  'horizontal_eye_deviation_deg', 'au12_smile_events', 'brow_flash_rate', 'facial_grimace_events',
  'truth_plane_occupancy', 'hands_below_frame_events', 'torso_lateral_displacement_cm', 'clavicular_rise_mm',
]);
/** Metrics it derives from the microphone and the words. */
export const AUDIO_METRICS = new Set([
  'wpm', 'filler_density', 'hedge_density', 'pitch_semitone_sd', 'terminal_pitch_slope',
  'silence_ratio', 'speech_onset_latency_s', 'restarts', 'apology_phrases', 'duration_s',
]);

const slice = (at, from, to) => {
  let i = 0; while (i < at.length && at[i] < from) i++;
  let j = i; while (j < at.length && at[j] < to) j++;
  return [i, j];
};
/** The real interval between frames, from their timestamps — not an assumed frame rate. */
export function frameInterval(at) {
  const d = [];
  for (let i = 1; i < at.length; i++) d.push(at[i] - at[i - 1]);
  return median(d);
}

/**
 * Tracks -> telemetry, for any window of a session. Pure, so it is tested in
 * Node against synthetic tracks; the browser class below only fills the tracks.
 *
 * `tracks`: audio {at, energy, pitchHz}, face {at, ear, onLens, irisOffset,
 * headPose, blendshapes} (only frames where a face was found), loop {at}
 * (every vision frame attempted), pose {at, lm} (null where no body was found),
 * words [{at, text}] (ASR results by arrival time).
 *
 * Words are assigned to a window by when the recogniser delivered them, which
 * trails the speech by a second or so; a window boundary is that blurry.
 */
export function summarize(tracks, { from = 0, to = Infinity, asr = true, vision = false } = {}) {
  const { audio, face, loop, pose, words } = tracks;
  const end = Math.min(to, Math.max(audio.at.at(-1) ?? from, loop.at.at(-1) ?? from, from));
  const durationS = Math.max(0, end - from) / 1000;

  const [ai, aj] = slice(audio.at, from, to);
  const energy = audio.energy.slice(ai, aj), pitchHz = audio.pitchHz.slice(ai, aj);
  const audioMs = frameInterval(audio.at.slice(ai, aj)) ?? AUDIO_TICK_MS;
  const onset = speechOnsetIndex(energy, audioMs);
  const lastEnd = lastSpeechEndIndex(energy, audioMs);
  const voiced = energy.filter(e => e > 0.02);
  const voicedHz = pitchHz.filter(h => h > 0);

  const text = words.filter(w => w.at >= from && w.at < to).map(w => w.text).join(' ').trim();
  // No recogniser, or nothing recognised: every word-derived figure is unknown.
  // Zero fillers from zero words would pass a filler bar, and that would be a lie.
  const spoken = asr && text ? text : null;

  const out = {
    wpm: spoken ? wordsPerMinute(spoken, durationS) : null,
    filler_density: spoken ? fillerDensity(spoken) : null,
    hedge_density: spoken ? hedgeDensity(spoken) : null,
    restarts: spoken ? restartCount(spoken) : null,
    apology_phrases: spoken ? apologyCount(spoken) : null,
    pitch_semitone_sd: pitchHz.length ? pitchSemitoneSD(pitchHz) : null,
    terminal_pitch_slope: pitchHz.length ? terminalPitchSlope(pitchHz, audioMs) : null,
    pitch_median_st: pitchMedianSemitones(pitchHz),
    silence_ratio: energy.length ? silenceProfile(energy, audioMs).silence_ratio : null,
    speech_onset_latency_s: onset < 0 ? null : (audio.at[ai + onset] - from) / 1000,
    duration_s: durationS,
    // helpers a protocol compares across windows; numbers like the rest
    word_count: spoken ? (spoken.match(/[A-Za-z']+/g) || []).length : null,
    pitch_median_hz: median(voicedHz),
    pitch_p95_hz: percentile(voicedHz, 0.95),
    voiced_energy_mean: voiced.length ? voiced.reduce((a, b) => a + b, 0) / voiced.length : null,
    last_speech_s: lastEnd < 0 ? null : (audio.at[ai + lastEnd - 1] - from) / 1000,
  };
  if (!vision) return out;

  const [li, lj] = slice(loop.at, from, to);
  const attempted = lj - li;
  const frameMs = frameInterval(loop.at.slice(li, lj));
  const [fi, fj] = slice(face.at, from, to);
  const [pi, pj] = slice(pose.at, from, to);
  const poses = pose.lm.slice(pi, pj);
  const faceSeen = attempted ? (fj - fi) / attempted : 0;
  const bodySeen = poses.length ? poses.filter(Boolean).length / poses.length : 0;
  out.face_seen_share = faceSeen;
  out.body_seen_share = bodySeen;
  out.vision_frame_ms = frameMs;

  if (attempted && faceSeen >= MIN_SEEN_SHARE && frameMs) {
    const onLensFrames = face.onLens.slice(fi, fj);
    const headPoses = face.headPose.slice(fi, fj);
    const shapes = face.blendshapes.slice(fi, fj);
    const minutes = Math.max(durationS / 60, 1e-6);
    // frames where no face was found count as off the lens
    out.gaze_fixation_ratio = onLensFrames.filter(Boolean).length / attempted;
    out.blink_rate = blinkRate(face.ear.slice(fi, fj), frameMs);
    out.horizontal_eye_deviation_deg = horizontalDeviationDeg(face.irisOffset.slice(fi, fj));
    out.head_yaw_deviation_deg = yawDeviationDeg(headPoses);
    // the typical tilt across the window, not whatever the last frame happened to be
    out.head_tilt_angle = median(headPoses.map(p => headTiltAngle(p)));
    out.au12_smile_events = auEvents(shapes, 'au12_smile');
    out.brow_flash_rate = auEvents(shapes, 'au1_2_brow') / minutes;
    out.facial_grimace_events = auEvents(shapes, 'au4_furrow') + auEvents(shapes, 'au15_20_lip');
  }
  if (poses.length && bodySeen >= MIN_SEEN_SHARE && frameMs) {
    out.truth_plane_occupancy = truthPlaneOccupancy(poses.map(p => (p ? inTruthPlane(p) : null)));
    out.hands_below_frame_events = handsBelowFrameRuns(poses, frameMs).filter(ms => ms > 3000).length;
    out.torso_lateral_displacement_cm = torsoLateralDisplacementCm(poses);
    out.clavicular_rise_mm = clavicularRiseMm(poses);
  }
  return out;
}

const emptyTracks = () => ({
  audio: { at: [], energy: [], pitchHz: [] },
  face: { at: [], ear: [], onLens: [], irisOffset: [], headPose: [], blendshapes: [] },
  loop: { at: [] },
  pose: { at: [], lm: [] },
  words: [],
});

export class SensingSession {
  constructor() {
    this.face = null;
    this.pose = null;
    this.stream = null;
    this.running = false;
    this.reset();
  }

  /**
   * While `fn()` is true, microphone frames are not recorded: the live voice
   * coach's own voice coming out of the speakers is not you, and would otherwise
   * be measured as your pitch, your pace and the start of your speech.
   */
  muteWhen(fn) { this._muted = typeof fn === 'function' ? fn : null; }

  reset() {
    this.tracks = emptyTracks();
    this.startedAt = 0;
    this.marks = [];
    this.vision = false;
    this.asrAvailable = null;
  }

  /** Load the vision models. Only needed for drills whose bars the camera measures. */
  async init(assets = REMOTE_ASSETS) {
    if (this.face && this.pose) return;
    const { FilesetResolver, FaceLandmarker, PoseLandmarker } = await import(
      /* @vite-ignore */ assets.bundle
    );
    const files = await FilesetResolver.forVisionTasks(assets.wasmBase);
    this.face = await FaceLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: assets.faceModel, delegate: 'GPU' },
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
    });
    this.pose = await PoseLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: assets.poseModel, delegate: 'GPU' },
      runningMode: 'VIDEO',
      numPoses: 1,
    });
  }

  /** Milliseconds since start — what `mark()` and `telemetry({from,to})` speak in. */
  now() { return performance.now() - this.startedAt; }
  mark(name) { const at = this.now(); this.marks.push({ name, at }); return at; }

  async start(videoEl = null, { vision = false } = {}) {
    if (vision && !(this.face && this.pose)) throw new Error('call init() before a vision session');
    this.reset();
    this.vision = !!vision;
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: this.vision ? { width: 1280, height: 720, facingMode: 'user' } : false,
      audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
    });
    this.startedAt = performance.now();
    this.running = true;
    await this._startAudio();
    this._startASR();
    if (this.vision) {
      videoEl.srcObject = this.stream;
      await videoEl.play();
      this._loop(videoEl);
    }
    return this;
  }

  async _startAudio() {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    // A suspended context reads zero energy forever, which would score as perfect
    // silence rather than erroring. Resume up front; notice if it happens anyway.
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch {} }
    ctx.onstatechange = () => { if (ctx.state === 'suspended') this.suspended = true; };
    const src = ctx.createMediaStreamSource(this.stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = AUDIO_FRAME;
    src.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    this._audioCtx = ctx;
    const a = this.tracks.audio;
    this._audioTimer = setInterval(() => {
      if (!this.running) return;
      if (this._muted?.()) return;               // the coach is talking — that sound is not yours
      analyser.getFloatTimeDomainData(buf);
      const e = rms(buf);
      a.at.push(this.now());
      a.energy.push(e);
      a.pitchHz.push(e > 0.01 ? yinPitch(buf, ctx.sampleRate) : null);
    }, AUDIO_TICK_MS);
  }

  _startASR() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { this.asrAvailable = false; return; }
    this.asrAvailable = true;
    const r = new SR();
    r.continuous = true; r.interimResults = false; r.lang = 'en-US';
    r.onresult = ev => {
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        this.tracks.words.push({ at: this.now(), text: ev.results[i][0].transcript });
      }
    };
    r.onerror = () => {};
    // Chrome ends a continuous session after a long silence; restart it while running.
    r.onend = () => { if (this.running) { try { r.start(); } catch {} } };
    try { r.start(); this._asr = r; } catch { this.asrAvailable = false; }
  }

  _loop(videoEl) {
    const { face, loop, pose } = this.tracks;
    const step = () => {
      if (!this.running) return;
      const ts = performance.now();
      const at = ts - this.startedAt;
      loop.at.push(at);
      try {
        const f = this.face.detectForVideo(videoEl, ts);
        const lm = f?.faceLandmarks?.[0];
        if (lm) {
          face.at.push(at);
          face.ear.push((eyeAspectRatio(lm, 'left') + eyeAspectRatio(lm, 'right')) / 2);
          face.onLens.push(onLens(lm));
          face.irisOffset.push(irisOffset(lm, 'left'));
          face.blendshapes.push(f.faceBlendshapes?.[0]?.categories || []);
          const mtx = f.facialTransformationMatrixes?.[0];
          face.headPose.push(mtx ? headPose(mtx.data || mtx) : null);
        }
        const p = this.pose.detectForVideo(videoEl, ts);
        pose.at.push(at);
        pose.lm.push(p?.landmarks?.[0] || null);
      } catch { /* a dropped frame is not a session failure */ }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  /** Did the microphone actually deliver sound, or did the stream die silently? */
  audioDead() {
    const e = this.tracks.audio.energy;
    return !!this.suspended || (e.length > 20 && e.every(x => x < 0.0005));
  }

  stop() {
    this.running = false;
    clearInterval(this._audioTimer);
    this._asr?.stop();
    this._audioCtx?.close();
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = null;
    return this.telemetry();
  }

  /**
   * The only thing that leaves this module: numbers for a window of the session
   * (the whole of it by default). Never the tracks themselves.
   */
  telemetry({ from = 0, to = Infinity } = {}) {
    return summarize(this.tracks, { from, to, asr: this.asrAvailable !== false, vision: this.vision });
  }
}
