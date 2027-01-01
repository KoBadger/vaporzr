# Vaporzr bot — headless multi-server hosting. On a VPS the Discord panel +
# commands give every server the full control surface; the Electron overlay /
# player windows stay local on the host machine (owner-gated, so they simply
# error out headlessly if someone triggers them — harmless).
#
# Build:   docker build -f apps/bot/Dockerfile -t vaporzr-bot .
# Run (from the repo root, secrets stay out of the image via --env-file):
#   docker run -d --name vaporzr \
#     --restart unless-stopped \
#     --env-file apps/bot/.env \
#     -v vaporzr-data:/app/data \
#     vaporzr-bot
#
# NOTES
# - The container binds the control server + WS bridge to 0.0.0.0:4876
#   (BIND_ADDRESS default here) so Docker's port mapping can reach it. The
#   port is only ever published to the host's loopback (-p 127.0.0.1:4876:4876),
#   never to the internet. To open the browser panel / visualizer from your
#   machine, SSH-tunnel the port instead:
#       ssh -N -L 4876:127.0.0.1:4876 user@your-vps
#   then browse to http://127.0.0.1:4876/panel. If you DO want it reachable
#   from the internet instead, publish it AND set SHARE_KEY to gate /panel +
#   /viz + the WS bridge (they are unauthenticated otherwise).
# - Spotify linking: with SPOTIFY_PREFER_YOUTUBE=0 (multi-guild mode) and
#   SPOTIFY_USE_ANONYMOUS=1 (default) no account link is required. If you need
#   full-length public playlists, set SPOTIFY_SP_DC in .env. To keep an existing
#   OAuth link, copy apps/bot/data (tokens.json) into the vaporzr-data volume.
# - The bot runs TypeScript directly (tsx), so no compile step is needed.
# - Keep the base image on node:22 unless you have checked that @discordjs/opus
#   ships a prebuilt binding for the new ABI. Newer Node ABIs (24/25/26) have no
#   release asset, the installer falls back to a broken source compile, and
#   voice degrades to opusscript (~64 kbps). Dev machines are covered by the
#   root `postinstall` (scripts/install-opus-prebuild.mjs): it stages the
#   ABI-agnostic N-API redistribution of the Node 22 binding into the folder
#   node-pre-gyp expects. The image stays on node:22, so the shim exits after
#   a quick load check. The boot log and /diag both say which backend is in use.

FROM node:22-trixie-slim AS build

# unzip: ntgcalls-napi's postinstall (telegram-voice workspace) downloads a zip
# prebuild and shells out to unzip; without it npm ci fails the whole image
# build (2026-12-31 deploy failures after #267 landed).
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential python3 python3-pip ca-certificates ffmpeg unzip \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# The preset dir is populated AFTER `npm ci`, which is what installs the two
# browser builds served from it (the player's preset pack and the QR library).
# The curated projectM chunks used to be fetched here — 135 MB across five
# chunks — but the web visualizer now rotates the player's pack, so they were
# dead weight in the image and in every pull.
RUN mkdir -p apps/bot/public/vendor/presets

COPY package.json package-lock.json ./
COPY packages/shared ./packages/shared
COPY packages/core ./packages/core
COPY apps/bot ./apps/bot
COPY apps/player ./apps/player
COPY apps/spicetify ./apps/spicetify
# The Telegram front end is a workspace of the same image: copying it before
# `npm ci` is what lets the lockfile resolve it.
COPY apps/telegram ./apps/telegram
# Opt-in voice userbot (not started by default; see apps/telegram-voice/README.md).
COPY apps/telegram-voice ./apps/telegram-voice
# Root postinstall (scripts/install-opus-prebuild.mjs stages the ABI-agnostic
# Opus prebuild). Without this COPY the postinstall cannot resolve itself and
# `npm ci` fails with MODULE_NOT_FOUND.
COPY scripts ./scripts

RUN npm ci --omit=dev

# npm treats failed optional dependencies as non-fatal: a flaky fetch of a
# platform package (e.g. @snazzah/davey-linux-x64-gnu) leaves node_modules
# without the native binding and the image only fails at startup. Load the
# binding here so a bad install fails the build instead of shipping.
RUN node -e "require('@snazzah/davey')"

