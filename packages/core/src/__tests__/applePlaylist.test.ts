import { describe, expect, it } from 'vitest';
import { parseApplePlaylistHtml } from '../apple.js';

describe('parseApplePlaylistHtml', () => {
  it('parses JSON-LD MusicPlaylist tracks in order', () => {
    const json = {
      '@type': 'MusicPlaylist',
      name: 'Test Playlist',
      track: [
        {
          name: 'First Song',
          url: 'https://music.apple.com/us/song/first-song/111',
          duration: 'PT3M20S',
          audio: { thumbnailUrl: 'https://example.test/art.jpg' },
        },
        {
          name: 'Second Song',
          url: 'https://music.apple.com/us/song/second-song/222',
          duration: 'PT4M1S',
        },
      ],
    };
    const html = `<html><script id=schema:music-playlist type="application/ld+json">${JSON.stringify(json)}</script></html>`;
    const out = parseApplePlaylistHtml(html);
    expect(out.map((t) => t.name)).toEqual(['First Song', 'Second Song']);
    expect(out.map((t) => t.id)).toEqual(['111', '222']);
    expect(out[0].durationMs).toBe(200_000);
    expect(out[0].image).toBe('https://example.test/art.jpg');
  });

  it('falls back to music:song meta tags when JSON-LD is missing', () => {
    const html =
      '<meta property="music:song" content="https://music.apple.com/us/song/my-track/333">' +
      '<meta property="music:song" content="https://music.apple.com/us/song/other-one/444">';
    const out = parseApplePlaylistHtml(html);
    expect(out.map((t) => t.id)).toEqual(['333', '444']);
    expect(out[0].name).toBe('my track');
  });
});
