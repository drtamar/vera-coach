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
