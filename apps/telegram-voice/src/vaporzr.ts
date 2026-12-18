/** Minimal client for the bot's control-only /api/stream endpoint. */
export interface StreamInfo {
  uri: string;
  name: string;
  streamUrl: string;
  positionMs: number;
}

export class VaporzrStreamClient {
  constructor(
    private readonly baseUrl: string,
    private readonly key: string,
  ) {}

  private url(path: string): string {
    const sep = path.includes('?') ? '&' : '?';
    return `${this.baseUrl}${path}${sep}key=${encodeURIComponent(this.key)}`;
  }

  /** The current playable track, or null when the queue is idle/unresolvable. */
  async current(): Promise<StreamInfo | null> {
    const res = await fetch(this.url('/api/stream'), { signal: AbortSignal.timeout(8000) });
    if (res.status === 401 || res.status === 403) {
      throw new Error('VAPORZR_KEY was rejected — use the bot SHARE_KEY or MASTER_PASSWORD.');
    }
    if (!res.ok) throw new Error(`Vaporzr /api/stream returned HTTP ${res.status}`);
    const body = (await res.json()) as Partial<StreamInfo>;
    if (!body?.streamUrl) return null;
    return {
      uri: String(body.uri ?? ''),
      name: String(body.name ?? 'Unknown'),
      streamUrl: body.streamUrl,
      positionMs: Number(body.positionMs ?? 0),
    };
  }
}
