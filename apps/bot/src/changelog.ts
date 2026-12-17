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
  version: '2026-12-17',
  items: [
    {
      title: 'Playlists play next',
      body: 'Playlists queue right after the current song, and single requests jump ahead while a playlist is still queued.',
    },
    {
      title: 'The queue editor reaches everything',
      body: 'V@qa now pages through the whole queue, V@qa <number> jumps to a track, and V@q has an Adjust button.',
    },
    {
      title: 'Mood is one command',
      body: 'V@vibe and V@mood are the same flow now: set a mood, hear it now, and keep it going.',
    },
    {
      title: 'Autoplay stays on-vibe',
      body: 'Endless Wave prefers measured audio features over AI guesses, so picks match the set better.',
    },
    {
      title: 'Quieter failures, faster recovery',
      body: 'A dead Spotify feed is rebuilt on its own, and the DJ soundboard switch now really silences effects.',
    },
  ],
};
