import { supabase } from './supabaseClient.js';

// ============================================================
// Gold balance queries
// ============================================================

/**
 * Get a user's current gold balance.
 * @param {string} userId
 * @returns {Promise<number>}
 */
export async function getUserGold(userId) {
  const { data, error } = await supabase
    .from('bounty_users')
    .select('gold')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) throw error;
  return data?.gold ?? 0;
}

/**
 * Atomically add (or subtract) gold for a user. If the user doesn't exist,
 * they are created with the given amount (clamped to 0 minimum).
 * Uses the Postgres increment_gold function for race-safety.
 * @param {string} userId
 * @param {number} amount
 * @returns {Promise<number>} new gold balance
 */
export async function addGold(userId, amount) {
  const { data, error } = await supabase.rpc('increment_gold', {
    p_user_id: userId,
    p_amount: amount,
  });

  if (error) throw error;
  return data;
}

/**
 * Atomically deduct gold from a user if they have sufficient balance.
 * Uses the Postgres try_deduct_gold function with row-level locking.
 * Returns true if deducted, false if insufficient funds or user doesn't exist.
 * @param {string} userId
 * @param {number} amount
 * @returns {Promise<boolean>}
 */
export async function tryDeductGold(userId, amount) {
  const { data, error } = await supabase.rpc('try_deduct_gold', {
    p_user_id: userId,
    p_amount: amount,
  });

  if (error) throw error;
  return data;
}

/**
 * Atomically increment a profile stat ('bounties_collected' | 'roshans_killed').
 * @param {string} userId
 * @param {'bounties_collected'|'roshans_killed'} stat
 * @param {number} [amount=1]
 */
export async function incrementStat(userId, stat, amount = 1) {
  const { error } = await supabase.rpc('increment_stat', {
    p_user_id: userId,
    p_stat: stat,
    p_amount: amount,
  });

  if (error) throw error;
}

/**
 * Get a user's profile stats (zeros if the user has no row yet).
 * @param {string} userId
 * @returns {Promise<{gold: number, bounties_collected: number, roshans_killed: number, gear: string[]}>}
 */
export async function getUserStats(userId) {
  const { data, error } = await supabase
    .from('bounty_users')
    .select('gold, bounties_collected, roshans_killed, gear')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) throw error;
  return {
    gold: data?.gold ?? 0,
    bounties_collected: data?.bounties_collected ?? 0,
    roshans_killed: data?.roshans_killed ?? 0,
    gear: data?.gear ?? [],
  };
}

/**
 * Gear owned by each of the given users (users without a row get []).
 * @param {string[]} userIds
 * @returns {Promise<Map<string, string[]>>}
 */
export async function getGearForUsers(userIds) {
  const result = new Map(userIds.map((id) => [id, []]));
  if (userIds.length === 0) return result;

  const { data, error } = await supabase
    .from('bounty_users')
    .select('user_id, gear')
    .in('user_id', userIds);

  if (error) throw error;
  for (const row of data ?? []) result.set(row.user_id, row.gear ?? []);
  return result;
}

/**
 * Atomically claim a user's weekly /give slot.
 * @param {string} userId
 * @param {number} cooldownSeconds
 * @returns {Promise<Date|null>} null if claimed; otherwise when the user may give again
 */
export async function tryClaimGive(userId, cooldownSeconds) {
  const { data, error } = await supabase.rpc('try_claim_give', {
    p_user_id: userId,
    p_cooldown_seconds: cooldownSeconds,
  });

  if (error) throw error;
  return data ? new Date(data) : null;
}

/**
 * Release a claimed /give slot (the transfer didn't happen).
 * @param {string} userId
 */
export async function releaseGiveClaim(userId) {
  const { error } = await supabase.rpc('release_give_claim', { p_user_id: userId });
  if (error) throw error;
}

/**
 * Reset a single user's gold to 0 and take away their gear.
 * @param {string} userId
 */
