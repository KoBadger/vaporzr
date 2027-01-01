/**
 * One-time login helper: produce a TELEGRAM_SESSION_STRING for the *user*
 * account that will join voice chats. Never a @BotFather bot token.
 *
 *   TELEGRAM_API_ID=12345 TELEGRAM_API_HASH=abc... npm run session -w @vaporzr/telegram-voice
 *
 * The printed string is a credential equivalent to a logged-in session: keep it
 * secret and store it only in the voice userbot's env file.
 */
import { createInterface } from 'node:readline/promises';
import { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';

const apiId = Number(process.env.TELEGRAM_API_ID ?? '');
const apiHash = (process.env.TELEGRAM_API_HASH ?? '').trim();
if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash) {
  console.error('Set TELEGRAM_API_ID and TELEGRAM_API_HASH first (from https://my.telegram.org).');
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 5 });
try {
  await client.start({
    phoneNumber: async () => (await rl.question('Phone number (with country code): ')).trim(),
    phoneCode: async () => (await rl.question('Login code from Telegram: ')).trim(),
    password: async () => (await rl.question('2FA password (Enter if none): ')).trim(),
    emailAddress: async () => (await rl.question('Login email (Enter if none): ')).trim(),
    emailVerification: async () => (await rl.question('Email code (Enter if none): ')).trim(),
    onError: (err: unknown) => console.error('[login]', err),
  });
  const me = await client.getMe();
  console.error(`[session] logged in as @${me.username ?? '?'} (id ${me.id})`);
  console.log(`TELEGRAM_SESSION_STRING=${client.session.save()}`);
} finally {
  rl.close();
  await client.destroy().catch(() => {});
}
