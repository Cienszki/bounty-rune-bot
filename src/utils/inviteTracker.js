import { Events } from 'discord.js';
import { log, error } from './logger.js';
import { sendAdminLog } from './adminLog.js';
import { getSetting } from './settings.js';
import { createInviteReward } from '../db/queries.js';
import { zlotoAmount } from './currency.js';

/**
 * Works out who invited each new member by comparing invite use counts
 * before and after the join, for any invite link (attributed to its creator).
 * Started from ready.js only in the instance that holds the lock.
 *
 * Needs the GuildInvites intent and the Manage Guild permission.
 */

// Invites with a use limit are deleted right after their last use; remember
// deletions this long so such a join can still be matched to its link.
const RECENT_DELETE_MS = 15_000;
// INVITE_DELETE can arrive a moment after GUILD_MEMBER_ADD; wait this long for it.
const DELETE_EVENT_WAIT_MS = 3_000;
const DAY_MS = 86_400_000;

const excludedInviters = new Set(
  (process.env.INVITE_EXCLUDED_AUTHOR_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
);

/** @type {Map<string, {uses: number, maxUses: number, inviterId: string|null}>} */
const inviteCache = new Map();
/** @type {Map<string, number>} code -> when the invite was deleted */
const recentlyDeleted = new Map();

let started = false;
let fetchWarningSent = false;
let joinQueue = Promise.resolve();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** "1 dniu" / "7 dniach" (after "po"). */
const daysText = (n) => (n === 1 ? '1 dniu' : `${n} dniach`);

function toEntry(invite) {
  return {
    uses: invite.uses ?? 0,
    maxUses: invite.maxUses ?? 0,
    inviterId: invite.inviterId ?? invite.inviter?.id ?? null,
  };
}

/** Current invites as a Map(code -> entry), or null if they can't be read. */
async function fetchInvites(client, guild) {
  try {
    const invites = await guild.invites.fetch({ cache: false });
    return new Map(invites.map((invite) => [invite.code, toEntry(invite)]));
  } catch (err) {
    error('Invite tracker: could not fetch invites (Manage Guild permission?):', err.message);
    if (!fetchWarningSent) {
      fetchWarningSent = true;
      await sendAdminLog(
        client,
        '⚠️ Bot nie może odczytać zaproszeń serwera (brak uprawnienia **Manage Guild**?). ' +
          'Nagrody za zaproszenia nie będą naliczane, dopóki to nie zostanie naprawione.'
      );
    }
    return null;
  }
}

function pruneRecentlyDeleted() {
  const now = Date.now();
  for (const [code, at] of recentlyDeleted) {
    if (now - at > RECENT_DELETE_MS) recentlyDeleted.delete(code);
  }
}

/** Cached one-time-left invites that disappeared from the current list. */
function vanishedLastUseInvites(current) {
  const result = [];
  for (const [code, before] of inviteCache) {
    if (!current.has(code) && before.maxUses > 0 && before.uses === before.maxUses - 1) {
      result.push(code);
    }
  }
  return result;
}

/** Invites that explain this join: exactly one means we know the inviter. */
async function findCandidates(current) {
  const candidates = [];
  for (const [code, now] of current) {
    const before = inviteCache.get(code);
    if (now.uses > (before?.uses ?? 0)) {
      candidates.push({ code, inviterId: before?.inviterId ?? now.inviterId });
    }
  }
  if (candidates.length > 0) return candidates;

  // A limited link used for the last time is deleted instead of counting up.
  let vanished = vanishedLastUseInvites(current);
  if (vanished.length > 0 && !vanished.some((code) => recentlyDeleted.has(code))) {
    await sleep(DELETE_EVENT_WAIT_MS);
  }
  pruneRecentlyDeleted();
  vanished = vanished.filter((code) => recentlyDeleted.has(code));
  return vanished.map((code) => ({ code, inviterId: inviteCache.get(code).inviterId }));
}

/** Why this invite earns nothing, or null if it should be rewarded. */
async function skipReason(client, member, inviterId) {
  if (excludedInviters.has(inviterId)) return 'excluded';
  if (inviterId === member.id) return 'self';

  try {
    if ((await client.users.fetch(inviterId)).bot) return 'bot_inviter';
  } catch {
    // Unknown user: let the payout check whether the inviter is still around.
  }

  const minAgeDays = getSetting('invite_min_account_age');
  const joinedAt = member.joinedTimestamp ?? Date.now();
  if (minAgeDays > 0 && joinedAt - member.user.createdTimestamp < minAgeDays * DAY_MS) {
    return 'account_too_new';
  }
  return null;
}

async function handleJoin(client, member) {
  const current = await fetchInvites(client, member.guild);
  if (!current) {
    await sendAdminLog(client, `❓ Nie udało się ustalić, kto zaprosił <@${member.id}>.`);
    return;
  }

  pruneRecentlyDeleted();
  const candidates = await findCandidates(current);

  // Refresh the cache for the next join, whatever the outcome.
  inviteCache.clear();
  for (const [code, entry] of current) inviteCache.set(code, entry);
  for (const { code } of candidates) recentlyDeleted.delete(code);
  pruneRecentlyDeleted();

  if (candidates.length !== 1 || !candidates[0].inviterId) {
    log(
      `Invite tracker: inviter of ${member.id} unknown ` +
        `(${candidates.length} candidate(s): ${candidates.map((c) => c.code).join(', ') || 'none'}).`
    );
    await sendAdminLog(client, `❓ Nie udało się ustalić, kto zaprosił <@${member.id}>.`);
    return;
  }

  const { code, inviterId } = candidates[0];
  log(`Invite tracker: ${member.id} joined via ${code} from ${inviterId}.`);

  const reward = getSetting('invite_reward');
  if (reward <= 0) return; // rewards disabled

  const reason = await skipReason(client, member, inviterId);
  const inserted = await createInviteReward({
    inviteeId: member.id,
    inviterId,
    inviteCode: code,
    status: reason ? 'skipped' : 'pending',
    reason,
  });

  if (!inserted) {
    await sendAdminLog(
      client,
      `↩️ <@${member.id}> wrócił na serwer (zaproszenie od <@${inviterId}>). Nagroda była już naliczona wcześniej, pomijam.`
    );
  } else if (reason) {
    await sendAdminLog(
      client,
      `🚫 <@${member.id}> dołączył z zaproszenia <@${inviterId}> (\`${code}\`), bez nagrody: \`${reason}\`.`
    );
  } else {
    await sendAdminLog(
      client,
      `📨 <@${member.id}> dołączył z zaproszenia <@${inviterId}> (\`${code}\`). ` +
        `Nagroda ${zlotoAmount(reward)} po ${daysText(getSetting('invite_delay_days'))} pobytu.`
    );
  }
}

/**
 * Load the invite cache and start listening for invites and joins.
 * @param {import('discord.js').Client} client
 */
export async function startInviteTracker(client) {
  if (started) return;
  started = true;

  const guildId = process.env.DISCORD_GUILD_ID;
  let guild;
  try {
    guild = await client.guilds.fetch(guildId);
  } catch (err) {
    error('Invite tracker: could not fetch guild, tracking disabled:', err.message);
    return;
  }

  const initial = await fetchInvites(client, guild);
  if (initial) for (const [code, entry] of initial) inviteCache.set(code, entry);
  log(`Invite tracker started (${inviteCache.size} invites cached).`);

  client.on(Events.InviteCreate, (invite) => {
    if (invite.guild?.id !== guildId) return;
    inviteCache.set(invite.code, toEntry(invite));
  });

  // Don't drop the entry yet: a limited link disappears right after its last
  // use, and the join that used it still has to be matched.
  client.on(Events.InviteDelete, (invite) => {
    if (invite.guild?.id !== guildId) return;
    recentlyDeleted.set(invite.code, Date.now());
  });

  // One join at a time, so two joins close together can't confuse the diff.
  client.on(Events.GuildMemberAdd, (member) => {
    if (member.guild.id !== guildId || member.user.bot) return;
    joinQueue = joinQueue
      .then(() => handleJoin(client, member))
      .catch((err) => error(`Invite tracker: failed to handle join of ${member.id}:`, err.message));
  });
}