export async function resetUser(userId) {
  const { error } = await supabase
    .from('bounty_users')
    .update({ gold: 0, gear: [], updated_at: new Date().toISOString() })
    .eq('user_id', userId);

  if (error) throw error;
}

/**
 * Reset all users' gold to 0 and take away their gear.
 */
export async function resetAllUsers() {
  const { error } = await supabase
    .from('bounty_users')
    .update({ gold: 0, gear: [], updated_at: new Date().toISOString() })
    .neq('user_id', ''); // match all rows

  if (error) throw error;
}

/**
 * Get top N users by gold descending.
 * @param {number} limit
 * @returns {Promise<Array<{user_id: string, gold: number, roshans_killed: number}>>}
 */
export async function getLeaderboard(limit = 10) {
  const { data, error } = await supabase
    .from('bounty_users')
    .select('user_id, gold, roshans_killed')
    .order('gold', { ascending: false })
    .limit(limit);

  if (error) throw error;
  return data ?? [];
}

// ============================================================
// Shop – shop_purchases / role_grants tables
// ============================================================

/**
 * Atomically buy an item (see shop_purchase in db/schema.sql).
 * @param {{userId: string, itemId: string, price: number, limit: number|null,
 *          status: 'delivered'|'pending', gearKey: string|null}} p
 * @returns {Promise<{code: 'ok'|'no_funds'|'limit_reached'|'already_owned', purchaseId: number|null}>}
 */
export async function shopPurchase({ userId, itemId, price, limit, status, gearKey }) {
  const { data, error } = await supabase.rpc('shop_purchase', {
    p_user_id: userId,
    p_item_id: itemId,
    p_price: price,
    p_limit: limit,
    p_status: status,
    p_gear_key: gearKey,
  });

  if (error) throw error;
  if (typeof data === 'string' && data.startsWith('ok:')) {
    return { code: 'ok', purchaseId: Number(data.slice(3)) };
  }
  return { code: data, purchaseId: null };
}

/**
 * Undo a purchase: gold back, status 'refunded', gear piece removed.
 * @param {number} purchaseId
 * @returns {Promise<boolean>} false if it was already refunded / doesn't exist
 */
export async function shopRefund(purchaseId) {
  const { data, error } = await supabase.rpc('shop_refund', { p_purchase_id: purchaseId });
  if (error) throw error;
  return data;
}

/**
 * The user's still-running grant of this role (not expired, not removed;
 * latest expiry first), or null.
 * @param {string} userId
 * @param {string} roleId
 * @returns {Promise<{id: number, user_id: string, item_id: string, role_id: string, expires_at: string}|null>}
 */
