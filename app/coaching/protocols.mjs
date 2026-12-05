/**
 * Drill protocols: what happens DURING a drill phase, and what it measures.
 *
 * Most drills are "do this for N seconds" and are judged on the after-take like
 * any other. Five have structure the after-take cannot see: a countdown before
 * talking (1.3), three shrinking rounds (3.2), a hostile question spoken aloud
 * (5.1), a "wrap up" cue mid-presentation (5.3), and a pitch comparison with the
 * baseline (1.2). For these, the protocol runs a script in the page and then
 * computes its bars from windows of the same session.
 *
 * `measure()` is pure: it is given a `window(from, to)` function that returns
 * telemetry for a slice of the session (in the browser, SensingSession's; in
 * tests, summarize() over synthetic tracks), the recognised words with their
 * arrival times, and the times the script recorded. It returns numbers and the
 * notes a speaker needs to understand them — never the words themselves.
 *
 * Every timing that depends on speech recognition is an UPPER bound: a word
 * arrives a second or so after it is spoken, so a latency measured to its
 * arrival can only overstate. Bars measured that way err toward failing, never
 * toward passing.
 */
import { countPhrases, negativeEchoes } from '../sensing/audio.mjs';

/** Roughly how long after a word is spoken the recogniser delivers it. */
export const ASR_LAG_MS = 1500;

/** Metrics only a protocol produces. Runnable only where a protocol can run. */
export const PROTOCOL_METRICS = new Set([
  'pitch_baseline_shift', 'word_count_reduction', 'negative_word_echoes',
  'pitch_spike_ratio', 'bridge_latency_s', 'vocal_energy_decay', 'conclusion_timing_error_s',
]);

export const pick = (list, rng = Math.random) => list[Math.floor(rng() * list.length) % list.length];
const finite = Number.isFinite;
const wordsIn = (words, from, to) => words.filter(w => w.at >= from && w.at < to).map(w => w.text).join(' ').trim();

const YAP_TALK_S = 45;
const ROUNDS_S = [60, 30, 15];
const ROUND_GAP_S = 6;
const ANSWER_S = 60;
const CUE_AT_S = 300;
const AFTER_CUE_S = 90;

/**
 * The protocol for a drill, or null when the drill has no in-phase structure.
 * `prompts` is registry/prompts.json; `rng` picks the prompt.
 */
