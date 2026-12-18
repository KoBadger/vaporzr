import { describe, expect, it } from 'vitest';
import { streamFailureAdvice } from '../streamNotice.js';

describe('streamFailureAdvice', () => {
  it('gives Suno-specific guidance', () => {
    const advice = streamFailureAdvice('suno');
    expect(advice).toContain('SUNO_COOKIE');
    expect(advice).toContain('SUNO_PROXY');
    expect(advice).not.toContain('cookies.txt');
  });

  it('keeps the YouTube guidance for other sources', () => {
    for (const source of [undefined, 'youtube', 'spotify']) {
      const advice = streamFailureAdvice(source);
      expect(advice).toContain('cookies.txt');
      expect(advice).toContain('/health');
      expect(advice).not.toContain('SUNO_COOKIE');
    }
  });
});
