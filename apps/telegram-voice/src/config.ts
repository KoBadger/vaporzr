/** Environment for the opt-in Telegram voice userbot. Validated once at boot. */
export interface VoiceConfig {
  apiId: number;
  apiHash: string;
  session: string;
  chatId: bigint;
  vaporzrUrl: string;
  vaporzrKey: string;
  ffmpegPath: string;
  pollMs: number;
}

function str(value: string | undefined): string {
  return (value ?? '').trim();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): VoiceConfig {
  const apiId = Number(str(env.TELEGRAM_API_ID));
  if (!Number.isInteger(apiId) || apiId <= 0) {
    throw new Error('TELEGRAM_API_ID must be a positive integer from https://my.telegram.org.');
  }
  const apiHash = str(env.TELEGRAM_API_HASH);
  if (!apiHash) throw new Error('TELEGRAM_API_HASH is not set (see README).');
  const session = str(env.TELEGRAM_SESSION_STRING);
  if (!session)
    throw new Error('TELEGRAM_SESSION_STRING is not set — run `npm run session -w @vaporzr/telegram-voice`.');

  const rawChat = str(env.TELEGRAM_VOICE_CHAT_ID);
  let chatId: bigint;
  try {
    chatId = BigInt(rawChat);
  } catch {
    throw new Error(`TELEGRAM_VOICE_CHAT_ID must be a numeric chat id (got "${rawChat}").`);
  }

  const vaporzrUrl = str(env.VAPORZR_URL) || 'http://127.0.0.1:4876';
  if (!/^https?:\/\//i.test(vaporzrUrl)) {
    throw new Error(`VAPORZR_URL must start with http:// or https:// (got "${vaporzrUrl}").`);
  }
  const vaporzrKey = str(env.VAPORZR_KEY);
  if (!vaporzrKey) throw new Error('VAPORZR_KEY is not set (use the bot SHARE_KEY or MASTER_PASSWORD).');

  const pollMs = Math.max(1000, Number(env.TELEGRAM_VOICE_POLL_MS) || 5000);
  return {
    apiId,
    apiHash,
    session,
    chatId,
    vaporzrUrl: vaporzrUrl.replace(/\/+$/, ''),
    vaporzrKey,
    ffmpegPath: str(env.FFMPEG_PATH) || 'ffmpeg',
    pollMs,
  };
}
