import { describe, expect, it } from 'vitest';
import { stallRecoveryAllowed } from '@vaporzr/core/playback';

describe('stall recovery vs decks', () => {
  it('is blocked while decks own the PCM feed', () => {
    expect(stallRecoveryAllowed(true)).toBe(false);
  });

  it('is allowed when decks are not engaged or the transport has no decks', () => {
    expect(stallRecoveryAllowed(false)).toBe(true);
    expect(stallRecoveryAllowed(undefined)).toBe(true);
  });
});
