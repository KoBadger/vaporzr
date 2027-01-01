# Deploying Vaporzr to a cloud host (VPS)

This documents deploying the **bot** to a plain Linux VPS (DigitalOcean,
Hetzner, Vultr, Linode, …) using the included `apps/bot/Dockerfile`.
The control panel + visualizer are kept reachable only to **you** via an SSH
tunnel, so the bot runs independently of your home network.

> **Fast path:** `deploy/vps-setup.sh` is a one-shot provisioning script for a
> fresh Debian 12 / Ubuntu 22.04+ box. `scp` it up with your `.env` (and
> optional `cookies.txt`), run it, done — it performs every step below.

## CI/CD (optional, GitHub Actions)

The repo ships two workflows:

- **`.github/workflows/ci.yml`** — typecheck + unit tests on every push/PR.
- **`.github/workflows/deploy.yml`** — on push to `master` (or a `v*` tag):
  1. builds `librespot` from the pinned official source tag (v0.8.0),
  2. builds `apps/bot/Dockerfile` and pushes to GHCR,
  3. SSHes into the VPS, pulls the image, and recreates the `vaporzr` container.

The deploy job needs three **repository secrets** (Settings → Secrets → Actions):

| Secret | Value |
|---|---|
| `VPS_HOST` | your server IP / hostname |
| `VPS_USER` | ssh user (e.g. root) |
| `VPS_SSH_KEY` | private key for that user (set up `authorized_keys` first) |

The `.env` on the VPS stays at `/opt/vaporzr/.env`; the workflow only swaps the
image. Add a `:production` GitHub *environment* if you want an approval gate
before deploys.

**Manual redeploys** (`bash /opt/vps-redeploy.sh`) run outside GitHub Actions,
so they have no CI token. For a **private** GHCR package, add a Personal Access
Token with `read:packages` to `/opt/vaporzr/.env`:
```env
GHCR_TOKEN=ghp_...
GHCR_USER=<your-github-username>   # optional; defaults to "github"
```
Without it the pull is denied and the script falls back to the image already on
the box — harmless, but you won't pick up newer builds. An exported
`GHCR_TOKEN` in the shell takes precedence over the file.

## Quick provider pick

For a personal bot, the cheapest reliable option is **Hetzner Cloud CX11**
(1 vCPU, 2 GB RAM, ~€3.79/mo). The bot is light; even 1 GB is enough for a
few guilds, but 2 GB gives headroom for yt-dlp spikes. Alternatives:

- **Vultr Cloud Compute 1 GB** — $5/mo, simple UI.
- **DigitalOcean Basic Droplet 1 GB** — $6/mo.
- **Oracle Cloud Free Tier ARM** — literally $0, but setup is more involved
  and networking can be flaky.

## What "not relying on my home network" actually means

- The **bot process** (Discord gateway, voice, streaming, HTTP server) runs on
  the VPS. Nothing routes through your PC or LAN.
- **Playback** uses **native Spotify via a bundled `librespot` device** by
  default (`SPOTIFY_PREFER_YOUTUBE=0`, `LIBRESPOT_PATH=/usr/local/bin/librespot`
  in the Dockerfile). YouTube/yt-dlp + ffmpeg remains the fallback for
  non-Spotify sources (SoundCloud, Apple Music links, raw YouTube URLs).
- The only thing still tied to *you* is Discord credentials + optional Spotify
  OAuth, which are plain env values — not your network.

## 1. Prereqs on the VPS

- Docker + Docker Compose (or plain `docker run`).
- Node 20 is not needed on the host — the image carries it.

## 2. Build the image

From the repo root:

```bash
docker build -f apps/bot/Dockerfile -t vaporzr-bot .
```

## 3. Env file

Create `apps/bot/.env` **on the host** with the bot's secrets. Secrets stay out
of the image (passed via `--env-file`). Minimum:

```env
DISCORD_TOKEN=<bot token>
OWNER_ID=<discord user id>

# Optional: full-length public playlist resolution (no OAuth, no Premium).
# SPOTIFY_SP_DC=<sp_dc cookie from open.spotify.com>
```

The container already sets these cloud-appropriate defaults (see Dockerfile):

