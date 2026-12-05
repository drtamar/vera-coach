# What's missing

Audited against the code on 2026-10-02, not from memory; §1 re-measured on 2026-12-05. Every claim below was
checked by running something; where a count appears, a script produced it.

Ordered by what blocks the most.

---

## 1. Blocking — the artifact frame grants neither camera nor microphone

**Probed on 2026-12-05 in the real artifact viewer, not a local server.** A probe page
published as an artifact reported, from inside the frame:

| Check | Result |
|---|---|
| `permissionsPolicy.allowsFeature('camera')` | `false` |
| `permissionsPolicy.allowsFeature('microphone')` | `false` |
| Console | `Permissions policy violation: microphone is not allowed in this document.` (same for camera) |
| Secure context, `getUserMedia` present | yes, yes — the API exists; the frame refuses it |
| MediaPipe bundle + WASM served from the artifact's own origin | 200 · 0.13 MB, 0.21 MB, 9.0 MB `application/wasm` |
| `FilesetResolver.forVisionTasks('./mp/wasm')` | loads |
| Face / pose models (`.task`) as supporting files | **refused at publish**: a `.task` file is a zip archive, and artifacts accept no archive under any content type |

This is not a permission the viewer can grant. Camera and microphone are not among the
capabilities this account can declare for an artifact (the full list: `artifact`, `assets`,
`comments`, `db`, `desktop`, `dictation`, `downloads`, `files`, `mcp`, `room`, `sample`,
`tts`, `user`). The nearest is `dictation`: the platform holds the microphone and hands the
page **words, never sound** — enough for pace, fillers and hedges, never for pitch, energy or
silence. Web Speech recognition needs the microphone too, so it is blocked as well.

What this means for the published studio, which every earlier mic test missed because they
all ran on a local server:

- [x] **It offered 3.1, 3.3 and 3.4 in a frame where they can never be measured**, and told
      viewers to "allow" a microphone the frame forbids. Fixed: the studio reads the frame's
      policy before rendering, offers only the 5 unmeasured drills there, and says why.
      `tests/studio.test.mjs` runs the page under both policies and fails on the old build.
- [x] **Decide where sensing runs.** Decided 2026-12-05: **the split.** The same studio page
      is the **station** wherever the frame allows a microphone (locally with `npm run studio`,
      or GitHub Pages) and the **coach** inside claude.ai. The station measures and gives a
      result code; the coach imports it, records the session and reviews it through the
      subscription. Only numbers cross, plus the words if the speaker ticks a box. See
      `app/coaching/transfer.mjs`.
- [x] **The vision half runs** — on the station, not in the artifact. Models load from their
      own hosts there; a 1.1 phase runs real MediaPipe models on a camera in the browser suite.
- [x] **Station: 16 of 21 drills runnable** (from 8). Coach: the 5 unmeasured run in place, and
      each of the other 11 links to the station and is imported back.
- [x] **The station is online.** Served from the public repo by the githack CDN, pinned to a
      commit: `https://rawcdn.githack.com/drtamar/vera-coach/c3fb330…/studio/index.html`. Checked
      in a browser: station mode, 16 drills, the deep link, real models loading in ~8 s, the
      camera preview. `tests/assets.test.mjs` checks it keeps serving the right content types.
      Turning on Pages here was refused three ways (GitHub API, a `gh-pages` push, a Vercel
      project) — none is open to this session.
- [ ] **The CDN shows a one-click "Open the page" notice** before the station, and is a third
      party. GitHub Pages removes both — Settings → Pages → *Deploy from a branch* → `main` /
      `(root)` — then point `STATION_URL` in `studio/index.html` at it.
- [ ] **The station link is pinned to a commit.** When station code changes, re-pin
      `STATION_URL` and republish the coach.
- [ ] **The 3 camera live cues still never fire** — `lens_contact_lost`, `hands_dropped`,
      `excessive_sway`. Drill phases now use the camera; the Practice take's live-coaching loop
      is still audio-only.

## 2. Metrics nothing computes — 8 of 10 now built

`measurePhase()` returned seven metrics. Ten more appear in graduation predicates and were
never produced, so those drills would fail forever with "not measured".

