import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The panel script resolves elements by id into `el[...]` and then binds
 * handlers (`el['btn-failsafe'].onclick = ...`). A missing element makes that
 * assignment throw and kills the rest of the script block - which is how the
 * failsafe button silently stopped working when `btn-reset-all` was lost in
 * the karaoke card move (2027-01-01). Pin every referenced id to the markup.
 */
describe('panel element ids', () => {
  const html = readFileSync(new URL('../../public/panel.html', import.meta.url), 'utf8');
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));

  it('every el[...] access resolves to an element in the markup', () => {
    const accessed = new Set([...html.matchAll(/el\['([^']+)'\]/g)].map((m) => m[1]));
    const missing = [...accessed].filter((id) => !ids.has(id));
    expect(missing).toEqual([]);
  });

  it('every btn-*/karaoke-* id named in the script exists', () => {
    const named = new Set([...html.matchAll(/'((?:btn|karaoke)-[a-z0-9-]+)'/g)].map((m) => m[1]));
    const missing = [...named].filter((id) => !ids.has(id));
    expect(missing).toEqual([]);
  });

  it('the emergency buttons are present exactly once', () => {
    for (const id of ['btn-failsafe', 'btn-reset-all', 'btn-audio-reset']) {
      expect([...html.matchAll(new RegExp(`id="${id}"`, 'g'))]).toHaveLength(1);
    }
  });
});
