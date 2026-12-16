import { DiscordAPIError } from 'discord.js';
import { log, error } from '../utils/logger.js';
import { sendAdminLog } from '../utils/adminLog.js';
import { getRoshanNextSpawnAt, persistRoshanNextSpawnAt } from '../db/queries.js';
import { openRoshanLobby } from '../commands/roshan.js';

/**
 * Automatic Roshan: one lobby in each half of the month (days 1–14 and
 * 15–end), on a random day at a random time between 12:00 and 22:00
 * Europe/Warsaw. The next time is persisted in roshan_schedule, so restarts
 * don't reset it. A time missed by more than 12 hours is skipped.
 * Manual /roshan is unaffected.
 */

const TZ = 'Europe/Warsaw';
const HOUR_FROM = 12;
const HOUR_TO = 22;
const STALE_MS = 12 * 60 * 60 * 1000;
// setTimeout overflows above ~24.8 days, and a spawn can be up to ~30 days away.
const MAX_TIMER_MS = 24 * 60 * 60 * 1000;
const RETRY_STARTUP_MS = 60 * 60 * 1000;

const channels = (process.env.ROSHAN_CHANNEL_IDS || process.env.BOUNTY_CHANNEL_IDS || '')
  .split(',')
  .map((c) => c.trim())
  .filter(Boolean);

let timeoutHandle = null;
let isRunning = false;

// ---------- Europe/Warsaw calendar helpers ----------

const warsawFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** Wall-clock parts of an instant in Warsaw: { year, month, day, hour, minute, second } */
function warsawParts(ms) {
  const parts = {};
  for (const p of warsawFormat.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return parts;
}

/** Warsaw's UTC offset (ms) at a given instant. */
function warsawOffsetMs(ms) {
  const p = warsawParts(ms);
  const wallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return wallAsUtc - (ms - (((ms % 1000) + 1000) % 1000));
}

/** UTC timestamp (ms) of a Warsaw wall-clock hour. */
function warsawTime(year, month, day, hour) {
  const wall = Date.UTC(year, month - 1, day, hour);
  const first = wall - warsawOffsetMs(wall);
  return wall - warsawOffsetMs(first);
}

/** Sequential number of the half-month containing an instant (Warsaw calendar). */
function halfIndex(ms) {
  const p = warsawParts(ms);
  return (p.year * 12 + (p.month - 1)) * 2 + (p.day >= 15 ? 1 : 0);
}

/**
 * Random time inside half-month `idx`, on a random day between 12:00 and 22:00,
 * but not before `notBefore`. Returns null if the half has no time left.
 */
function randomTimeInHalf(idx, notBefore) {
  const monthIdx = Math.floor(idx / 2);
  const year = Math.floor(monthIdx / 12);
  const month = (monthIdx % 12) + 1;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const [firstDay, lastDay] = idx % 2 === 0 ? [1, 14] : [15, daysInMonth];

  const windows = [];
  for (let day = firstDay; day <= lastDay; day++) {
    const start = Math.max(warsawTime(year, month, day, HOUR_FROM), notBefore);
    const end = warsawTime(year, month, day, HOUR_TO);
    if (end > start) windows.push([start, end]);
  }

  // Every day has the same 10-hour window, so a uniform pick over all windows
  // is a random day and a random time on it.
  let r = Math.random() * windows.reduce((sum, [s, e]) => sum + (e - s), 0);
  for (const [start, end] of windows) {
    if (r < end - start) return new Date(Math.min(Math.ceil((start + r) / 60_000) * 60_000, end));
    r -= end - start;
  }
  return null;
}

/**
 * Next spawn time: in the half-month after `previous` (or the current half if
 * that is later, e.g. the first run or after a long outage), never in the past.
 * @param {Date|null} previous - the last scheduled spawn
 */
export function computeNextRoshanSpawn(previous, now = Date.now()) {
  let idx = halfIndex(now);
  if (previous) idx = Math.max(idx, halfIndex(previous.getTime()) + 1);
  for (let i = 0; i < 4; i++, idx++) {
    const date = randomTimeInHalf(idx, now);
    if (date) return date;
  }
  throw new Error('Could not compute the next Roshan spawn time');
}

// ---------- Scheduler ----------

async function computeAndPersist(previous) {
  const next = computeNextRoshanSpawn(previous);
  await persistRoshanNextSpawnAt(next);
  log(`Next automatic Roshan scheduled at ${next.toLocaleString('pl-PL', { timeZone: TZ })} (Europe/Warsaw)`);
  return next;
}

function isAccessProblem(err) {
  return err instanceof DiscordAPIError && [10003, 50001, 50013].includes(err.code);
}

/** Open the lobby on a random configured channel. Problems are reported, not thrown. */
async function spawnLobby(client) {
  if (channels.length === 0) {
    log('No Roshan channels configured, skipping automatic spawn.');
    await sendAdminLog(
      client,
      '⚠️ Automatyczny Roshan pominięty — `ROSHAN_CHANNEL_IDS` i `BOUNTY_CHANNEL_IDS` są puste.'
    );
    return;
  }

  const channelId = channels[Math.floor(Math.random() * channels.length)];

  let channel = null;
  try {
    channel = await client.channels.fetch(channelId);
  } catch (err) {
    if (!isAccessProblem(err)) throw err;
  }
  if (!channel) {
    log(`Roshan channel ${channelId} not found or inaccessible, skipping automatic spawn.`);
    await sendAdminLog(
      client,
      `⚠️ Automatyczny Roshan pominięty — kanał <#${channelId}> (ID: \`${channelId}\`) nie istnieje lub bot nie ma do niego dostępu.`
    );
    return;
  }

  try {
    const result = await openRoshanLobby(channelId, (view) => channel.send(view));
    if (result === 'busy') {
      log(`Roshan lobby already open in channel ${channelId}, skipping automatic spawn.`);
      await sendAdminLog(client, `ℹ️ Automatyczny Roshan pominięty — na kanale <#${channelId}> trwa już lobby.`);
      return;
    }
    log(`Automatic Roshan spawned in channel ${channelId}`);
  } catch (err) {
    if (!isAccessProblem(err)) throw err;
    log(`Missing permissions to post Roshan in channel ${channelId}, skipping automatic spawn.`);
    await sendAdminLog(
      client,
      `⚠️ Automatyczny Roshan pominięty — bot nie może pisać na kanale <#${channelId}> (ID: \`${channelId}\`).`
    );
  }
}

function scheduleTimer(client, date) {
  if (!isRunning) return;
  clearTimeout(timeoutHandle);

  const delay = date.getTime() - Date.now();
  if (delay <= 0) {
    spawn(client, date);
  } else if (delay > MAX_TIMER_MS) {
    timeoutHandle = setTimeout(() => scheduleTimer(client, date), MAX_TIMER_MS);
  } else {
    timeoutHandle = setTimeout(() => spawn(client, date), delay);
  }
}

/** Spawn for the slot `dueDate`, then always schedule the next half-month. */
async function spawn(client, dueDate) {
  if (!isRunning) return;

  try {
    await spawnLobby(client);
  } catch (err) {
    error('Roshan scheduler error:', err.message);
    await sendAdminLog(client, `⚠️ Błąd schedulera Roshana: ${err.message}`);
  }

  try {
    scheduleTimer(client, await computeAndPersist(dueDate));
  } catch (err) {
    error('Roshan scheduler: failed to persist next spawn:', err.message);
    await sendAdminLog(client, `⚠️ Scheduler Roshana nie zapisał następnego terminu: ${err.message}`);
    scheduleTimer(client, computeNextRoshanSpawn(dueDate)); // keep going in memory
  }
}

/**
 * Start the automatic Roshan scheduler. Called from ready.js only in the
 * instance that holds the lock (same as the Bounty scheduler).
 * @param {import('discord.js').Client} client
 */
export async function startRoshanScheduler(client) {
  if (isRunning) return;
  isRunning = true;
  log(`Roshan scheduler started (channels: ${channels.length ? channels.join(', ') : 'none'}).`);

  try {
    let next = await getRoshanNextSpawnAt();
    if (next && Date.now() - next.getTime() > STALE_MS) {
      log(`Persisted Roshan spawn ${next.toISOString()} was missed by more than 12h, skipping it.`);
      next = await computeAndPersist(next);
    } else if (!next) {
      log('No persisted Roshan schedule found, computing the first spawn.');
      next = await computeAndPersist(null);
    }
    scheduleTimer(client, next);
  } catch (err) {
    error('Roshan scheduler: failed to load schedule on startup:', err.message);
    await sendAdminLog(client, `⚠️ Scheduler Roshana nie wystartował: ${err.message}. Ponowna próba za godzinę.`);
    timeoutHandle = setTimeout(() => {
      isRunning = false;
      startRoshanScheduler(client);
    }, RETRY_STARTUP_MS);
  }
}

export function stopRoshanScheduler() {
  isRunning = false;
  if (timeoutHandle) {
    clearTimeout(timeoutHandle);
    timeoutHandle = null;
  }
}
