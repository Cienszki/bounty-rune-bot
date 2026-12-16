/**
 * Shop catalog for /nagrody and /kup.
 *
 * Entry: { id, name, price, limit, type, ... }
 *   id     – stable key stored in shop_purchases.item_id (never rename once live)
 *   limit  – rewards: how many can be sold per calendar year, across ALL players
 *            (null = unlimited). Gear: always 1 per player (enforced via bounty_users.gear).
 *   type   – 'role'   : Discord role granted automatically for `durationDays`;
 *                       the role ID comes from the env variable named in `roleEnv`
 *            'manual' : an admin hands it out; the purchase is stored as 'pending'
 *            'gear'   : equipment that raises the Roshan win chance
 *
 * To add another Discord role, add a 'role' entry with a new `roleEnv`
 * and set that variable in .env. Keep REWARDS sorted by price (ascending).
 * Discord allows at most 25 choices in /kup (REWARDS + GEAR together).
 */

export const REWARDS = [
  { id: 'role7d', name: 'Rola na 7 dni', price: 50, limit: null, type: 'role', durationDays: 7, roleEnv: 'SHOP_ROLE_7D_ID' },
  { id: 'shoutout', name: 'Shoutout w Basherze', price: 150, limit: 5, type: 'manual' },
  { id: 'dota_item', name: 'Item do Dota 2 (do 15 zł)', price: 150, limit: 3, type: 'manual' },
  { id: 'coaching', name: 'Sesja coachingowa', price: 200, limit: 5, type: 'manual' },
  { id: 'role_legendary', name: 'Rola legendarna na 30 dni', price: 250, limit: null, type: 'role', durationDays: 30, roleEnv: 'SHOP_ROLE_LEGENDARY_ID' },
  { id: 'role_premium', name: 'Rola premium subskrybenta na 30 dni', price: 250, limit: null, type: 'role', durationDays: 30, roleEnv: 'SHOP_ROLE_PREMIUM_ID' },
  { id: 'emoji', name: 'Własne emoji', price: 250, limit: 2, type: 'manual' },
  { id: 'sticker', name: 'Własny sticker', price: 250, limit: 2, type: 'manual' },
  { id: 'food_discount', name: 'Zniżka na jedzenie', price: 300, limit: 2, type: 'manual' },
  { id: 'pizza', name: 'Pizza (ok. 50 zł)', price: 1000, limit: 2, type: 'manual' },
  { id: 'steam', name: 'Karta Steam (do 50 zł)', price: 1000, limit: 1, type: 'manual' },
];

export const GEAR_PRICE = 175;
/** Percentage points added to the Roshan win chance per owned gear piece. */
export const GEAR_BONUS_PTS = 2;

export const GEAR = [
  { id: 'sword', name: 'Miecz', emoji: '🗡️' },
  { id: 'armor', name: 'Zbroja', emoji: '🛡️' },
  { id: 'helmet', name: 'Hełm', emoji: '⛑️' },
  { id: 'boots', name: 'Buty', emoji: '🥾' },
  { id: 'blessing', name: 'Błogosławieństwo', emoji: '✨' },
].map((g) => ({ ...g, price: GEAR_PRICE, limit: 1, type: 'gear' }));

export const ALL_ITEMS = [...REWARDS, ...GEAR];

/** @param {string} id */
export function getItem(id) {
  return ALL_ITEMS.find((item) => item.id === id) ?? null;
}

/** Discord role ID for a 'role' item, or null if its env variable isn't set. */
export function roleIdFor(item) {
  return (item.roleEnv && process.env[item.roleEnv]?.trim()) || null;
}

/** Roshan bonus in percentage points for a player's gear list. */
export function gearBonusPts(gear) {
  const owned = new Set(gear ?? []);
  return GEAR.filter((g) => owned.has(g.id)).length * GEAR_BONUS_PTS;
}

/** Who players contact to collect manual rewards. */
export function shopAdminMention() {
  const id = process.env.SHOP_ADMIN_USER_ID?.trim();
  return id ? `<@${id}>` : '@sato';
}
