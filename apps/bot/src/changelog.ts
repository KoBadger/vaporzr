/**
 * Recent bot updates, shown once per version in the panel and on the welcome
 * embed when the bot joins a new server.
 *
 * Keep it short and user-facing: a title someone can skim and one line that says
 * what changed for them. Newest first, three to five entries. Bump `version`
 * whenever the list changes - clients remember the version they dismissed.
 */
export interface WhatsNewItem {
  title: string;
  body: string;
}

export interface WhatsNew {
  version: string;
  items: WhatsNewItem[];
}

export const WHATS_NEW: WhatsNew = {
  version: '2026-12-21',
  items: [
    {
      title: 'Mix your playlists',
      body: 'V@mix <playlist> splits a saved playlist into vibe groups and can queue them as Flow, Harmonic, Energy or a Full blended mix.',
    },
    {
      title: 'Crossfades bridge the gap',
      body: 'When a Spotify song hands off, the next track keeps playing from its YouTube match until Spotify takes over — no more awkward pause.',
    },
    {
      title: 'Play a search pick right away',
      body: 'Picking a different result from a V@p search now offers a ▶ Play now button to switch to it immediately, not just queue it.',
    },
    {
      title: 'Playlists play next',
      body: 'Playlists queue right after the current song, and single requests jump ahead while a playlist is still queued.',
    },
    {
      title: 'Quieter failures, faster recovery',
      body: 'A dead Spotify feed is rebuilt on its own, and the DJ soundboard switch now really silences effects.',
    },
  ],
};