export async function getActiveRoleGrant(userId, roleId) {
  const { data, error } = await supabase
    .from('role_grants')
    .select('id, user_id, item_id, role_id, expires_at')
    .eq('user_id', userId)
    .eq('role_id', roleId)
    .is('removed_at', null)
    .gt('expires_at', new Date().toISOString())
    .order('expires_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return data;
}

/**
 * Create a role grant, or move an existing one's expiry (when `id` is given).
 * @param {{id?: number, userId: string, itemId: string, roleId: string, expiresAt: Date}} grant
 */
export async function upsertRoleGrant({ id, userId, itemId, roleId, expiresAt }) {
  const query = id
    ? supabase.from('role_grants').update({ expires_at: expiresAt.toISOString() }).eq('id', id)
    : supabase.from('role_grants').insert({
        user_id: userId,
        item_id: itemId,
        role_id: roleId,
        expires_at: expiresAt.toISOString(),
      });

  const { error } = await query;
  if (error) throw error;
}

/**
 * Grants whose time is up but whose role hasn't been taken away yet.
 * @returns {Promise<Array<{id: number, user_id: string, item_id: string, role_id: string, expires_at: string}>>}
 */
export async function getExpiredRoleGrants() {
  const { data, error } = await supabase
    .from('role_grants')
    .select('id, user_id, item_id, role_id, expires_at')
    .is('removed_at', null)
    .lte('expires_at', new Date().toISOString());

  if (error) throw error;
  return data ?? [];
}

/** @param {number} id */
export async function markRoleGrantRemoved(id) {
  const { error } = await supabase
    .from('role_grants')
    .update({ removed_at: new Date().toISOString() })
    .eq('id', id);

  if (error) throw error;
}

// ============================================================
// Invite rewards – invite_rewards table
// ============================================================

/**
 * Record who invited a new member. Never overwrites an existing row
 * (one reward per invited person, ever).
 * @param {{inviteeId: string, inviterId: string, inviteCode: string|null,
 *          status: 'pending'|'skipped', reason: string|null}} row
 * @returns {Promise<boolean>} true if a new row was inserted
 */
export async function createInviteReward({ inviteeId, inviterId, inviteCode, status, reason }) {
  const { data, error } = await supabase
    .from('invite_rewards')
    .upsert(
      { invitee_id: inviteeId, inviter_id: inviterId, invite_code: inviteCode, status, reason },
      { onConflict: 'invitee_id', ignoreDuplicates: true }
    )
    .select('invitee_id');

  if (error) throw error;
  return (data ?? []).length > 0;
}

/**
 * Pending rewards whose invitee joined at least `delayDays` ago, oldest first.
 * @param {number} delayDays
 * @param {number} limit
 * @param {number} [offset=0]
 * @returns {Promise<Array<{invitee_id: string, inviter_id: string, joined_at: string}>>}
 */
export async function getDueInviteRewards(delayDays, limit, offset = 0) {
  const cutoff = new Date(Date.now() - delayDays * 86_400_000).toISOString();
  const { data, error } = await supabase
    .from('invite_rewards')
    .select('invitee_id, inviter_id, joined_at')
    .eq('status', 'pending')
    .lte('joined_at', cutoff)
    .order('joined_at', { ascending: true })
    .range(offset, offset + limit - 1);

  if (error) throw error;
  return data ?? [];
}

/**
 * Atomically pay one pending reward (see pay_invite_reward in db/schema.sql).
 * @returns {Promise<'paid'|'cap_reached'|'not_pending'>}
 */
export async function payInviteReward(inviteeId, amount, weeklyCap) {
  const { data, error } = await supabase.rpc('pay_invite_reward', {
    p_invitee: inviteeId,
    p_amount: amount,
    p_weekly_cap: weeklyCap,
  });

  if (error) throw error;
  return data;
}

/**
 * Mark a still-pending reward as skipped.
 * @param {string} inviteeId
 * @param {string} reason
 */
export async function markInviteRewardSkipped(inviteeId, reason) {
  const { error } = await supabase
    .from('invite_rewards')
    .update({ status: 'skipped', reason })
    .eq('invitee_id', inviteeId)
    .eq('status', 'pending');

  if (error) throw error;
}

/**
 * Invite stats for one inviter. Skipped rows are never counted.
 * @param {string} inviterId
 * @returns {Promise<{pendingCount: number, oldestPendingJoinedAt: Date|null,
 *                    paidLast7Days: number, totalPaid: number}>}
 */
export async function getInviteStats(inviterId) {
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();

  const [pending, paidWeek, paidAll] = await Promise.all([
    supabase
      .from('invite_rewards')
      .select('joined_at', { count: 'exact' })
      .eq('inviter_id', inviterId)
      .eq('status', 'pending')
      .order('joined_at', { ascending: true })
      .limit(1),
    supabase
      .from('invite_rewards')
      .select('invitee_id', { count: 'exact', head: true })
      .eq('inviter_id', inviterId)
      .eq('status', 'paid')
      .gt('paid_at', weekAgo),
    supabase
      .from('invite_rewards')
      .select('amount')
      .eq('inviter_id', inviterId)
      .eq('status', 'paid'),
  ]);

  for (const res of [pending, paidWeek, paidAll]) if (res.error) throw res.error;

  return {
    pendingCount: pending.count ?? 0,
    oldestPendingJoinedAt: pending.data?.[0] ? new Date(pending.data[0].joined_at) : null,
    paidLast7Days: paidWeek.count ?? 0,
    totalPaid: (paidAll.data ?? []).reduce((sum, row) => sum + (row.amount ?? 0), 0),
  };
}

// ============================================================
// Runtime settings – bot_settings table
// ============================================================

/**
 * @returns {Promise<Array<{key: string, value: number}>>}
 */
export async function getAllSettings() {
  const { data, error } = await supabase.from('bot_settings').select('key, value');
  if (error) throw error;
  return data ?? [];
}

/**
 * @param {string} key
 * @param {number} value
 */
export async function upsertSetting(key, value) {
  const { error } = await supabase
    .from('bot_settings')
    .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  if (error) throw error;
}

// ============================================================
// Scheduler persistence – bounty_schedule table
// ============================================================

/**
 * Persist the next scheduled spawn timestamp.
 * @param {Date} date
 */
export async function persistNextSpawnAt(date) {
  const { error } = await supabase
    .from('bounty_schedule')
    .upsert({ id: 1, next_spawn_at: date.toISOString() }, { onConflict: 'id' });

  if (error) throw error;
}

/**
 * Read the persisted next spawn timestamp, or null if no row exists.
 * @returns {Promise<Date|null>}
 */
export async function getNextSpawnAt() {
  const { data, error } = await supabase
    .from('bounty_schedule')
    .select('next_spawn_at')
    .eq('id', 1)
    .maybeSingle();

  if (error) throw error;
  return data ? new Date(data.next_spawn_at) : null;
}

/**
 * Delete the persisted schedule row (id=1) so the scheduler will
 * compute a fresh next-spawn time on the next cycle.
 */
export async function clearSchedule() {
  const { error } = await supabase
    .from('bounty_schedule')
    .delete()
    .eq('id', 1);

  if (error) throw error;
}

// ============================================================
// Roshan scheduler persistence – roshan_schedule table
// ============================================================

/** @param {Date} date */
export async function persistRoshanNextSpawnAt(date) {
  const { error } = await supabase
    .from('roshan_schedule')
    .upsert({ id: 1, next_spawn_at: date.toISOString() }, { onConflict: 'id' });

  if (error) throw error;
}

/** @returns {Promise<Date|null>} */
export async function getRoshanNextSpawnAt() {
  const { data, error } = await supabase
    .from('roshan_schedule')
    .select('next_spawn_at')
    .eq('id', 1)
    .maybeSingle();

  if (error) throw error;
  return data ? new Date(data.next_spawn_at) : null;
}

// ============================================================
// Instance lock – bot_instance_lock table (duplicate guard)
// ============================================================

/**
 * Try to acquire the singleton instance lock.
 * @param {string} instanceId
 * @param {number} [staleThresholdSec=60]
 * @returns {Promise<boolean>} true if the lock was acquired
 */
export async function acquireInstanceLock(instanceId, staleThresholdSec = 60) {
  const { data, error } = await supabase.rpc('try_acquire_lock', {
    p_instance_id: instanceId,
    p_stale_threshold_seconds: staleThresholdSec,
  });

  if (error) throw error;
  return data;
}

/**
 * Refresh the heartbeat timestamp for this instance's lock row.
 * @param {string} instanceId
 */
export async function heartbeatLock(instanceId) {
  const { error } = await supabase
    .from('bot_instance_lock')
    .update({ heartbeat_at: new Date().toISOString() })
    .eq('id', 1)
    .eq('instance_id', instanceId);

  if (error) throw error;
}

/**
 * Release this instance's lock (set heartbeat to epoch so it's immediately stale).
 * @param {string} instanceId
 */
export async function releaseLock(instanceId) {
  const { error } = await supabase
    .from('bot_instance_lock')
    .update({ heartbeat_at: '1970-01-01T00:00:00Z' })
    .eq('id', 1)
    .eq('instance_id', instanceId);

  if (error) throw error;
}
