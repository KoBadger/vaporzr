import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';

const base = {
  TELEGRAM_API_ID: '12345',
  TELEGRAM_API_HASH: 'abc123',
  TELEGRAM_SESSION_STRING: 'session-string',
  TELEGRAM_VOICE_CHAT_ID: '-1001234567890',
  VAPORZR_KEY: 'key',
};

describe('telegram-voice config', () => {
  it('parses a valid environment', () => {
    const c = loadConfig(base);
    expect(c.apiId).toBe(12345);
    expect(c.chatId).toBe(-1001234567890n);
    expect(c.vaporzrUrl).toBe('http://127.0.0.1:4876');
    expect(c.pollMs).toBe(5000);
  });

  it('rejects a missing session string with an actionable message', () => {
    expect(() => loadConfig({ ...base, TELEGRAM_SESSION_STRING: '' })).toThrow(/npm run session/);
  });

  it('rejects a non-numeric chat id and a bad VAPORZR_URL', () => {
    expect(() => loadConfig({ ...base, TELEGRAM_VOICE_CHAT_ID: 'group' })).toThrow(/numeric chat id/);
    expect(() => loadConfig({ ...base, VAPORZR_URL: 'ftp://x' })).toThrow(/http:\/\//);
  });
});