- `BIND_ADDRESS=127.0.0.1` — control server is NOT exposed to the internet.
- `LIBRESPOT_PATH=/usr/local/bin/librespot` — native Spotify device; the binary
  is baked into the image (librespot's OAuth credentials must live in the data
  volume — see "Enabling librespot" below, then authorize once).
- `YT_DLP_PATH=/usr/local/bin/yt-dlp`, `FFMPEG_PATH=/usr/bin/ffmpeg`, and
  `python3` are installed in the runtime stage.
- `PLAYER_DIR=/dev/null`, `ELECTRON_PATH=/bin/true` — desktop overlay stubs.
- `SPOTIFY_PREFER_YOUTUBE=0` — Spotify tracks stream natively via librespot.

`SPOTIFY_PREFER_YOUTUBE=0` + `SPOTIFY_USE_ANONYMOUS=1` (default) means no user
has to link an account for Spotify playback. Set a `SHARE_KEY` if you ever
expose the panel.

## YouTube cookies (strongly recommended)

Datacenter IPs get throttled / 403'd by YouTube much more aggressively than a
home connection, which causes tracks to stop mid-way. Pass a Netscape-format
`cookies.txt`:

1. Install a browser extension like **"Get cookies.txt LOCALLY"**.
2. While logged into YouTube, export cookies for `youtube.com` to `cookies.txt`.
3. Upload it to the VPS, e.g. `/opt/vaporzr/cookies.txt`.
4. Add to `apps/bot/.env`:

```env
YOUTUBE_COOKIES_PATH=/app/data/cookies.txt
```

5. Mount the file into the container (read-only):

```bash
-v /opt/vaporzr/cookies.txt:/app/data/cookies.txt:ro
```

## Native Spotify (go-librespot)

> **Status: experimental / intermittent.** Native playback works, but
> go-librespot occasionally loads a track without the bot receiving any PCM (the
> now-playing shows `PAUSED 0:00` and the queue then advances). The default here
> is therefore **`SPOTIFY_PREFER_YOUTUBE=1`** — Spotify tracks play via YouTube,
> which is reliable. Only set `=0` if you're willing to chase that capture stall.

`SPOTIFY_PREFER_YOUTUBE=0` routes Spotify tracks through the bundled
**go-librespot** (`SPOTIFY_BACKEND=soloist`, pinned in `apps/bot/Dockerfile`).
It logs in with the remote **device-code** flow (`spotify.com/pair?code=…`), so it
pairs from a datacenter with no local-network discovery. State lives in the data
volume (`go-librespot/state.json`); the managed config is rewritten on every boot.

Audio capture: go-librespot writes decoded PCM to a **named pipe** (FIFO) via its
`pipe` backend (`audio_backend: pipe`, `audio_output_pipe: …/go-librespot/audio.fifo`)
and the bot reads it with `fs.read`, **pacing to 1× realtime** — the pipe output is
otherwise unpaced (~30×), which would race the bot's position model. We deliberately
avoid go-librespot's PulseAudio backend: its client deadlocks in
`PlaybackStream.Start` on the 2nd stream (i.e. on track switch).

Notes:
- All guilds share this one device; rename it with `/device select <name>`.
- Debug: `/health` → `librespot`, plus `/app/data/go-librespot/stderr.log`.
- Quick fallback if native playback misbehaves: set `SPOTIFY_PREFER_YOUTUBE=1`
  and redeploy (plays Spotify tracks via YouTube).

## 4. Run

```bash
# create the data volume and (optionally) place cookies.txt next to it
docker volume create vaporzr-data

# run with SSH-tunnel posture (control server on loopback only)
docker run -d --name vaporzr \
  --restart unless-stopped \
  --env-file apps/bot/.env \
  -e BIND_ADDRESS=127.0.0.1 \
  -v vaporzr-data:/app/data \
  -v /opt/vaporzr/cookies.txt:/app/data/cookies.txt:ro \
  ghcr.io/kobadger/vaporzr/vaporzr-bot:latest
```

> Do NOT publish `-p 4876:4876`. The control server + WS bridge have **no
> auth** unless `SHARE_KEY` is set; keep them on the loopback interface.

## 5. Open the panel / visualizer (SSH tunnel)

From your machine (not the VPS):

```bash
ssh -N -L 4876:127.0.0.1:4876 user@your-vps
```

