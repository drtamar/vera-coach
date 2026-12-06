# Putting VERA on your own domain

What you get: VERA at `https://your-domain`, signed in with your password, your progress
kept on the server, the camera and microphone working (they need HTTPS — Caddy provides it
automatically). No AI is connected yet; every drill and every measurement works without it.

You need: a server with Docker (any Linux VPS), and a domain you can point at it.

## 1. Point the domain at the server

At your domain registrar or DNS host, add an **A record** for the name you want
(for example `vera.yourdomain.com`) with the server's IP address. If the server has IPv6,
add an **AAAA record** too. Wait until `ping vera.yourdomain.com` answers with that IP.

## 2. Get the code onto the server

```bash
git clone https://github.com/drtamar/vera-coach.git
cd vera-coach/deploy
cp .env.example .env
```

Open `.env` and set `VERA_DOMAIN=vera.yourdomain.com`.

## 3. Make your password

```bash
docker compose run --rm vera node bin/set-password.mjs
```

Type a password of at least 12 characters. Copy the two lines it prints
(`VERA_PASSWORD_HASH=…` and `VERA_SESSION_SECRET=…`) into `.env`. Only a salted hash
of the password is stored, never the password itself.

## 4. Start it

```bash
docker compose up -d --build
```

Open `https://vera.yourdomain.com`. The first visit can take a minute while Caddy gets the
certificate. Sign in, and you're in the studio.

## Connecting an AI (optional)

Measuring, scoring and every drill work with no AI. The coach's script chat and its
reviews need one. In `.env`, choose a provider per job and add its key:

```bash
VERA_AI_DEFAULT=anthropic        # or openai, xai (Grok), gemini, local
ANTHROPIC_API_KEY=...            # the key for whichever you chose
```

You can mix them — `VERA_AI_CHAT=gemini` and `VERA_AI_REVIEW=anthropic`, say — and compare
on real sessions. Add `:model` to pick a model (`VERA_AI_REVIEW=openai:some-model`).

**An open model on your own hardware:** run [Ollama](https://ollama.com) or vLLM, then
`VERA_AI_DEFAULT=local`, `VERA_LOCAL_BASE_URL=http://<host>:11434/v1`, and
`VERA_MODEL_LOCAL=<the model you pulled>`. No per-use fees; the quality is the model's.

**Spending:** AI calls stop for the month at `VERA_MONTHLY_CAP_USD` (default $25). Claude's
prices are built in; for other providers set `VERA_PRICE_<PROVIDER>="input,output"` (USD per
million tokens, from their price page), or their use is counted in tokens only. Restart after
changing `.env`: `docker compose up -d`. The header in the studio shows which AI is connected.

## The live voice coach (optional)

A coach that talks with you out loud: corrections while you practise, a spoken review after
each take. Set `VERA_AI_VOICE=gemini` (hears and sees you), `openai` (hears you, and sees a
picture every few seconds) or `xai` (Grok, voice Ara: hears only), plus that service's key.
Claude has no live voice service.

It stays off until you switch it on in the studio's Practice tab and say yes. While it is on,
your voice (and, with gemini or openai, your camera picture) go to that service; a light shows
it. Switch it off and nothing more is sent. VERA's own measuring always stays on your device.
Use headphones, so the coach's voice doesn't leak into your microphone.

## Updating

```bash
cd vera-coach && git pull && cd deploy && docker compose up -d --build
```

## Backing up

Your progress is one SQLite file in the `vera-data` volume:

```bash
docker compose cp vera:/data/vera.sqlite ./vera-backup.sqlite
```

## If something is wrong

- `docker compose logs vera` — "VERA cannot start" names the missing setting.
- `docker compose logs caddy` — certificate problems are almost always DNS not pointing at
  the server yet, or ports 80/443 closed in the server's firewall.
- Locked out after wrong passwords: wait 10 minutes, or `docker compose restart vera`.
- Forgot the password: run step 3 again and restart.

## Tested

This exact setup was built and run end to end before release: the image built, the password
made through the container, Caddy serving HTTPS (local certificate for `localhost`), HTTP
redirected to HTTPS, sign-in with a `Secure` cookie, progress surviving a restart, the sign-in
throttle holding even with a forged forwarding header, and a browser running a camera drill
under the site's content policy with no violations.
