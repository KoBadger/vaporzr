import { describe, expect, it } from 'vitest';
import { buildFfmpegCommand, shellQuote } from '../ffmpeg.js';
import { extractJoinAnswer } from '../calls.js';

describe('ffmpeg command', () => {
  it('quotes the URL so shell metacharacters cannot escape', () => {
    const cmd = buildFfmpegCommand('ffmpeg', "https://x/a'b; rm -rf /", 2100);
    expect(cmd).toContain('-ss 2');
    expect(cmd).toContain("'https://x/a'\\''b; rm -rf /'");
    expect(cmd).toContain('-f s16le -ar 48000 -ac 1 -');
  });

  it('omits seek for a fresh track', () => {
    expect(buildFfmpegCommand('ffmpeg', 'https://x/a')).not.toContain('-ss');
  });

  it('shellQuote escapes embedded single quotes', () => {
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
  });
});

describe('extractJoinAnswer', () => {
  it('finds the answer nested in an updateGroupCall', () => {
    expect(
      extractJoinAnswer({ updates: [{ _: 'updateGroupCall', call: { params: { data: '{"ufrag":"abc"}' } } }] }),
    ).toBe('{"ufrag":"abc"}');
  });

  it('throws a readable error when Telegram returns no answer', () => {
    expect(() => extractJoinAnswer({ updates: [{ _: 'updateNewMessage' }] })).toThrow(/No join answer/);
  });
});
