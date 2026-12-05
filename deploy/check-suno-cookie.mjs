#!/usr/bin/env node
/**
 * Check whether the configured SUNO_COOKIE is still valid.
 *
 * Suno's session cookie is a JWT whose payload carries `exp` (Unix seconds).
 * An expired cookie is sent with the suno.com page fetch and makes Suno return
 * a page with no canonical track link, so `V@p <suno link>` fails with
 * "Could not find the track id in that Suno page" even though the song is fine.
 * Public clips do not need a cookie at all.
 *
 * Usage:
 *   node deploy/check-suno-cookie.mjs [--warn-days N] [--env-file PATH] [--auto-disable PATH]
 *
 * Exit codes: 0 = healthy or no cookie, 1 = expiring soon, 2 = expired/malformed.
 * --auto-disable comments out the SUNO_COOKIE line in PATH when it is expired.
 */
import fs from 'node:fs';

const args = process.argv.slice(2);
const warnDays = Number(readFlag('--warn-days', '7'));
const envFile = readFlag('--env-file', '');
const autoDisable = readFlag('--auto-disable', '');

function readFlag(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? fallback) : fallback;
}

function fail(msg) {
  console.error(msg);
  process.exit(2);
}

/** Pull SUNO_COOKIE from --env-file, else from the process environment. */
function cookieValue() {
  if (envFile) {
    let text;
    try {
      text = fs.readFileSync(envFile, 'utf8');
    } catch (err) {
      fail(`cannot read ${envFile}: ${err.message}`);
    }
    const line = text.split(/\r?\n/).find((l) => /^\s*SUNO_COOKIE\s*=/.test(l));
    if (!line || /^\s*#/.test(line)) return '';
    return line
      .replace(/^\s*SUNO_COOKIE\s*=\s*/, '')
      .trim()
      .replace(/^['"]|['"]$/g, '');
  }
  return (process.env.SUNO_COOKIE ?? '').trim();
}

/** Prefer the plain __session JWT, else the first __session_* variant. */
function sessionJwt(cookie) {
  const pairs = cookie.split(';').map((p) => p.trim());
  const exact = pairs.find((p) => p.startsWith('__session='));
  if (exact) return exact.slice('__session='.length);
  const variant = pairs.find((p) => /^__session_[^=]*=/.test(p));
  return variant ? variant.slice(variant.indexOf('=') + 1) : null;
}

function decodeExp(jwt) {
  const parts = jwt.split('.');
  if (parts.length < 2) throw new Error('not a JWT (missing payload)');
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  if (typeof payload.exp !== 'number') throw new Error('JWT payload has no numeric exp');
  return payload.exp;
}

if (!Number.isFinite(warnDays) || warnDays < 0) fail('--warn-days must be a non-negative number');

const cookie = cookieValue();
if (!cookie) {
  console.log('OK: no SUNO_COOKIE set (public Suno clips resolve without one).');
  process.exit(0);
}

let exp;
try {
  exp = decodeExp(sessionJwt(cookie) ?? fail('SUNO_COOKIE has no __session JWT'));
} catch (err) {
  fail(`could not read SUNO_COOKIE expiry: ${err.message}`);
}

const secondsLeft = exp - Date.now() / 1000;
const daysLeft = secondsLeft / 86400;
const when = new Date(exp * 1000).toISOString();

if (secondsLeft <= 0) {
  console.error(`EXPIRED: SUNO_COOKIE expired ${Math.abs(daysLeft).toFixed(1)} day(s) ago (${when}).`);
  console.error('Disable it (leave SUNO_COOKIE unset) for public clips, or log into studio.suno.com for a fresh one.');
  if (autoDisable) {
    try {
      const text = fs.readFileSync(autoDisable, 'utf8');
      const next = text.replace(/^(\s*)SUNO_COOKIE=/m, '$1#SUNO_COOKIE=');
      if (next === text) console.error(`--auto-disable: no active SUNO_COOKIE line found in ${autoDisable}`);
      else {
        fs.writeFileSync(autoDisable, next);
        console.error(`--auto-disable: commented out SUNO_COOKIE in ${autoDisable}`);
      }
    } catch (err) {
      fail(`--auto-disable failed for ${autoDisable}: ${err.message}`);
    }
  }
  process.exit(2);
}

if (daysLeft <= warnDays) {
  console.log(`EXPIRING SOON: SUNO_COOKIE expires in ${daysLeft.toFixed(1)} day(s) (${when}).`);
  process.exit(1);
}

console.log(`OK: SUNO_COOKIE valid for ${daysLeft.toFixed(1)} more day(s) (expires ${when}).`);
