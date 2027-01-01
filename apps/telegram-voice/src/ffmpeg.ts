/** Build the ffmpeg command ntgcalls runs in SHELL mode to feed 48 kHz mono PCM. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildFfmpegCommand(ffmpegPath: string, url: string, seekMs = 0): string {
  const seek = seekMs > 500 ? ` -ss ${Math.max(0, Math.floor(seekMs / 1000))}` : '';
  return `${shellQuote(ffmpegPath)} -hide_banner -loglevel error${seek} -i ${shellQuote(url)} -vn -f s16le -ar 48000 -ac 1 -`;
}