Then browse to:

- Panel: `http://127.0.0.1:4876/panel`
- Visualizer: `http://127.0.0.1:4876/viz`

Keep the tunnel open while you use them. Discord button links that point at
`PUBLIC_HOST` won't resolve externally in tunnel-only mode; commands via
Discord always work since they go through the bot's Discord gateway.

## If you DO want it reachable from the internet

1. Set `BIND_ADDRESS=0.0.0.0`.
2. **Required:** set `SHARE_KEY` — `/panel`, `/viz`, and the WS bridge are
   otherwise completely unauthenticated on a public interface.
3. Open only the ports you need; put it behind HTTPS (reverse proxy / tunnel)
   rather than raw TCP.
4. Share access with `V@key give`; revoke with `V@key rotate` (owner-only).

## Verifying the deploy works

```bash
docker logs vaporzr          # look for "control server on http://127.0.0.1:4876"
curl -s http://127.0.0.1:4876/health   # on the VPS itself
```

`/health` returns JSON with `ok: true`, uptime, guild/session counts, plus
`librespot`, `spotifyApi`, `poToken`, `youtube` (`ok` | `auth` | `down`), and
`cookiesAgeDays`.

## Runbook — common fixes

All settings live in `/opt/vaporzr/.env`. **Docker bakes env vars and file mounts
at container-create time, so `docker restart` does NOT apply changes** — always
recreate with the redeploy script (pull → smoke-test → recreate → health-check):

```bash
# edit /opt/vaporzr/.env, then:
ssh root@<vps> "bash /opt/vps-redeploy.sh"
```

| Symptom | Fix |
|---|---|
| `/health` → `youtube: "auth"`, or tracks fail with "needs fresh cookies" | Refresh cookies (below). The bot also DMs the owner when this flips. |
| `cookiesAgeDays` climbing past ~21 | Refresh cookies before they expire (a startup warning fires too). |
| `/health` → `youtube: "down"` | Network/proxy problem. If a proxy is set it must be **sticky** (same exit IP). |
| Spotify device churn / "no Spotify device" | Check `/health` → `librespot` and `/app/data/go-librespot/stderr.log`. Quick fallback: set `SPOTIFY_PREFER_YOUTUBE=1` and redeploy. |
| Bad deploy | Run the previous image (last 6 are kept): `docker run -d --name vaporzr --restart unless-stopped --network host --env-file /opt/vaporzr/.env -e BIND_ADDRESS=127.0.0.1 -v vaporzr-data:/app/data ghcr.io/kobadger/vaporzr/vaporzr-bot:<prev-sha>` |

### Refresh YouTube cookies (they expire every few weeks)
1. Browser extension **"Get cookies.txt LOCALLY"**, logged into YouTube → export `www.youtube.com_cookies.txt`.
2. Overwrite `/opt/vaporzr/cookies.txt` with it.
3. `bash /opt/vps-redeploy.sh` (recreates the container so the new file mounts).

