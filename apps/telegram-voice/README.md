# @vaporzr/telegram-voice (opt-in, experimental)

Plays the track the Discord bot is currently playing **into a Telegram group voice chat**, so people in that Telegram call can hear it. The existing `@vaporzr/telegram` bot stays exactly as it is (commands + now-playing card); this is a **separate, opt-in userbot** using a real Telegram user account.

> **Read this first.** A userbot is a program logged into a real user account. Telegram puts accounts using unofficial clients under observation, and a banned account is a banned account. Never use your primary account. Use a dedicated throwaway account you can afford to lose, let it look normally used for a day or two, keep it on a stable IP, and never use it for bulk actions or unsolicited messages. Some voice-chat streaming may require Telegram Premium depending on the chat. No guarantees — this is unsupported by Telegram and untested against your specific group.

## How it works

```
Discord bot (one queue, one stream URL)
        │  /api/stream?key=<control key>
        ▼
telegram-voice ── polls ──▶ current track + playable URL
        │
        ├─ teleproto (user session): phone.joinGroupCall with an SDP offer
        └─ ntgcalls (WebRTC/Opus): ffmpeg reads the URL -> 48 kHz PCM -> group call
```

Both rooms hear the same source. Restarting this process does not touch the Discord bot, its queue, or the Bot API front end.

## 1. Get `api_id` and `api_hash` (from your own Telegram account)

1. Log in at <https://my.telegram.org> with the **phone number of the spare account**.
2. Open **API Development tools**.
3. Create an app: any short title, `Platform` = Desktop, other fields can be blank.
4. Copy the **App `api_id`** (a number) and **App `api_hash`** (a long hex string).

These identify your app, not your bot. Keep them secret.

## 2. Use a dedicated user account

- A separate phone number/SIM is strongly recommended. Do **not** log this in on your personal account.
- Add that account to the target Telegram group normally, and let it sit for a while so it does not look freshly automated.
- In the group, either start a voice chat yourself or give the account rights to start one. The userbot joins an **active** voice chat; it does not create one for you.

## 3. Generate a session string (one time)

On a machine where you can receive the Telegram login code:

```powershell
$env:TELEGRAM_API_ID = "12345"
$env:TELEGRAM_API_HASH = "abcdef..."
npm run session -w @vaporzr/telegram-voice
```

Answer the prompts: phone number with country code, the login code (it may arrive as an in-app code on your other Telegram devices), and the 2FA password if the account has one. The tool prints:

```
TELEGRAM_SESSION_STRING=<a long string>
```

Copy that whole value into your env file. It is a credential — treat it like a password.

## 4. Configure

Create `/opt/vaporzr/telegram-voice.env` (or `apps/telegram-voice/.env` locally):

```env
TELEGRAM_API_ID=12345
TELEGRAM_API_HASH=abcdef...
TELEGRAM_SESSION_STRING=<from step 3>
TELEGRAM_VOICE_CHAT_ID=-1001234567890
VAPORZR_URL=http://127.0.0.1:4876
VAPORZR_KEY=<the bot's SHARE_KEY or MASTER_PASSWORD>
FFMPEG_PATH=ffmpeg
TELEGRAM_VOICE_POLL_MS=5000
```

`TELEGRAM_VOICE_CHAT_ID` is the **supergroup id** (negative, starts with `-100`). Send `/id` with the existing Telegram bot in that group to learn it.

## 5. Run

Locally:
```sh
npm run start -w @vaporzr/telegram-voice
```

On the VPS (third container, only started by you):
```sh
docker run -d --name vaporzr-telegram-voice --restart unless-stopped --network host \
  --env-file /opt/vaporzr/telegram-voice.env \
  ghcr.io/kobadger/vaporzr/vaporzr-bot:<sha> tsx apps/telegram-voice/src/main.ts
```

`--network host` lets the default loopback `VAPORZR_URL` reach the bot container. You want to see:
```
[telegram-voice] user @youraccount (id …) → chat -1001234567890
[telegram-voice] playing "Turn It Into Motion" in -1001234567890
```

## 6. Staying out of trouble

- Never use this account for anything else automated. No bulk messaging, no joining dozens of groups.
- Honour `FLOOD_WAIT_*`: this code backs off on repeated failures but does not spam retries.
- Keep the account on a stable IP (the VPS is fine) — jumping exit IPs is a red flag.
- If Telegram asks for a login code again, regenerate the session string with step 3.

## Limitations

- **Audio only, one group.** No video, no receiving other participants' audio.
- It mirrors whatever Vaporzr is playing; it has no separate queue and no `/play` command of its own (use the existing Telegram bot or Discord for that).
- Requires `/api/stream` on the bot, guarded by the control key (`VAPORZR_KEY`). Do not expose that key publicly.
- The live WebRTC path has not been validated against a real Telegram group from this repository — it follows the documented ntgcalls flow and a working open-source reference, but expect to debug the first join against your account/chat.
- If a group requires Premium to stream, this will fail until the account has Premium.

## Tests

```sh
npm test -w @vaporzr/telegram-voice
```
