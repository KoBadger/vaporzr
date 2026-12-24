import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pruneVideoCache } from '../videoProxy.js';

describe('pruneVideoCache (video-cache disk cap)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-prune-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const mk = (name: string, size: number, ageMs = 0): void => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.alloc(size));
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(p, t, t);
  };

  it('trims to newest keepFiles completed MP4s and removes oversized legacy files', () => {
    const maxBytes = 1000;
    // 15 completed small files, oldest to newest
    for (let i = 0; i < 15; i++) mk(`v${i}.mp4`, 100, (100 - i) * 1000);
    mk('huge.mp4', 200_000, 50_000); // oversized 500MB-style legacy file
    mk('keep.mp4', 200, 1000);
    pruneVideoCache(dir, { keepFiles: 12, maxBytes, now: Date.now() });

    const left = fs.readdirSync(dir).sort();
    expect(left).not.toContain('huge.mp4');
    expect(left.filter((f) => f.endsWith('.mp4'))).toHaveLength(12);
    // Newest 12 small files (v3..v14) + keep.mp4 exceeds 12 -> keep newest 12 by mtime
    expect(left).not.toContain('v0.mp4');
  });

  it('removes stale partials while keeping in-flight downloads', () => {
    mk('.tmp-new.mp4', 500, 10_000); // 10 s old -> in-flight, keep
    mk('.tmp-old.mp4', 500, 60 * 60_000); // 1 hour old -> abandoned, delete
    mk('legacy.mp4.part', 500, 2 * 60 * 60_000); // legacy partial, delete
    pruneVideoCache(dir, { now: Date.now() });
    const left = fs.readdirSync(dir).sort();
    expect(left).toEqual(['.tmp-new.mp4']);
  });

  it('never throws when the cache directory is missing', () => {
    expect(() => pruneVideoCache(path.join(dir, 'missing'))).not.toThrow();
  });
});