> Deno (the JS runtime yt-dlp needs to solve YouTube's `n`-signature) IS baked
> into the image — no action needed. For local dev, install Deno
> (https://deno.land) so yt-dlp behaves like it does on the VPS.

### PO-token provider (a HOST container — NOT in the image)
yt-dlp needs a PO token to get playable YouTube streams. The bot reaches the
bgutil provider over loopback `:4416` (the bot container runs `--network host`,
so "loopback" there is the host's). It is **not** part of the bot image and
**not** managed by the deploy workflow — it is a separate container created
once, by hand:

```sh
docker run -d --name bgutil-provider --restart unless-stopped --network host \
  brainicism/bgutil-ytdlp-pot-provider:2.0.2
```

Keep its tag in step with the plugin pinned in `apps/bot/Dockerfile`
(`bgutil-ytdlp-pot-provider==2.0.2`). When they drift, every resolve logs:

```
[pot:bgutil:http] The provider plugin and the HTTP server are on different versions
```

It keeps working, but you get no support for anything that then goes wrong. To
bump both: change the pin in the Dockerfile, redeploy, then recreate this
container with the matching tag. Confirm the running version with:

```sh
curl -s http://127.0.0.1:4416/ping      # {"server_uptime":…,"version":"2.0.2"}
```

If this container is absent, `/health` reports `poToken: "down"` and YouTube
extraction degrades — with no obvious cause, because nothing in the image or in
the deploy mentions it. (`--restart unless-stopped` keeps it alive across host
reboots; it is only lost if the host itself is rebuilt.)

### Proxy
YouTube tries its routes in order: **direct first** (cookies + the host PO-token
provider — free, and the normal path for a clean host IP), then `YOUTUBE_PROXY_ALT`
(a free second egress — the intended deployment is a local Cloudflare WARP proxy:
`warp-cli mode proxy` → `YOUTUBE_PROXY_ALT=http://127.0.0.1:40000`), then
`YOUTUBE_PROXY_FALLBACK` (metered residential — reached only when both free routes
fail, so its balance is spent only on a real block). `YOUTUBE_PROXY` is an optional
first hop kept for the old clean-IP bridge; the VPS leaves it unset.

Every route that mints a googlevideo URL must present a **sticky** exit IP (the URLs
are IP-bound), and the stream fetch picks whichever route's egress matches the `ip=`
recorded in the URL — in both address families, because a WARP egress records an
IPv6 `ip=` even when the resolve forced IPv4. The health canary probes each route on
its own (so a failure is attributed to the route that broke), and on an `auth` alert
it rotates the residential session onto a fresh exit and re-probes in 30s.

### Suno (datacenter IP wall)

`suno.com` and its CDN (`cdn1.suno.ai`) **403 datacenter IPs**, so a Suno link on a
VPS fails with `Could not find the track id in that Suno page` even though the page
is fine from a home connection: the page fetch comes back walled (no canonical link
to read the real track UUID from), so resolution never reaches the clip API. Route
just Suno through a non-datacenter egress with `SUNO_PROXY` (format
`http://[user:pass@]host:port`):

- **Cheapest — reuse the WARP proxy** already running for YouTube (the bot is
  `--network host`, so it reaches the host's loopback):
  ```env
  SUNO_PROXY=http://127.0.0.1:40000
  ```
- **Most reliable — a residential proxy** (`SUNO_PROXY=http://user:pass@host:port`),
  if WARP's Cloudflare egress is still walled.

Restricted/private clips additionally need a logged-in `SUNO_COOKIE` (the
`__client`/session pair from `studio.suno.com`); public clips resolve without it.
After editing `/opt/vaporzr/.env`, recreate the container — `docker restart` will
**not** pick up new env (see the runbook above): `bash /opt/vps-redeploy.sh`.

### Optional env knobs

| Env | Effect |
|---|---|
| `SPOTIFY_PREFER_YOUTUBE=1` | Play Spotify requests via YouTube (no Spotify device needed). Default here is `0` (native go-librespot). |
| `GHCR_TOKEN` / `GHCR_USER` | Credentials for manual `vps-redeploy.sh` pulls of a private GHCR image. PAT needs `read:packages`; `GHCR_USER` defaults to `github`. |
| `SPOTIFY_BACKEND` | `soloist` (go-librespot) — the default. |
| `SPOTIFY_ANON_SEARCH=1` | Re-enable the (now dead) quota-free web-player search. Default off — OAuth `/search` is used. |
| `AUDIO_NORM_FILTER` | ffmpeg normalize stage (default `alimiter=limit=0.95`; e.g. `loudnorm=I=-14:TP=-1.5:LRA=14`). |
| `CROSSFADE_OVERLAP=1`, `CROSSFADE_MS` | Enable real crossfade; blend length (default 2000 ms). |
| `KEEP_PAUSED_QUEUE=1` | Keep paused queues across restarts. |
| `STALE_QUEUE_MAX_AGE_DAYS` | Drop persisted queues whose file is older than this many days, even with `KEEP_PAUSED_QUEUE=1`. Default `7`; set `0` to disable. |
| `AUTO_RESUME_PAUSED_QUEUE=1` | Also give kept paused queues one restart-resume attempt (same 15-minute freshness + voice-channel guards as a mid-playback queue). Requires `KEEP_PAUSED_QUEUE=1`; off by default, since a paused queue is usually stale. |
| `DUCKING=1` | Enable auto voice-activity ducking (or use per-guild `/duckmode`). |
| `REQUEST_KEY` | Enables the public `/request?key=…` song-request page. |
| `HEALTHCHECK_PING_URL` | Dead-man's-switch ping every 5 min (healthchecks.io, Uptime Kuma…). |
| `PUSH_CONTACT` | VAPID subject for Web Push (default `mailto:admin@vaporzr.local`). |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | Optional fixed Web Push keys (else generated + persisted in the data volume). |
| `SUNO_PROXY` | HTTP proxy for Suno (`suno.com` page + `cdn1.suno.ai` stream) so a datacenter VPS IP isn't 403'd. Format `http://[user:pass@]host:port`; empty = direct. See "Suno (datacenter IP wall)". |
| `SUNO_COOKIE` | Logged-in `studio.suno.com` session cookie; required only for restricted/private clips (public clips resolve without it). Sent to the clip API only, never the CDN. |

**Web Push:** open the panel and click the 🔔 button to subscribe. `/health` shows
a `push` subscriber count; the YouTube canary pushes an alert (expired cookies /
outage) to subscribed browsers in addition to the Discord DM.

## Telegram front ends

Two independent, opt-in processes can attach to the bot; neither is started by
the deploy workflow.

- **Control bot** (`@vaporzr/telegram`) — commands and the now-playing card.
  See `apps/telegram/README.md`. Credentials in `apps/telegram/.env`:
  `TELEGRAM_BOT_TOKEN` (from @BotFather) and `VAPORZR_KEY` (the bot's
  `SHARE_KEY`/`MASTER_PASSWORD`). Started with the `telegram` compose profile or
  a separate `docker run` container.
- **Voice userbot** (`@vaporzr/telegram-voice`) — mirrors the current track into
  a **Telegram group voice call** using a **real user account**, not a bot.
  This carries account-safety risk; read `apps/telegram-voice/README.md` first.
  It needs `TELEGRAM_API_ID`/`TELEGRAM_API_HASH` (my.telegram.org), a session
  string from `npm run session -w @vaporzr/telegram-voice`, the target
  `TELEGRAM_VOICE_CHAT_ID`, and `VAPORZR_KEY`. The bot exposes the current
  stream only through the control-key-gated `/api/stream` endpoint.
### Suno cookie expiry check

An expired `SUNO_COOKIE` makes Suno answer the page fetch with no canonical
track link, so `V@p <suno link>` fails with *"Could not find the track id in
that Suno page"* even though the song exists. Public clips need **no** cookie.
Check the configured cookie (warn threshold defaults to 7 days):
```sh
node deploy/check-suno-cookie.mjs --env-file /opt/vaporzr/.env
```
Exit codes: `0` healthy (or no cookie), `1` expiring soon, `2` expired/malformed.
To comment out an expired cookie automatically, add `--auto-disable /opt/vaporzr/.env`,
then recreate the container with `bash /opt/vps-redeploy.sh`.

## Data

`/app/data` (linked token store, DJ settings, theme, uploads) is a named volume
`vaporzr-data`. Back it up if you link an OAuth account.

## Lavalink (optional future path — NOT integrated)

The current pipeline (yt-dlp + ffmpeg + `@discordjs/voice` + cookies) is the
"anti-Lavalink" architecture used by projects like Streamify, and it is the
primary audio engine. Jockie Music and Luna both run on Lavalink, so it's a
proven fallback *direction* if raw yt-dlp reliability ever degrades badly.

Key architectural constraint: Lavalink cannot be used as a half-measure
resolver. It owns the Discord voice WebSocket for any track it plays — the bot
must forward `voice_state_update`/`voice_server_update` events to it and
receive its events back. That means the smallest useful integration is a
**feature-flagged per-guild Lavalink mode** (env: `LAVALINK_URL`,
`LAVALINK_PASSWORD`), where a guild's audio routes through Lavalink when
enabled and through the native pipeline otherwise.

If/when built, run it beside the bot on the same VPS:

```bash
docker run -d --name lavalink --restart unless-stopped \
  -p 127.0.0.1:2333:2333 \
  -v /opt/vaporzr/lavalink.yml:/opt/Lavalink/application.yml \
  ghcr.io/lavalink-devs/lavalink:4
```

Keep it loopback-bound like the control server. Until the client integration
exists, do not run it — an idle Lavalink adds nothing.