# The desktop player's preset pack, served to the web visualizer so both rotate
# the same pool — the player's pack is the one that looks best. butterchurn-presets
# ships a browser-ready UMD build, so it can be served as-is (the vendor route
# gzips it). Copied after npm ci because that is what installs it.
#
# The package also ships Extra / Extra2 (and MD1 / Minimal / NonMinimal), each on
# its own global. Only the base pack used to be copied, which left the visualizer
# rotating ~100 presets while the rest sat unused in the image. The two biggest
# extras are served too and merged into the pool by the visualizer.
RUN cp node_modules/butterchurn-presets/lib/butterchurnPresets.min.js \
       apps/bot/public/vendor/presets/player-pack.min.js \
 && cp node_modules/butterchurn-presets/lib/butterchurnPresetsExtra.min.js \
       apps/bot/public/vendor/presets/extra-pack.min.js \
 && cp node_modules/butterchurn-presets/lib/butterchurnPresetsExtra2.min.js \
       apps/bot/public/vendor/presets/extra2-pack.min.js \
 && node -e "const fs=require('fs');for(const f of ['player-pack','extra-pack','extra2-pack'])console.log(f+' served:', fs.statSync('apps/bot/public/vendor/presets/'+f+'.min.js').size, 'bytes')"

# QR encoder for the jam join link. The web visualizer has no bundler, so it is
# served as the package's UMD build — the same trick as the preset pack above.
RUN cp node_modules/qrcode-generator/dist/qrcode.js apps/bot/public/vendor/qrcode.min.js \
 && node -e "const fs=require('fs');console.log('qrcode served:', fs.statSync('apps/bot/public/vendor/qrcode.min.js').size, 'bytes')"

FROM node:22-trixie-slim AS runtime

ARG GIT_SHA=dev

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates ffmpeg espeak-ng python3 python3-venv curl pulseaudio pulseaudio-utils \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g tsx \
    && python3 -m venv /opt/ytvenv \
    && /opt/ytvenv/bin/pip install --no-cache-dir --upgrade yt-dlp bgutil-ytdlp-pot-provider==2.0.2 \
    && ln -s /opt/ytvenv/bin/yt-dlp /usr/local/bin/yt-dlp \
    && /opt/ytvenv/bin/pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch torchaudio \
    && /opt/ytvenv/bin/pip install --no-cache-dir demucs numpy \
    && ln -s /opt/ytvenv/bin/demucs /usr/local/bin/demucs \
    && curl -fsSL -o /tmp/glr.tar.gz https://github.com/devgianlu/go-librespot/releases/download/v0.10.0/go-librespot_linux_x86_64.tar.gz \
    && tar -xzf /tmp/glr.tar.gz -C /tmp \
    && install -m 755 /tmp/go-librespot /usr/local/bin/go-librespot \
    && rm -f /tmp/glr.tar.gz /tmp/go-librespot

WORKDIR /app

# yt-dlp's EJS needs a JavaScript runtime to solve YouTube's signature/n-sig
# challenges; Deno is its default. Node is NOT accepted as the EJS runtime.
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

COPY --from=build /app ./
COPY librespot /usr/local/bin/librespot

ENV NODE_ENV=production \
    VAPORZR_BUILD=$GIT_SHA \
    TORCH_HOME=/app/data/torch \
    HF_HOME=/app/data/hf \
    SPOTIFY_BACKEND=librespot \
    GO_LIBRESPOT_PATH=/usr/local/bin/go-librespot \
    PORT=4876 \
    BIND_ADDRESS=0.0.0.0 \
    DATA_DIR=/app/data \
    YT_DLP_PATH=/usr/local/bin/yt-dlp \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    LIBRESPOT_PATH=/usr/local/bin/librespot \
    SPOTIFY_PREFER_YOUTUBE=0 \
    PLAYER_DIR=/dev/null \
    ELECTRON_PATH=/bin/true

# Health check: hits the /health endpoint every 30s, fails after 3 retries (90s).
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD node -e "const http=require('http');const p=process.env.PORT||4876;const r=http.get('http://127.0.0.1:'+p+'/health',s=>{let d='';s.on('data',c=>d+=c);s.on('end',()=>process.exit(s.statusCode===200?0:1))});r.on('error',()=>process.exit(1));r.setTimeout(5000,()=>{r.destroy();process.exit(1)})"

VOLUME /app/data

CMD ["tsx", "apps/bot/src/index.ts"]
