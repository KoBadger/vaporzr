import { afterEach, describe, expect, it } from 'vitest';
import { config } from '@vaporzr/core/config';
import { resetYoutubeRouteMemory, resolveYoutubeVideo, setYtDlpRunnerForTests } from '@vaporzr/core/youtube';

const WALL = "ERROR: [youtube] abc: Sign in to confirm you're not a bot";
const OK_OUT = 'vid12345\tTest Song\t180\thttps://thumb.example/x.jpg\tTest Channel\nhttps://stream.example/audio';

describe('YouTube route racing and last-route memory', () => {
  const original = {
    alt: config.youtubeProxyAlt,
    fallback: config.youtubeProxyFallback,
    primary: config.youtubeProxy,
  };

  afterEach(() => {
    config.youtubeProxy = original.primary;
    config.youtubeProxyAlt = original.alt;
    config.youtubeProxyFallback = original.fallback;
    setYtDlpRunnerForTests(null);
    resetYoutubeRouteMemory();
  });

  it('hedges direct → alt → fallback, cancels losers, and remembers the winning route', async () => {
    config.youtubeProxy = '';
    config.youtubeProxyAlt = 'http://127.0.0.1:41000';
    config.youtubeProxyFallback = 'http://acct__sessid.vzbase:pw@gw.dataimpulse.com:10000';
    const calls: Array<{ proxy: string; at: number }> = [];
    let aborted = 0;
    const t0 = Date.now();
    setYtDlpRunnerForTests((_args, proxy, _skipCookies, _timeout, _withCookies, signal) => {
      calls.push({ proxy, at: Date.now() - t0 });
      if (proxy === config.youtubeProxyFallback) return Promise.resolve(OK_OUT);
      // Direct and alt hang forever until the winner aborts them.
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted++;
          reject(new Error('aborted'));
        });
      });
    });

    const first = await resolveYoutubeVideo('https://www.youtube.com/watch?v=vid12345');
    const elapsed = Date.now() - t0;
    expect(first.videoId).toBe('vid12345');
    // Fallback is the third staggered lane (0ms, 1200ms, 2400ms), not a
    // sequential chain waiting for the hanging direct/alt attempts to time out.
    expect(elapsed).toBeGreaterThanOrEqual(2300);
    expect(elapsed).toBeLessThan(4000);
    expect(calls.map((c) => c.proxy)).toEqual(['', config.youtubeProxyAlt, config.youtubeProxyFallback]);
    expect(aborted).toBe(2);

    // A second resolve starts on the remembered fallback route immediately and
    // never launches the losing routes.
    calls.length = 0;
    const t1 = Date.now();
    await resolveYoutubeVideo('https://www.youtube.com/watch?v=vid12345');
    expect(Date.now() - t1).toBeLessThan(500);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.proxy).toBe(config.youtubeProxyFallback);
  }, 10_000);

  it('still fails over if the remembered route starts walling', async () => {
    config.youtubeProxy = '';
    config.youtubeProxyAlt = 'http://127.0.0.1:41000';
    config.youtubeProxyFallback = 'http://acct__sessid.vzbase:pw@gw.dataimpulse.com:10000';

    // First resolve teaches memory that direct works.
    setYtDlpRunnerForTests((_args, proxy) =>
      proxy === '' ? Promise.resolve(OK_OUT) : Promise.reject(new Error(WALL)),
    );
    await resolveYoutubeVideo('vid12345');

    // Now direct (preferred slot 0) walls; alt (slot 1) should take over at the
    // 1.2s hedge point without waiting for fallback or retries.
    const calls: string[] = [];
    setYtDlpRunnerForTests((_args, proxy) => {
      calls.push(proxy);
      if (proxy === config.youtubeProxyAlt) return Promise.resolve(OK_OUT);
      return Promise.reject(new Error(WALL));
    });
    const t = Date.now();
    await resolveYoutubeVideo('vid12345');
    expect(Date.now() - t).toBeLessThan(3000);
    expect(calls).toContain(config.youtubeProxyAlt);
  }, 10_000);
});
