// Start the visualizer detached from this terminal, so closing the window that
// ran it does not take the player down. `npm start` stays attached (Ctrl+C and
// closing the terminal both kill it); use `npm run launch` for a background run.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const playerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(playerDir, 'package.json'));
const electronBin = process.env.VAPORZR_ELECTRON_BIN || require('electron');

const child = spawn(electronBin, ['.', ...process.argv.slice(2)], {
  cwd: playerDir,
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
});
child.on('error', (err) => {
  console.error(`[player] could not start Electron: ${err.message}`);
  process.exit(1);
});
child.unref();
console.log(`[player] started in the background (pid ${child.pid}) — you can close this terminal`);
