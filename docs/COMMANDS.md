# Vaporzr — Command Reference

The in-Discord reference is `/help` (or `V@help`) — it opens a tappable
category menu. `V@help <category>` jumps straight to one. This file is the
canonical list for contributors and for sharing.

Every slash command has a `V@` prefix shortcut. Prefix aliases are shown next to
each command.

Legend: `[/cmd]` = slash, `[V@x]` = prefix.

---

## 🎵 Playback

| Slash | Prefix | What it does |
|---|---|---|
| `/play <name\|link>` | `V@p` | Play a song. A **text search opens an interactive picker**; a link plays directly; **attach a file** to play it locally. |
| `/insert <name\|link>` | `V@i` | Queue a track to play **next**. |
| `/yt <link\|search>` | — | Play from YouTube (link or search). |
| `/pause` | `V@pau` | Pause. |
| `/resume` | `V@r` | Resume. |
| `/toggle` | `V@t` | Pause/resume. |
| `/skip` | `V@s` | Skip. Non-DJs (see DJ role) start a **vote-to-skip**. |
| `/nowplaying` | `V@np` | Show the current track. |
| `/volume <0-100>` | `V@v` | Set volume. |
| `/clear` | `V@c`, `V@stop` | Stop and clear the queue. |

## 📜 Queue

| Slash | Prefix | What it does |
|---|---|---|
| `/queue` | `V@q` | Show the queue (paged). |
| `/shuffle` | `V@sh` | Shuffle the queue. |
| `/remove <#>` | `V@rem <#>` | Remove a queued track (autocompletes). |
| — | `V@oops` | Fix your most recent pick — pick another recording, retype it, or confirm it. Works for name searches, playlists, `/similar`, `V@stump <track>` and roulette spins. |
| `/dedupe` | `V@dd` | Remove duplicate upcoming tracks. |
| `/bulk <tracks>` | `V@bulk <a; b; c>` | Queue a list at once (one per line or `;`, max 10). |
| `/skipto` | `V@skipto` | Pick a future queued track to jump to — drops the tracks it skips. Off by default; a mod enables it with `/skiptoggle`. |
| `/skiptoggle <on\|off>` | `V@skiptoggle` | Allow `/skipto` in this server (mod). |

## 🌊 Autoplay

| Slash | Prefix | What it does |
|---|---|---|
| `/autoplay` | `V@autoplay` (`V@ap`) | Show the current mode. |
| `/autoplay mode:off\|basic\|smart` | `V@autoplay off\|basic\|smart` | Set the mode. |
| `/autoplay now:true` | `V@autoplay now` | Queue one more track right now. |
| `/autoplay count:<1-10>` | `V@autoplay count <1-10>` | How many tracks to buffer ahead. |
| `/endwav on\|off\|status` | `V@ew on\|off` | Endless Wave shortcut (on = smart). |

**Modes**
- **off** — stop when the queue ends.
- **basic** — queue one related track (fast, no vibe analysis).
- **smart** — Endless Wave: Spotify recommendations + audio-feature scoring,
  evolving energy/tempo arc, artist cooldowns, remix/cover dedup, Deezer fallback.

## 🔊 Voice

| Slash | Prefix | What it does |
|---|---|---|
| `/join` | `V@j` | Pull Vaporzr into your voice channel. |
| `/leave` | `V@l` | Leave and clear the queue. |
| `/device list` | — | Show the Spotify Connect device status. |
| `/device select <name>` | — | Rename the Spotify Connect device. |

## 💾 Library (playlists)

| Slash | Prefix | What it does |
|---|---|---|
| `/playlist save <name>` | `V@save <name>` | Save the current queue as a playlist. |
| `/playlist load <name>` | `V@load <name>` | Load a saved playlist. |
| `/playlist list` | `V@playlists`, `V@pl` | List saved playlists. |
| `/playlist delete <name>` | `V@del <name>` | Delete a playlist. |

Names autocomplete. Up to 25 playlists/server, 200 tracks each.

## 🎛️ FX & DJ