export function protocolFor(drillId, prompts, { rng = Math.random } = {}) {
  switch (drillId) {
    case '1.3': {
      const prompt = pick(prompts.yap, rng);
      return {
        seconds: 3 + YAP_TALK_S,
        async script(ctx) {
          ctx.show(`Your prompt: ${prompt}`, { big: true });
          for (const n of ['3', '2', '1']) { ctx.show(`${prompt}\n\n${n}…`, { big: true }); await ctx.wait(1000); }
          ctx.events.talkAt = ctx.now();
          ctx.show(`${prompt}\n\nTalk. Keep going — no restarts, no apologies.`, { big: true });
        },
        measure({ window, events }) {
          if (!finite(events.talkAt)) return { metrics: {}, notes: ['The countdown did not finish, so nothing was measured.'] };
          const w = window(events.talkAt, Infinity);
          return {
            metrics: {
              speech_onset_latency_s: w.speech_onset_latency_s,
              wpm: w.wpm, filler_density: w.filler_density, restarts: w.restarts,
            },
            notes: w.speech_onset_latency_s === null ? ['No speech was heard after "talk".'] : [],
          };
        },
      };
    }

    case '3.2': {
      const prompt = pick(prompts.condense, rng);
      const seconds = ROUND_GAP_S + ROUNDS_S.reduce((a, b) => a + b, 0) + ROUND_GAP_S * (ROUNDS_S.length - 1);
      return {
        seconds,
        async script(ctx) {
          ctx.show(`${prompt}\n\nRound 1 starts in ${ROUND_GAP_S} seconds: answer it in 60.`, { big: true });
          await ctx.wait(ROUND_GAP_S * 1000);
          ctx.events.rounds = [];
          const lines = [
            'Round 1 — 60 seconds. Answer it fully.',
            'Round 2 — the same update in 30 seconds, same pace. Headline first.',
            'Round 3 — 15 seconds. Headline plus one concrete detail.',
          ];
          for (let i = 0; i < ROUNDS_S.length; i++) {
            if (i) { ctx.show(`Stop. ${lines[i]}\n\nStarting in ${ROUND_GAP_S} seconds.`, { big: true }); await ctx.wait(ROUND_GAP_S * 1000); }
            const from = ctx.now();
            ctx.show(`${prompt}\n\n${lines[i]} Go.`, { big: true });
            await ctx.wait(ROUNDS_S[i] * 1000);
            ctx.events.rounds.push({ from, to: ctx.now() });
          }
          ctx.show('Done. Stop talking.', { big: true });
        },
        measure({ window, events }) {
          const r = events.rounds || [];
          if (r.length !== ROUNDS_S.length) return { metrics: {}, notes: ['Not all three rounds ran, so nothing was measured.'] };
          // a round's words keep arriving for a moment after it ends; the gap before the next is longer than that lag
          const counts = r.map(x => window(x.from, x.to + ASR_LAG_MS).word_count);
          if (!counts.every(finite) || counts[0] === 0) return { metrics: {}, notes: ['No words were recognised in a round, so the reduction cannot be computed.'] };
          const totalS = r.reduce((a, x) => a + (x.to - x.from) / 1000, 0);
          return {
            metrics: {
              word_count_reduction: (counts[0] - counts[2]) / counts[0],
              wpm: (counts.reduce((a, b) => a + b, 0) / totalS) * 60,
            },
            notes: [`Words per round: ${counts.join(' → ')}.`],
          };
        },
      };
    }

    case '5.1': {
      const q = pick(prompts.hostile, rng);
      return {
        seconds: 20 + ANSWER_S,          // a ceiling: the script ends the phase when the answer window closes
        question: q.question,
        async script(ctx) {
          ctx.show('Listen to the question. Then: A — acknowledge in one sentence. B — bridge. C — your content.', { big: true });
          await ctx.wait(1500);
          ctx.show(`“${q.question}”`, { big: true });
          const shownAt = ctx.now();
          const spoken = await ctx.say(q.question);
          // Not heard: time from when it APPEARED. Timing from after a failed or
          // timed-out voice would start the clock late and understate the latency.
          ctx.events.questionEnd = spoken ? ctx.now() : shownAt;
          ctx.events.questionHeard = spoken;          // false: shown only, so latency includes reading time
          ctx.show(`“${q.question}”\n\nAnswer now — ${ANSWER_S} seconds.`, { big: true });
          await ctx.wait(ANSWER_S * 1000);
          ctx.end();
        },
        measure({ window, words, events, pre }) {
          const qEnd = events.questionEnd;
          if (!finite(qEnd)) return { metrics: {}, notes: ['The question never finished, so nothing was measured.'] };
          const notes = [];
          if (events.questionHeard === false) notes.push('No voice was available, so the question was shown instead. Bridge latency is timed from when it appeared and includes your reading time — it can only overstate.');
          const spike = window(qEnd, qEnd + 3000).pitch_p95_hz;
          const base = pre?.pitch_median_hz;
          const answer = words.filter(w => w.at >= qEnd && w.at < qEnd + ANSWER_S * 1000 + ASR_LAG_MS);
          const text = answer.map(w => w.text).join(' ').trim();
          let bridge = null;
          if (text) {
            const hit = answer.find(w => countPhrases(w.text, prompts.bridges) > 0);
            if (hit) bridge = (hit.at - qEnd) / 1000;
            else notes.push('No bridge phrase was heard ("What is critical here is…", "The broader priority is…").');
          } else notes.push('No words were recognised in your answer.');
          if (!finite(base)) notes.push('The baseline had no voiced pitch to compare the spike with.');
          return {
            metrics: {
              bridge_latency_s: bridge,
              pitch_spike_ratio: finite(spike) && finite(base) && base > 0 ? spike / base - 1 : null,
              negative_word_echoes: text ? negativeEchoes(text, q.loaded) : null,
            },
            notes,
          };
        },
      };
    }

    case '5.3': {
      return {
        seconds: CUE_AT_S + 10 + AFTER_CUE_S,
        async script(ctx) {
          ctx.show('Present your three modules. Open high, ground it, open the close. A cue will come.', { big: true });
          await ctx.wait(CUE_AT_S * 1000);
          ctx.show(prompts.accordion_cue, { big: true });
          const shownAt = ctx.now();
          const heard = await ctx.say(prompts.accordion_cue);
          ctx.events.cueEnd = heard ? ctx.now() : shownAt;
          ctx.events.cueHeard = heard;
          await ctx.wait(Math.max(0, AFTER_CUE_S * 1000 - (ctx.now() - ctx.events.cueEnd)));
          ctx.end();
        },
        measure({ window, events }) {
          if (!finite(events.cueEnd)) return { metrics: {}, notes: ['The cue never played, so nothing was measured.'] };
          const whole = window(0, Infinity);
          const endS = whole.last_speech_s;
          if (!finite(endS)) return { metrics: {}, notes: ['No speech was heard.'] };
          const endMs = endS * 1000;
          const first = window(0, 60000).voiced_energy_mean;
          const last = window(Math.max(0, endMs - 60000), endMs + 1).voiced_energy_mean;
          return {
            metrics: {
              vocal_energy_decay: finite(first) && finite(last) && first > 0 ? 1 - last / first : null,
              conclusion_timing_error_s: Math.abs(endMs - (events.cueEnd + 60000)) / 1000,
            },
            notes: [`You finished ${((endMs - events.cueEnd) / 1000).toFixed(0)} s after the cue; the target was 60.`],
          };
        },
      };
    }

    default:
      return null;
  }
}

/**
 * The vector a session is judged on: the after-take, plus what only the drill
 * phase or a comparison with the baseline can show. The before/after PAIR the
 * learning model sees is unchanged — baseline and after-take, like for like.
 */
export function judgedVector(drill, { pre, post, drillMetrics = {} }) {
  const v = { ...(post || {}) };
  if ('pitch_baseline_shift' in (drill.graduation || {})) {
    v.pitch_baseline_shift = finite(post?.pitch_median_st) && finite(pre?.pitch_median_st)
      ? post.pitch_median_st - pre.pitch_median_st : null;
  }
  for (const [k, x] of Object.entries(drillMetrics)) v[k] = x;
  return v;
}
