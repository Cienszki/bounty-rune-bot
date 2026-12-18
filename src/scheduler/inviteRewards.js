import { log, error } from '../utils/logger.js';
import { sendAdminLog } from '../utils/adminLog.js';
import { getSetting } from '../utils/settings.js';
import { zlotoAmount } from '../utils/currency.js';
import { getDueInviteRewards, payInviteReward, markInviteRewardSkipped } from '../db/queries.js';

const RUN_INTERVAL_MS = 30 * 60_000;
const BATCH_SIZE = 50;
// Rows held back by the weekly cap stay pending and would fill every batch;
// read further pages (up to this many) so other inviters still get paid.
const MAX_PAGES = 10;

// Discord errors meaning the user is not on the server.
const NOT_MEMBER_CODES = new Set([10007 /* Unknown Member */, 10013 /* Unknown User */]);

let intervalHandle = null;
let running = false;

async function isMember(guild, userId, memo) {
  if (memo.has(userId)) return memo.get(userId);
  let result;
  try {
    await guild.members.fetch(userId);
    result = true;
  } catch (err) {
    if (!NOT_MEMBER_CODES.has(err.code)) throw err;
    result = false;
  }
  memo.set(userId, result);
  return result;
}

/** @returns {Promise<boolean>} true if the row stays pending */
async function processRow(client, guild, row, amount, weeklyCap, ctx) {
  const { invitee_id: inviteeId, inviter_id: inviterId } = row;
  if (ctx.capped.has(inviterId)) return true;

  try {
    if (!(await isMember(guild, inviteeId, ctx.members))) {
      await markInviteRewardSkipped(inviteeId, 'left');
      log(`Invite rewards: ${inviteeId} left before the payout, skipped.`);
      return false;
    }
    if (!(await isMember(guild, inviterId, ctx.members))) {
      await markInviteRewardSkipped(inviteeId, 'inviter_left');
      log(`Invite rewards: inviter ${inviterId} of ${inviteeId} left, skipped.`);
      return false;
    }

    const result = await payInviteReward(inviteeId, amount, weeklyCap);
    if (result === 'paid') {
      log(`Invite rewards: paid ${amount} to ${inviterId} for ${inviteeId}.`);
      await sendAdminLog(client, `💰 <@${inviterId}> otrzymał ${zlotoAmount(amount)} za zaproszenie <@${inviteeId}>`);
      return false;
    }
    if (result === 'cap_reached') {
      ctx.capped.add(inviterId);
      log(`Invite rewards: ${inviterId} reached the weekly cap, ${inviteeId} waits.`);
      return true;
    }
    return false; // not_pending: someone else already settled it
  } catch (err) {
    error(`Invite rewards: failed for ${inviteeId} (retry next run):`, err.message);
    return true;
  }
}

async function run(client) {
  if (running) return;
  running = true;
  try {
    const amount = getSetting('invite_reward');
    if (amount <= 0) return; // rewards disabled

    const delayDays = getSetting('invite_delay_days');
    const weeklyCap = getSetting('invite_weekly_cap');
    const ctx = { capped: new Set(), members: new Map() };
    let guild = null;
    let offset = 0; // rows still pending after processing shift the next page

    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await getDueInviteRewards(delayDays, BATCH_SIZE, offset);
      if (rows.length === 0) break;
      guild ??= await client.guilds.fetch(process.env.DISCORD_GUILD_ID);

      for (const row of rows) {
        if (await processRow(client, guild, row, amount, weeklyCap, ctx)) offset++;
      }
      if (rows.length < BATCH_SIZE) break;
    }
  } catch (err) {
    error('Invite rewards run failed:', err.message);
  } finally {
    running = false;
  }
}

/**
 * Pay due invite rewards now and every 30 minutes.
 * Started from ready.js only in the instance that holds the lock.
 * @param {import('discord.js').Client} client
 */
export function startInviteRewards(client) {
  if (intervalHandle) return;
  log('Invite rewards payout started (every 30 min).');
  run(client);
  intervalHandle = setInterval(() => run(client), RUN_INTERVAL_MS);
}
