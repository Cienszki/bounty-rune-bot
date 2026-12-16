import { log, error } from '../utils/logger.js';
import { getExpiredRoleGrants, markRoleGrantRemoved, getActiveRoleGrant } from '../db/queries.js';

const SWEEP_INTERVAL_MS = 5 * 60_000;

// Discord errors that mean there is nothing left to remove.
const GONE_CODES = new Set([
  10007, // Unknown Member (left the server)
  10011, // Unknown Role (role deleted)
  10013, // Unknown User
]);

let intervalHandle = null;
let sweeping = false;

/**
 * Take away one expired shop role. Returns normally on success and on
 * "already gone"; other errors are logged and the grant stays for the next sweep.
 * @param {import('discord.js').Guild} guild
 */
async function expireGrant(guild, grant) {
  try {
    // A newer purchase of the same role is still running: keep the role.
    const live = await getActiveRoleGrant(grant.user_id, grant.role_id);
    if (!live) {
      const member = await guild.members.fetch(grant.user_id);
      await member.roles.remove(grant.role_id, `Sklep: rola wygasła (${grant.item_id})`);
    }
    await markRoleGrantRemoved(grant.id);
    log(`Role expiry: grant #${grant.id} (${grant.item_id}) of ${grant.user_id} ended${live ? ', newer grant keeps the role' : ''}.`);
  } catch (err) {
    if (GONE_CODES.has(err.code)) {
      await markRoleGrantRemoved(grant.id).catch((e) =>
        error(`Role expiry: could not mark grant #${grant.id} removed:`, e.message)
      );
      log(`Role expiry: grant #${grant.id} closed, member or role no longer exists.`);
      return;
    }
    error(`Role expiry: could not remove role ${grant.role_id} from ${grant.user_id} (retry next sweep):`, err.message);
  }
}

async function sweep(client) {
  if (sweeping) return;
  sweeping = true;
  try {
    const grants = await getExpiredRoleGrants();
    if (grants.length === 0) return;
    const guild = await client.guilds.fetch(process.env.DISCORD_GUILD_ID);
    for (const grant of grants) await expireGrant(guild, grant);
  } catch (err) {
    error('Role expiry sweep failed:', err.message);
  } finally {
    sweeping = false;
  }
}

/**
 * Remove expired shop roles now and every 5 minutes.
 * Started from ready.js only in the instance that holds the lock.
 * @param {import('discord.js').Client} client
 */
export function startRoleExpiry(client) {
  if (intervalHandle) return;
  log('Role expiry sweep started (every 5 min).');
  sweep(client);
  intervalHandle = setInterval(() => sweep(client), SWEEP_INTERVAL_MS);
}

export function stopRoleExpiry() {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