**This was a live bug until this audit** — those five drills were offered with a Run button.
`runnability()` tested whether a metric was derivable *in principle* rather than whether the
code *actually computes it*. Fixed: it now takes the measured set, and the five drills say
which metric is missing instead of inviting a run that cannot be passed.

- [x] `speech_onset_latency_s`, `restarts` → **1.3 Yap Protocol** runnable
- [x] `word_count_reduction` → **3.2 Pasta-Sauce** runnable, with the three-round structure
- [ ] `scroll_lead_s`, `tempo_variance_wpm` → **4.2 Three-Speed Cadence** still blocked.
      `scroll_lead_s` needs word-level timestamps, which Web Speech does not give. Building
      `tempo_variance_wpm` alone unlocks nothing, so it waits.
- [x] `bridge_latency_s`, `pitch_spike_ratio`, `negative_word_echoes` → **5.1 ABC Bridging** runnable
- [x] `vocal_energy_decay`, `conclusion_timing_error_s` → **5.3 Accordion Energy** runnable
- [x] `pitch_baseline_shift` (not in the original ten) → with the camera, **1.2 Second Circle** runnable

Each is defined in `app/coaching/protocols.mjs`, with the choices the source leaves open
recorded in `docs/PROVENANCE.md`. Every timing that depends on speech recognition is an upper
bound and errs toward failing.

**Still blocked, each by one named metric:** 2.3 (`eye_flash_clean_events`), 4.1
(`transcription_stumbles`), 4.2 (`scroll_lead_s`), 4.3 (`reflection_glance_duration_s`),
5.2 (`recovery_pause_s`, plus disruption injection, §3).

## 3. Unbuilt mechanics the drills depend on

- [ ] **Teleprompter proper** — 30–45 character column, thought-group chunking, `/` and `//`
      pause notation. The studio has a scroller, not this. Required by 4.1, 4.2, 4.3.
- [ ] **Disruption injection** — prompter freeze, nonsense card, hostile audio, sudden time
      cut. Required by 5.2 Blunder Normalization, whose whole point is recovering from one.
- [ ] **The Vault** — drill 0.1 says keep the first recording and compare later. The registry
      says it; nothing in the studio implements it. The before/after it enables is the only
      honest progress measure in the whole curriculum.

## 4. Tools defined but not implemented

5 of 8 have executors. Three are schemas with nothing behind them:

- [ ] `configure_teleprompter` — blocked on §3
- [ ] `inject_live_disruption` — blocked on §3
- [ ] `generate_diagnostic_scorecard` — including the Pasta-Sauce rewrite of a rambling transcript

## 5. Never verified against reality

Built, tested against fakes, never once exercised for real:

- [ ] **No authenticated API request has ever completed.** Generation and research are covered
      against an injected fake for every failure path; no real call has been made.
      `npm run connect -- --verify` is free and settles it in seconds.
- [ ] **`pipeline.mjs` has never seen a real face.** The studio now runs it in drill phases;
      the browser suite loads the real models and processes a browser's synthetic camera, which
      has no face, and checks the page reports that honestly. A real face in front of a real
      lens is still unchecked, and only you can do it.
