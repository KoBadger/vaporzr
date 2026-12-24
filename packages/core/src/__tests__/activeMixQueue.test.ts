import { describe, expect, it } from 'vitest';
import { QueueManager } from '../queue.js';
import type { TrackInfo } from '@vaporzr/shared';

const t = (uri: string, mixPick = false): Omit<TrackInfo, 'addedBy' | 'addedAt'> & { mixPick?: boolean } => ({
  uri,
  name: uri,
  artists: ['A'],
  album: '',
  durationMs: 120_000,
  source: 'spotify',
  ...(mixPick ? { mixPick } : {}),
});

describe('QueueManager promoteUpcomingMatching & activeMix state', () => {
  it('promotes matching upcoming tracks to the front, preserving order and the current track', () => {
    const q = new QueueManager();
    q.enqueue(t('cur'), 'tester');
    q.setState({ playing: true, track: q.getCurrentTrack()! });
    q.insertAfterCurrent([t('a'), t('b'), t('c'), t('d')], 'tester');
    // Insert directly after current (currentIndex=0): order cur, a, b, c, d.
    const hits = q.promoteUpcomingMatching((x) => x.uri === 'c' || x.uri === 'b');
    expect(hits).toBe(2);
    expect(q.getSnapshot().tracks.map((x) => x.uri)).toEqual(['cur', 'b', 'c', 'a', 'd']);
    expect(q.getSnapshot().currentIndex).toBe(0);
  });

  it('clears activeMix on clear/clearUpcoming and when advancing past the last mix pick', () => {
    const q = new QueueManager();
    const am = { sourceName: 'List', label: '🔥 Peak', value: 'c:0', startedAt: 1, options: [] };
    q.enqueueMany([t('tail1'), t('tail2')], 'tester');
    q.insertAfterCurrent([t('m1', true), t('m2', true)], 'tester', { stackRequesterBatch: true });
    q.setState({ activeMix: am, playing: true, track: q.getCurrentTrack()! });

    q.next();
    expect(q.getState().activeMix?.label).toBe('🔥 Peak'); // still on mix tracks

    q.next();
    expect(q.getState().activeMix).toBeNull(); // advanced past last mixPick

    q.setState({ activeMix: am });
    q.clearUpcoming();
    expect(q.getState().activeMix).toBeNull();

    q.setState({ activeMix: am });
    q.clear();
    expect(q.getState().activeMix).toBeNull();
  });

  it('round-trips activeMix through serialize/restore (restart persistence)', () => {
    const q = new QueueManager();
    q.insertAfterCurrent([t('m1', true)], 'tester', { stackRequesterBatch: true });
    q.setState({
      activeMix: {
        sourceName: 'MyList',
        label: '🌊 Flow',
        value: 'm:vibe',
        startedAt: 99,
        options: [{ value: 'm:vibe', label: '🌊 Flow' }],
      },
    });
    const snap = JSON.parse(JSON.stringify(q.serialize()));
    const q2 = new QueueManager();
    q2.restore(snap);
    expect(q2.getState().activeMix?.sourceName).toBe('MyList');
    expect(q2.getState().activeMix?.label).toBe('🌊 Flow');
  });
});
