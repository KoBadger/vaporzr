import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptSunoAudio, deriveSunoUnwrapKey, unwrapSunoBlob } from '../sunoDrm.js';

const CLIP_ID = '86262954-b8f7-4b7e-9f8f-6f090a499e7a';

/** Produce a rights blob the way Suno does: nonce || GCM(key) || tag. */
function wrapBlob(plain: Buffer, aad: string, unwrapKey: Buffer, nonce: Buffer): string {
  const cipher = crypto.createCipheriv('aes-256-gcm', unwrapKey, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64');
}

describe('suno DRM', () => {
  it('unwraps the AES-CTR key and counter with SHA-256 of the guest token', () => {
    const glt = 'guest-token.example';
    const unwrapKey = deriveSunoUnwrapKey(glt);
    const aesKey = crypto.randomBytes(16);
    const counter = crypto.randomBytes(16);

    const keyBlob = wrapBlob(aesKey, CLIP_ID, unwrapKey, crypto.randomBytes(12));
    const ivBlob = wrapBlob(counter, CLIP_ID, unwrapKey, crypto.randomBytes(12));

    expect(unwrapSunoBlob(keyBlob, CLIP_ID, unwrapKey)).toEqual(aesKey);
    expect(unwrapSunoBlob(ivBlob, CLIP_ID, unwrapKey)).toEqual(counter);
  });

  it('rejects a blob from another clip (the clip id is authenticated data)', () => {
    const unwrapKey = deriveSunoUnwrapKey('glt');
    const blob = wrapBlob(crypto.randomBytes(16), CLIP_ID, unwrapKey, crypto.randomBytes(12));
    expect(() => unwrapSunoBlob(blob, '00000000-0000-0000-0000-000000000000', unwrapKey)).toThrow();
  });

  it('rejects a tampered blob instead of returning garbage', () => {
    const unwrapKey = deriveSunoUnwrapKey('glt');
    const raw = Buffer.from(wrapBlob(crypto.randomBytes(16), CLIP_ID, unwrapKey, crypto.randomBytes(12)), 'base64');
    raw[16] ^= 0xff;
    expect(() => unwrapSunoBlob(raw.toString('base64'), CLIP_ID, unwrapKey)).toThrow();
  });

  it('AES-CTR decrypts exactly what it encrypted (the clip body)', () => {
    const key = crypto.randomBytes(16);
    const counter = crypto.randomBytes(16);
    const head = Buffer.from('\u0000\u0000\u0000\u0018ftypisom\u0000\u0000\u0002\u0000isomiso2mp41', 'latin1');

    const cipher = crypto.createCipheriv('aes-128-ctr', key, counter);
    const encrypted = Buffer.concat([cipher.update(head), cipher.final()]);
    expect(encrypted).not.toEqual(head);

    const decrypted = decryptSunoAudio(encrypted, key, counter);
    expect(decrypted).toEqual(head);
    expect(decrypted.subarray(4, 8).toString('latin1')).toBe('ftyp');
  });
});