- [x] **Three measurement bugs found while wiring the camera, each fixed with a failing
      fixture:** `restarts` was hard-coded to 0 (silently passing 1.3's `== 0` bar); blink rate
      and hands-below-frame assumed 33 ms frames (an 80 ms reality reads 18 blinks/min as ~44);
      head tilt was the last frame's, not the typical one.
- [x] **The pose model URL pointed at an object that does not exist** (`NoSuchKey`): the
      camera pipeline would have failed the instant anyone ran it. Fixed, and
      `tests/assets.test.mjs` now fetches every remote asset the pipeline names and fails on
      anything but a real file.
- [ ] **No live cue has ever been triggered by a real voice.** The governor is tested with
      synthetic ticks and the render path is tested directly, but the full
      audio → rolling window → governor → UI path has never run on actual speech.

## 6. Found by auditing this list — things it missed

The first pass was written by the person who built the thing, so it catalogued known gaps and
skipped whole categories. These came out of a second pass.

- [x] ~~**A suspended audio context scored as perfect silence.**~~ Fixed. A context the browser
      had suspended read zero energy forever, which is not an error — it is flawless silence,
      a wrong answer delivered confidently. Now resumed up front, watched for mid-take
      suspension, and a dead phase is declared void and offered again rather than scored.
- [x] ~~**Nothing could be read aloud.**~~ Done. Every explanatory block, drill briefing and
      review now carries a speaker button, using the browser's own speech engine — no API, no
      key, works when model access is declined. Buttons appear only when a voice actually
      exists, because `speechSynthesis` can be present with an empty voice list and every
      button would be dead.
- [ ] **Grok cannot be reached from a published page.** A consumer subscription authenticates
      a person in that vendor's own app; there is no mechanism for a third-party page to act
      as it. The only programmatic route is the xAI API with a key, which is a different
      product and was explicitly ruled out. What *is* portable — the personality and the
      voice — is built. If the provider itself matters, it needs a backend you host.
- [ ] **The transcript path is Chromium-only.** Web Speech runs in Chrome and Edge. In Safari
      or Firefox there is no transcript, so `wpm`, `filler_density` and `hedge_density` are
      never produced — which silently removes **4 of the 8 runnable drills** (1.3, 3.2, 3.3,
      3.4). Nothing tells the user why. Either detect it and say so, or ship a WASM recogniser.
- [ ] **Accessibility is thin across all three pages.** One `aria-live` in the studio, none in
      the sandbox, no focus management anywhere, no `aria-label` on any control. The on-ramp
      got a focus trap early; nothing since has had the same pass.
- [ ] **A reload mid-session loses the baseline.** The drill record is only written in
      `finishRun()`, so refreshing between the baseline and the drill discards the measurement
      the whole bracketing exists to capture.
- [ ] **Nothing enforces stage order.** `recommend()` prefers low stages and `stageProgress()`
      reports them, but no drill is ever *blocked*. The documents are explicit that behavioural
      change must become habit before the next layer lands. Moot today — no Stage 4–5 drill is
      runnable — and live the moment §2 is done.
- [ ] **No first-run experience.** This was scoped as a product for other people. There is no
      onboarding, no explanation of the bracketing, no account.

**Checked and genuinely fine**, so they are not on the list: the audio loop costs 1.47ms per
frame, 7% of its 20ms tick, so main-thread DSP needs no worklet.

## 7. Product gaps

- [ ] **Nothing survives a cleared cache.** Scripts, drill history, graduation streaks and the
      efficacy model are all `localStorage`. No export, no sync, no account.
- [ ] **The efficacy model is invisible.** It learns which drills move your numbers and nothing
      ever shows you that. The product thesis is evidence over badges; this is the evidence.
- [ ] **The on-ramp is orphaned.** `onramp/index.html` is documented and tested, and nothing
      in the studio links to it — so the Stage 0 entry point for someone at zero is unreachable.
- [ ] **No session history across drills** — per-drill streaks exist; there is no view of
      practice over time.

## 8. Honesty debts, already recorded

In `docs/PROVENANCE.md`, repeated here so they are not lost:

- [ ] **Stage 4–5 coach prompts are authored, not transcribed.** The supplied manual truncates
      mid-Stage 4. Replace them if the full document surfaces.
- [ ] **Gaze is an uncalibrated iris-offset approximation**, not the calibrated 3D vector the
      specification describes. It holds only because the drills fix the lens at eye level.
- [ ] **Three source conflicts were resolved unilaterally** in favour of the operational
      document — hands-below-frame tolerance, the Eye Flash mechanic, the No-Tailgating bar.

## 9. Before anyone else uses it

- [ ] **`allowedDomains` is unset for research.** Right for discovery, wrong for a product.
- [ ] **No consent flow or data statement.** Face landmarking engages biometric handling under
      BIPA and GDPR. On-device processing answers most of it; explicit consent and a plain
      statement are still required.
- [ ] **The artifact is private.** Sharing is a decision, not an oversight — but it is undecided.

---

## Not missing

For contrast, and because it is easy to lose track: the 21-drill registry with provenance and
graduation predicates, the composite scoring engine, the acoustic pipeline verified against
synthesized ground truth, the three-tier learning layer with pruning, the cue governor, the
bracketed drill session with real graduation streaks, platform and credential selection,
and 473 tests across twelve suites including a privacy invariant that fails the build if any
module combines media access with network egress.
