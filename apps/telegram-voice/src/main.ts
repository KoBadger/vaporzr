/**
 * Boot the opt-in voice userbot. It owns no queue: it polls Vaporzr's
 * /api/stream and mirrors whatever the Discord bot is currently playing into
 * the configured Telegram group call. Restarting this process never affects
 * the music or the front ends.
 */
import { NtgCalls } from '@arnabxd/ntgcalls-napi';
import { TelegramClient } from 'teleproto';
import { StringSession } from 'teleproto/sessions';
import { VoiceBridge } from './calls.js';
import { loadConfig } from './config.js';
import { VaporzrStreamClient } from './vaporzr.js';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const config = loadConfig();
  const client = new TelegramClient(new StringSession(config.session), config.apiId, config.apiHash, {
    connectionRetries: 5,
  });
  await client.connect();
  const me = await client.getMe();
  console.log(`[telegram-voice] user @${me.username ?? '?'} (${me.id}) → chat ${config.chatId}`);

  const ntg = new NtgCalls();
  const stream = new VaporzrStreamClient(config.vaporzrUrl, config.vaporzrKey);
  const bridge = new VoiceBridge(client, ntg, config.chatId, config.ffmpegPath);
  let currentUri = '';
  let ended = false;
  bridge.onStreamEnd = () => {
    ended = true;
  };

  const shutdown = (): void => {
    void bridge.stop().finally(() => {
      void client.destroy().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 5000).unref?.();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  let failures = 0;
  for (;;) {
    try {
      const info = await stream.current();
      if (!info) {
        if (currentUri) {
          await bridge.stop();
          currentUri = '';
          console.log('[telegram-voice] queue idle — left the call');
        }
      } else if (info.uri !== currentUri || ended) {
        await bridge.play(info);
        currentUri = info.uri;
        ended = false;
        failures = 0;
        console.log(`[telegram-voice] playing "${info.name}" in ${config.chatId}`);
      }
    } catch (err) {
      failures += 1;
      console.warn(
        `[telegram-voice] ${err instanceof Error ? err.message : String(err)}` +
          ` (failure ${failures}; retrying in ${config.pollMs}ms)`,
      );
      if (failures >= 5) {
        // A dead session or walled call needs a restart with fresh credentials.
        await bridge.stop().catch(() => {});
        currentUri = '';
        failures = 0;
      }
    }
    await sleep(config.pollMs);
  }
}

main().catch((err: unknown) => {
  console.error(`[telegram-voice] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
