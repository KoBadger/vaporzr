import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '@vaporzr/core/config';

/**
 * Suno now serves its audio encrypted ("mango" DRM), and the public clip API
 * answers with `audio_url: /api/forbidden` for every clip. The aac/HLS files it
 * still hands out are AES-CTR encrypted with a per-play key.
 *
 * The key is wrapped for the caller by the rights endpoint. Anonymous callers
 * get a guest token (`glt`) in that same response; SHA-256(glt) is the AES-GCM
 * key that unwraps both the AES-CTR key and its initial counter. No account,
 * cookie or proxy is required — verified against live clips on 2026-12-05.
 *
 * Decrypted clips are cached next to the other Suno audio so playback only pays
 * this cost once per track.
 */

const RIGHTS_API = 'https://studio-api.prod.suno.com/api/mango/rights';
const MEDIA_HOST = 'https://d2lwuy8qc234o3.cloudfront.net/1/clip';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

export interface SunoRights {
  /** base64: nonce(12) || AES-GCM(key) || tag(16) — unwraps to the AES-CTR key. */
  key: string;
  /** Same envelope; unwraps to the initial 128-bit counter. */
  iv: string;
  /** Guest token. SHA-256 of it is the unwrap key. */
  glt?: string;
}

type FetchImpl = (url: string, init?: RequestInit) => Promise<Response>;

/** SHA-256 of the guest token — the AES-GCM key that unwraps the rights blobs. */
export function deriveSunoUnwrapKey(guestToken: string): Buffer {
  return crypto.createHash('sha256').update(guestToken, 'utf8').digest();
}

/** Unwrap a rights blob: AES-256-GCM, nonce = first 12 bytes, tag = last 16,
 *  and the clip id is the additional authenticated data. */
export function unwrapSunoBlob(blobB64: string, clipId: string, unwrapKey: Buffer): Buffer {
  const blob = Buffer.from(blobB64, 'base64');
  // 12 nonce + 16 ciphertext + 16 tag = 44 bytes for a 16-byte AES key.
  if (blob.length < 28) throw new Error(`Suno rights blob is too short (${blob.length} bytes)`);
  const decipher = crypto.createDecipheriv('aes-256-gcm', unwrapKey, blob.subarray(0, 12));
  decipher.setAAD(Buffer.from(clipId, 'utf8'));
  decipher.setAuthTag(blob.subarray(blob.length - 16));
  return Buffer.concat([decipher.update(blob.subarray(12, blob.length - 16)), decipher.final()]);
}

/** AES-CTR decrypt of a whole encrypted clip (16-byte counter, big-endian). */
export function decryptSunoAudio(encrypted: Buffer, key: Buffer, counter: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-128-ctr', key, counter);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

/** Ask Suno for the playback licence of one clip. Anonymous is enough. */
export async function fetchSunoRights(clipId: string, fetchImpl: FetchImpl = fetch): Promise<SunoRights> {
  const res = await fetchImpl(RIGHTS_API, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': UA,
      origin: 'https://suno.com',
    },
    body: JSON.stringify({
      content_params: { content_id: clipId, content_type: 'clip' },
      version: '1.0.0',
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`rights request failed: HTTP ${res.status}`);
  const body = (await res.json()) as Partial<SunoRights>;
  if (!body.key || !body.iv) throw new Error('rights response has no key material');
  return { key: body.key, iv: body.iv, glt: body.glt };
}

/** Decrypt a clip into `<dataDir>/suno/<uuid>.m4a` and return the path. */
export async function downloadSunoClip(
  clipId: string,
  opts: { mediaUrl?: string; fetchImpl?: FetchImpl } = {},
): Promise<string> {
  const dir = path.join(config.dataDir, 'suno');
  const file = path.join(dir, `${clipId}.m4a`);
  const existing = await fs.stat(file).catch(() => null);
  if (existing && existing.size > 100_000) return file;

  const fetchImpl = opts.fetchImpl ?? fetch;
  const rights = await fetchSunoRights(clipId, fetchImpl);
  if (!rights.glt) throw new Error('rights response has no guest token to unwrap the key');

  const unwrapKey = deriveSunoUnwrapKey(rights.glt);
  const key = unwrapSunoBlob(rights.key, clipId, unwrapKey);
  const counter = unwrapSunoBlob(rights.iv, clipId, unwrapKey);
  if (key.length !== 16 || counter.length !== 16) {
    throw new Error(`unexpected key sizes (key ${key.length}, counter ${counter.length})`);
  }

  const mediaUrl = opts.mediaUrl || `${MEDIA_HOST}/${clipId}.m4a`;
  const res = await fetchImpl(mediaUrl, {
    headers: { 'user-agent': UA, accept: 'audio/mp4,*/*' },
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`clip download failed: HTTP ${res.status}`);
  const encrypted = Buffer.from(await res.arrayBuffer());
  if (encrypted.length < 50_000) throw new Error(`clip is suspiciously small (${encrypted.length} bytes)`);

  const audio = decryptSunoAudio(encrypted, key, counter);
  // A wrong key still "decrypts" (CTR has no integrity check) — the container
  // header is the only proof the bytes are real audio.
  if (audio.subarray(4, 8).toString('latin1') !== 'ftyp') {
    throw new Error('decrypted clip is not a valid MP4 — wrong rights key');
  }

  await fs.mkdir(dir, { recursive: true });
  const tmp = `${file}.part`;
  await fs.writeFile(tmp, audio);
  await fs.rename(tmp, file);
  return file;
}
