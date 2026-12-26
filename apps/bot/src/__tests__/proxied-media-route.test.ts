import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { config } from '@vaporzr/core/config';
import { downloadToTempFile } from '@vaporzr/core/mediaDownload';

const saved = {
  proxy: config.youtubeProxy,
  alt: config.youtubeProxyAlt,
  fallback: config.youtubeProxyFallback,
};

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

afterEach(() => {
  config.youtubeProxy = saved.proxy;
  config.youtubeProxyAlt = saved.alt;
  config.youtubeProxyFallback = saved.fallback;
});

describe('proxied googlevideo media fetch', () => {
  it('tries the next hop when the first route cannot serve the URL', async () => {
    const deadPort = await closedPort();
    const server = http.createServer((_req, res) => {
      res.writeHead(206, { 'Content-Type': 'audio/webm', 'Content-Length': '5' });
      res.end(Buffer.from('audio'));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const livePort = typeof addr === 'object' && addr ? addr.port : 0;
    config.youtubeProxy = '';
    config.youtubeProxyAlt = `http://127.0.0.1:${deadPort}`;
    config.youtubeProxyFallback = `http://127.0.0.1:${livePort}`;
    try {
      const file = await downloadToTempFile('http://rr1---sn.googlevideo.com/videoplayback?id=test', 1024);
      expect(file).toBeTruthy();
      expect(fs.readFileSync(file!, 'utf8')).toBe('audio');
      fs.rmSync(file!, { force: true });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