| Slash | Prefix | What it does |
|---|---|---|
| `/speed <mode>` | `V@speed` | `nightcore`, `slowed`, `normal`. |
| `/bassboost <5\|8\|10>` | `V@bass` | Bass boost in dB. |
| `/norm <on\|off>` | `V@norm` | Loudness match (-14 LUFS). **On by default** so Spotify and YouTube sit at the same level. |
| `/mashup <a> <b>` | `V@mashup <a> \| <b>` | Render a tempo/key-matched blend of two songs (downloadable MP3) + 5 similar tracks. |
| `/mashupgame` | `V@mg` | Game: auto-pick two queued songs, render a stem mashup (2 variants), and post a vote. |
| `/mashups` | `V@mh` | List past mashups + winners. |
| `/sfx <id>` | `V@sfx` | Play a sound effect (autocompletes). |
| `/dj` | `V@dj` | Toggle the soundboard (mod). |
| `/djrole @role` | `V@djrole @role` | Set the DJ role (mod). `off` clears it. |
| `/voteskip on\|off` | `V@vs on\|off` | Require a majority vote to skip (mod). `off` = anyone can skip instantly. |
| `/duck [seconds]` | `V@duck [seconds]` | Manually lower the music so people can talk (default 30s; `cancel` stops it). |
| `/duckmode off\|auto\|hosts` | `V@dmode` | Auto-duck while people talk (mod): `off` (default), `auto` (any speaker), `hosts` (DJ/owner only). |
| `/npchannel` | `V@npc` | Post the live now-playing strip in this channel (mod). `off` disables it. **The bot never posts it anywhere else.** |
| `/ambient on\|off` | `V@ambient` | Play a quiet lo-fi/ambient track when the queue ends (mod). Persisted per guild. Only fires when Endless Wave can't refill the queue. |

Queue-add confirmations ("Added to queue") auto-delete after ~12s so busy
channels don't fill with bot replies.

Members with the **DJ role** (or mod/admin/owner) skip and control playback
instantly; everyone else triggers a majority **vote-to-skip** among the humans
in the bot's voice channel (unless vote-skip was turned off).

## 🎤 Lyrics

| Slash | Prefix | What it does |
|---|---|---|
| `/lyrics [query]` | `V@lyr` | Lyrics for the current or searched song. |
| `/karaoke [song]` | `V@k [song]` | Karaoke night card; with a song, straight into the sing queue. |

**Karaoke night** is one shared night on every surface: join a voice channel and
run `/karaoke` (or press **Start karaoke** / **Add a song** on the card — adding
a song opens the night and joins your channel when needed, and the song queues
even if you typed it from a text channel). Turns load on a deck with the vocal
lane dropped and advance automatically; skipping hands the stage to the next
singer. The stage screen at `/karaoke` (also reachable from the visualizer /
Discord Activity deck strip via **🎤 KARAOKE**), the control panel, and Discord
all read and drive the same queue. Lyric sync is a single shared offset — set it
with Sync −/+ in the panel karaoke card or `[`/`]` on the stage screen — so
every screen shows the same line at the same time. Needs a stem token
(`/stems`) for the instrumental; without one, turns play with vocals in.

## 🦦 Weasel & AI

`V@w` (`V@weasel`, `V@amok`, `V@pauly`) is the 90s MTV VJ: web-grounded chat,
room awareness, AI DJ'ing and voice drops. Reply to any of his messages to talk
to him without the prefix.

| Command | What it does |
|---|---|
| `V@w <message>` / `/weasel <message>` | Chat with The Weasel (room-aware, web-grounded). |
| `V@w play <vibe or request>` | AI Auto-DJ: resolve and queue tracks for any vibe or prompt. |
| `V@w wave <vibe\|arc>` · `arc` · `steer` | Deep-DNA Endless Wave: harmonic set architect (`off` clears). |
| `V@w breakdown [song]` · `lore` · `sample` | Track intelligence: samples, producer lore, sonic DNA, cousin tracks. |
| `V@w roast [@user\|target]` · `rate` | 90s MTV roast. PG-13 ceiling on normal channels; untethered uncensored in NSFW channels (floor: no hate at a protected group, no threats, nothing sexual involving minors). |
| `V@w say [topic]` · `speak` · `mic` | Voice-channel drop in the cloned voice. |
| `V@w vj on\|off` | Auto-VJ: spoken intros and sample notes on track changes (voice is opt-in). |
| `V@w videos on\|off` | Official-video card on track changes (on by default). Only real label/artist uploads, one card at a time. |
| `V@w listen on\|off` | Voice Ears: say "Hey Weasel, play…" in the channel and he answers. |
| `V@w memory` · `remember <fact>` | View or teach the persistent listener/room memory. |
| `/vibe [mood]` · `V@vibe` | Mood / time-of-day / weather auto-DJ. |

