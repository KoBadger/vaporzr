/**
 * One group call, one stream. The WebRTC/media side is ntgcalls; Telegram's
 * signalling side is teleproto (the maintained GramJS fork) logged in as a real
 * user account. Flow: ntg.create -> phone.joinGroupCall -> ntg.connect ->
 * ntg.set_audio_source. See apps/telegram-voice/README.md.
 */
import BigInteger from 'big-integer';
import { Api, type TelegramClient } from 'teleproto';
import { NtgCalls } from '@arnabxd/ntgcalls-napi';
import { buildFfmpegCommand } from './ffmpeg.js';
import type { StreamInfo } from './vaporzr.js';

type TgLong = ReturnType<typeof BigInteger>;

interface GroupCallRef {
  id: TgLong;
  accessHash: TgLong;
}

/** Telegram hides the join answer inside the returned Updates from some layers. */
export function extractJoinAnswer(updates: unknown): string {
  const list = (updates as { updates?: unknown[] } | null)?.updates ?? [];
  for (const update of list) {
    const call = (update as { call?: { params?: { data?: string } } })?.call;
    if (call?.params?.data) return call.params.data;
    const params = (update as { params?: { data?: string } })?.params;
    if (params?.data && params.data.includes('ufrag')) return params.data;
  }
  const direct = (updates as { params?: { data?: string } } | null)?.params?.data;
  if (direct) return direct;
  const kinds = list.map((u) => (u as { _?: string })?._ ?? '?').join(', ');
  throw new Error(`No join answer in Telegram's response (updates: ${kinds || 'none'})`);
}

export class VoiceBridge {
  private callRef: GroupCallRef | null = null;
  private connected = false;
  onStreamEnd: (() => void) | null = null;

  constructor(
    private readonly client: TelegramClient,
    private readonly ntg: NtgCalls,
    private readonly chatId: bigint,
    private readonly ffmpegPath: string,
  ) {
    this.ntg.on('stream-end', (id: bigint | number, streamType: number) => {
      if (BigInt(id) !== this.chatId || streamType !== 0) return;
      this.onStreamEnd?.();
    });
  }

  get active(): boolean {
    return this.connected;
  }

  /** Join the group's active voice chat with a fresh WebRTC offer. */
  async join(): Promise<void> {
    if (this.connected) return;
    const full = await this.client.api.channels.getFullChannel({ channel: this.chatId });
    const call = (full as { fullChat?: { call?: GroupCallRef } }).fullChat?.call;
    if (!call) {
      throw new Error(`No active voice chat in ${this.chatId} — start one in Telegram first.`);
    }
    this.callRef = {
      id: BigInteger(String(call.id)),
      accessHash: BigInteger(String(call.accessHash)),
    };

    const offer = await this.ntg.create(this.chatId);
    const result = await this.client.invoke(
      new Api.phone.JoinGroupCall({
        call: new Api.InputGroupCall({ id: this.callRef.id, accessHash: this.callRef.accessHash }),
        params: new Api.DataJSON({ data: offer }),
        joinAs: 'me',
        muted: false,
        videoStopped: true,
      }),
    );
    const answer = extractJoinAnswer(result);
    await this.ntg.connect(this.chatId, answer, false);
    this.connected = true;
  }

  /** Play or hot-swap the current Vaporzr track into the call. */
  async play(track: StreamInfo): Promise<void> {
    if (!this.connected) await this.join();
    const command = buildFfmpegCommand(this.ffmpegPath, track.streamUrl, track.positionMs);
    await this.ntg.set_audio_source(this.chatId, command);
  }

  /** Stop media and leave the call; safe to call repeatedly. */
  async stop(): Promise<void> {
    if (!this.connected) return;
    try {
      await this.ntg.stop(this.chatId);
    } catch {
      /* already stopped */
    }
    if (this.callRef) {
      try {
        await this.client.invoke(new Api.phone.LeaveGroupCall({ call: new Api.InputGroupCall(this.callRef) }));
      } catch {
        /* already left */
      }
    }
    this.connected = false;
    this.callRef = null;
  }
}
