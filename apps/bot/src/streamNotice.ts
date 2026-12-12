/** Next step to show a user when a track's stream could not be played. */
export function streamFailureAdvice(source?: string): string {
  if (source === 'suno') {
    return (
      'For Suno, leave `SUNO_COOKIE` unset — an expired session makes Suno return a page ' +
      'with no track id — and on a datacenter host set `SUNO_PROXY` to a proxy that can reach ' +
      '`cdn1.suno.ai`. The queue is intact; re-queue the track once that is fixed.'
    );
  }
  return (
    'The usual cause is an expired YouTube session: export a fresh `cookies.txt` from a ' +
    'signed-in browser and run `/cookie-upload`. Check `/health` → `youtube` to confirm. ' +
    'The queue is intact — re-queue the track once that reads `ok`.'
  );
}