The cloned voice is conditioned on `data/pauly-voice-ref.wav` — 10–13 s of
clean, solo speech at 24 kHz mono. It is silence-trimmed and peak-normalised on
load, so a rough recording still works, but room noise and interviewers leak
into the clone: prefer one voice, close-mic, no music. Point
`AMOK_VOICE_REF_PATH` at another file to swap it, or `AMOK_VOICE_REF_RAW=1` to
skip the cleanup. `V@w say` drops the current take on the voice channel.

## 🎨 Visuals

| Slash | Prefix | What it does |
|---|---|---|
| `/panel` | `V@pan` | Post the in-channel control panel. |
| `/viz` | `V@viz` | Open the web visualizer (MilkDrop). |
| `/theme` | `V@th` | Pick a color mood. |
| `/wave` | `V@wave` | Waveform snapshot. |
| `/burst` | `V@burst` | Animated clip of the current audio. |
| `/screensaver` | `V@sc` | Idle screensaver. |
| `/sensitivity <0.5-1.5>` | `V@sens` | Beat reactivity. |

## 🛠️ System

| Slash | Prefix | What it does |
|---|---|---|
| `/diag` | `V@diag` | Diagnostics: gateway ping, DAVE, voice, librespot, sessions. |
| `/stats` | - | Bot statistics. |
| `/privacy` | `V@privacy` | What the bot stores per server, and how to have it removed. |
| `/servers` | `V@servers` | Operator only: every server that has added the bot, with owner and join date. |
| `/sleep <30m\|1h>` | `V@sleep` | Sleep timer. |
| `/help` | `V@help` | This menu. |
| `/invite` | `V@invite` | Add Vaporzr to a server. |
| `/key rotate` | `V@key` | Web access links (admin). |
| `/perms` | — | Command levels & roles (admin, autocompletes). |
| `/cookie-refresh` | — | Re-export YouTube cookies (admin). |
| `/player` | `V@player` | Desktop player window (admin). |

---

## Supported play sources

Paste a link with `/play` or `V@p` — sources are auto-detected. Plain text
searches Spotify first, then falls back to YouTube.

| Source | Links / forms | Notes |
|---|---|---|
| **Spotify** | `open.spotify.com` / `play.spotify.com` / `embed.spotify.com`, `spotify:` URIs; free-text search | track, album, playlist, artist; streams via YouTube match |
| **YouTube** | `youtube.com/watch`, `youtu.be`, `/shorts`, `/embed`, `/live`, playlists (`?list=`) | full stream resolution |
| **YouTube Music** | `music.youtube.com/watch`, `music.youtube.com/playlist` | treated as YouTube |
| **SoundCloud** | `soundcloud.com`, `snd.sc`, `on.soundcloud.com`, `/sets/` | DRM tracks fall back to a YouTube match |
| **Apple Music** | `music.apple.com`, `geo.music.apple.com`, `itunes.apple.com` | song, album, playlist; streams via YouTube match |
| **Suno** | `suno.com/song|s|embed|clip|playlist`, `cdn1.suno.ai`, or a bare song UUID | direct CDN mp3 |
| **Bandcamp, Deezer, Tidal, Mixcloud, Audiomack, Jamendo, Qobuz** | any track URL | resolved with yt-dlp |
| **Direct media** | `.mp3 .flac .ogg .opus .m4a .aac .webm .mp4 .mkv .m3u8 …` | streamed directly (HLS supported) |
| **Local files** | attach a file to `V@p` / `/play` | stored under `data/uploads`, played via ffmpeg (any audio/video format) |

> If a source fails, check `/diag` and the bot logs — yt-dlp cookies/proxy
> settings (`apps/bot/.env`) affect YouTube and the yt-dlp-backed sources.
