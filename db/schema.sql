-- Bounty Rune Bot database schema
-- Run this SQL in your Supabase SQL editor to create all tables and functions.

-- ============================================================
-- Table: gold balances
-- ============================================================
CREATE TABLE IF NOT EXISTS bounty_users (
  user_id   TEXT PRIMARY KEY,
  gold      INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================
-- Function: atomic gold increment (race-safe via upsert)
-- ============================================================
CREATE OR REPLACE FUNCTION increment_gold(p_user_id TEXT, p_amount INTEGER)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_new_gold INTEGER;
BEGIN
  INSERT INTO bounty_users (user_id, gold, updated_at)
  VALUES (p_user_id, GREATEST(p_amount, 0), NOW())
  ON CONFLICT (user_id)
  DO UPDATE SET
    gold = GREATEST(bounty_users.gold + p_amount, 0),
    updated_at = NOW()
  WHERE bounty_users.user_id = p_user_id
  RETURNING bounty_users.gold INTO v_new_gold;

  RETURN v_new_gold;
END;
$$;

-- ============================================================
-- Table: scheduler state (persisted across restarts)
-- Singleton row (id = 1) holding the next scheduled spawn time.
-- ============================================================
CREATE TABLE IF NOT EXISTS bounty_schedule (
  id             INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  next_spawn_at  TIMESTAMPTZ NOT NULL
);

-- ============================================================
-- Function: atomic gold deduction (race-safe via row lock)
-- Returns TRUE if the user had sufficient funds and deducted,
-- FALSE if they didn't exist or had insufficient gold.
-- Uses FOR UPDATE row locking so concurrent deductions can't
-- both succeed and push the balance negative.
-- ============================================================
CREATE OR REPLACE FUNCTION try_deduct_gold(p_user_id TEXT, p_amount INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_current_gold INTEGER;
BEGIN
  SELECT gold INTO v_current_gold FROM bounty_users WHERE user_id = p_user_id FOR UPDATE;

  IF v_current_gold IS NULL OR v_current_gold < p_amount THEN
    RETURN FALSE;
  END IF;

  UPDATE bounty_users
  SET gold = gold - p_amount, updated_at = NOW()
  WHERE user_id = p_user_id;

  RETURN TRUE;
END;
$$;

-- ============================================================
-- Table: bot instance lock (prevents duplicate schedulers)
-- Singleton row (id = 1). Used with the try_acquire_lock function
-- to ensure only one bot instance runs the scheduler at a time.
-- ============================================================
CREATE TABLE IF NOT EXISTS bot_instance_lock (
  id           INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  instance_id  TEXT NOT NULL,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================
-- Function: try to acquire the instance lock
-- Returns TRUE if this instance got the lock (either no prior
-- lock existed, or the prior lock was stale), FALSE if another
-- instance is still alive.
-- ============================================================
CREATE OR REPLACE FUNCTION try_acquire_lock(
  p_instance_id            TEXT,
  p_stale_threshold_seconds INTEGER DEFAULT 60
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_heartbeat_at TIMESTAMPTZ;
BEGIN
  SELECT heartbeat_at INTO v_heartbeat_at FROM bot_instance_lock WHERE id = 1;

  IF v_heartbeat_at IS NULL THEN
    INSERT INTO bot_instance_lock (id, instance_id, started_at, heartbeat_at)
    VALUES (1, p_instance_id, NOW(), NOW());
    RETURN TRUE;
  END IF;

  IF v_heartbeat_at < NOW() - (p_stale_threshold_seconds::TEXT || ' seconds')::INTERVAL THEN
    UPDATE bot_instance_lock
    SET instance_id  = p_instance_id,
        started_at   = NOW(),
        heartbeat_at = NOW()
    WHERE id = 1;
    RETURN TRUE;
  END IF;

  RETURN FALSE;
END;
$$;

-- ============================================================
-- Profile stats (migration: safe to re-run)
-- bounties_collected: Bounty Runes claimed
-- roshans_killed: Roshan fights won (counted per party member)
-- ============================================================
ALTER TABLE bounty_users ADD COLUMN IF NOT EXISTS bounties_collected INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bounty_users ADD COLUMN IF NOT EXISTS roshans_killed INTEGER NOT NULL DEFAULT 0;

-- Atomic stat increment. p_stat must be 'bounties_collected' or 'roshans_killed'.
CREATE OR REPLACE FUNCTION increment_stat(p_user_id TEXT, p_stat TEXT, p_amount INTEGER DEFAULT 1)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  IF p_stat NOT IN ('bounties_collected', 'roshans_killed') THEN
    RAISE EXCEPTION 'Unknown stat: %', p_stat;
  END IF;

  INSERT INTO bounty_users (user_id, gold, bounties_collected, roshans_killed, updated_at)
  VALUES (
    p_user_id, 0,
    CASE WHEN p_stat = 'bounties_collected' THEN p_amount ELSE 0 END,
    CASE WHEN p_stat = 'roshans_killed' THEN p_amount ELSE 0 END,
    NOW()
  )
  ON CONFLICT (user_id) DO UPDATE SET
    bounties_collected = bounty_users.bounties_collected
      + CASE WHEN p_stat = 'bounties_collected' THEN p_amount ELSE 0 END,
    roshans_killed = bounty_users.roshans_killed
      + CASE WHEN p_stat = 'roshans_killed' THEN p_amount ELSE 0 END,
    updated_at = NOW();
END;
$$;

-- ============================================================
-- Runtime settings changed from Discord (key/value, numeric)
-- ============================================================
CREATE TABLE IF NOT EXISTS bot_settings (
  key        TEXT PRIMARY KEY,
  value      DOUBLE PRECISION NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================
-- /give weekly limit (migration: safe to re-run)
-- last_give_at: when the user last transferred gold to someone
-- ============================================================
ALTER TABLE bounty_users ADD COLUMN IF NOT EXISTS last_give_at TIMESTAMPTZ;

-- Atomically claim the user's /give slot.
-- Returns NULL if the slot was claimed (transfer allowed, last_give_at = now),
-- or the timestamp when the user may give again if still on cooldown.
CREATE OR REPLACE FUNCTION try_claim_give(p_user_id TEXT, p_cooldown_seconds INTEGER)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_last TIMESTAMPTZ;
  v_window INTERVAL := make_interval(secs => p_cooldown_seconds);
BEGIN
  INSERT INTO bounty_users (user_id, gold, updated_at)
  VALUES (p_user_id, 0, NOW())
  ON CONFLICT (user_id) DO NOTHING;

  SELECT last_give_at INTO v_last FROM bounty_users WHERE user_id = p_user_id FOR UPDATE;

  IF v_last IS NOT NULL AND v_last > NOW() - v_window THEN
    RETURN v_last + v_window;
  END IF;

  UPDATE bounty_users SET last_give_at = NOW() WHERE user_id = p_user_id;
  RETURN NULL;
END;
$$;

-- Release the slot again (used when the transfer didn't actually happen).
CREATE OR REPLACE FUNCTION release_give_claim(p_user_id TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  UPDATE bounty_users SET last_give_at = NULL WHERE user_id = p_user_id;
END;
$$;

-- ============================================================
-- Shop: /kup, /nagrody, gear for Roshan (migration: safe to re-run)
-- ============================================================

-- Gear pieces the player owns (ids from src/utils/shopCatalog.js GEAR)
ALTER TABLE bounty_users ADD COLUMN IF NOT EXISTS gear TEXT[] NOT NULL DEFAULT '{}';

-- Every purchase. status: 'delivered' (role, gear), 'pending' (manual,
-- waits for an admin), 'refunded' (gold returned, not counted in limits).
CREATE TABLE IF NOT EXISTS shop_purchases (
  id           BIGSERIAL PRIMARY KEY,
  user_id      TEXT NOT NULL,
  item_id      TEXT NOT NULL,
  price        INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'delivered',
  purchased_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  fulfilled_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS shop_purchases_item_idx ON shop_purchases (item_id, purchased_at);

-- Timed Discord roles bought in the shop. removed_at is set once the bot
-- took the role away (or the member/role no longer exists).
CREATE TABLE IF NOT EXISTS role_grants (
  id         BIGSERIAL PRIMARY KEY,
  user_id    TEXT NOT NULL,
  item_id    TEXT NOT NULL,
  role_id    TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  removed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS role_grants_active_idx ON role_grants (expires_at) WHERE removed_at IS NULL;

-- Automatic Roshan scheduler state (singleton row, like bounty_schedule)
CREATE TABLE IF NOT EXISTS roshan_schedule (
  id             INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  next_spawn_at  TIMESTAMPTZ NOT NULL
);

-- Atomic purchase. Returns 'ok:<purchase_id>' | 'no_funds' | 'limit_reached' | 'already_owned'.
-- p_limit:    max sales of this item in the current calendar year (Europe/Warsaw)
--             across all players, refunds excluded; NULL = unlimited.
-- p_gear_key: gear id to add to bounty_users.gear (one per player); NULL for non-gear.
-- The advisory lock serialises purchases of the same item, so two players
-- can't both buy the last unit; the row lock guards the buyer's balance.
CREATE OR REPLACE FUNCTION shop_purchase(
  p_user_id  TEXT,
  p_item_id  TEXT,
  p_price    INTEGER,
  p_limit    INTEGER,
  p_status   TEXT,
  p_gear_key TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_gold INTEGER;
  v_gear TEXT[];
  v_sold INTEGER;
  v_id   BIGINT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('shop_purchase:' || p_item_id));

  IF p_limit IS NOT NULL THEN
    SELECT COUNT(*) INTO v_sold
    FROM shop_purchases
    WHERE item_id = p_item_id
      AND status <> 'refunded'
      AND purchased_at >= (date_trunc('year', NOW() AT TIME ZONE 'Europe/Warsaw') AT TIME ZONE 'Europe/Warsaw');

    IF v_sold >= p_limit THEN
      RETURN 'limit_reached';
    END IF;
  END IF;

  SELECT gold, gear INTO v_gold, v_gear FROM bounty_users WHERE user_id = p_user_id FOR UPDATE;

  IF p_gear_key IS NOT NULL AND p_gear_key = ANY(COALESCE(v_gear, '{}')) THEN
    RETURN 'already_owned';
  END IF;

  IF v_gold IS NULL OR v_gold < p_price THEN
    RETURN 'no_funds';
  END IF;

  UPDATE bounty_users
  SET gold = gold - p_price,
      gear = CASE WHEN p_gear_key IS NULL THEN gear ELSE array_append(gear, p_gear_key) END,
      updated_at = NOW()
  WHERE user_id = p_user_id;

  INSERT INTO shop_purchases (user_id, item_id, price, status)
  VALUES (p_user_id, p_item_id, p_price, p_status)
  RETURNING id INTO v_id;

  RETURN 'ok:' || v_id;
END;
$$;

-- Undo a purchase: gold back, purchase marked 'refunded', gear piece removed.
-- (Gear purchases store the gear id as item_id; other item ids never appear
-- in bounty_users.gear, so array_remove is a no-op for them.)
-- Returns FALSE if the purchase doesn't exist or was already refunded.
CREATE OR REPLACE FUNCTION shop_refund(p_purchase_id BIGINT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_user_id TEXT;
  v_item_id TEXT;
  v_price   INTEGER;
  v_status  TEXT;
BEGIN
  SELECT user_id, item_id, price, status INTO v_user_id, v_item_id, v_price, v_status
  FROM shop_purchases WHERE id = p_purchase_id FOR UPDATE;

  IF v_user_id IS NULL OR v_status = 'refunded' THEN
    RETURN FALSE;
  END IF;

  UPDATE shop_purchases SET status = 'refunded' WHERE id = p_purchase_id;

  UPDATE bounty_users
  SET gold = gold + v_price,
      gear = array_remove(gear, v_item_id),
      updated_at = NOW()
  WHERE user_id = v_user_id;

  RETURN TRUE;
END;
$$;

-- ============================================================
-- Invite rewards (migration: safe to re-run)
-- One row per invited person, ever (rejoining never adds a second one).
-- status: 'pending' (waiting for the stay period / weekly cap),
--         'paid', 'skipped' (reason says why; visible to admins only)
-- ============================================================
CREATE TABLE IF NOT EXISTS invite_rewards (
  invitee_id  TEXT PRIMARY KEY,
  inviter_id  TEXT NOT NULL,
  invite_code TEXT,
  joined_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status      TEXT NOT NULL DEFAULT 'pending',
  reason      TEXT,
  amount      INTEGER,
  paid_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS invite_rewards_inviter_idx ON invite_rewards (inviter_id, status, paid_at);
CREATE INDEX IF NOT EXISTS invite_rewards_due_idx ON invite_rewards (joined_at) WHERE status = 'pending';

-- Pay one pending invite reward. Returns 'paid' | 'cap_reached' | 'not_pending'.
-- The advisory lock on the inviter serialises payouts, so the weekly cap
-- (paid rows in the last 7 days) can't be exceeded by concurrent calls.
-- On 'cap_reached' the row stays pending and is retried later.
CREATE OR REPLACE FUNCTION pay_invite_reward(p_invitee TEXT, p_amount INTEGER, p_weekly_cap INTEGER)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_inviter TEXT;
  v_status  TEXT;
  v_paid    INTEGER;
BEGIN
  SELECT inviter_id INTO v_inviter FROM invite_rewards WHERE invitee_id = p_invitee;
  IF v_inviter IS NULL THEN
    RETURN 'not_pending';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('invite_reward:' || v_inviter));

  SELECT status INTO v_status FROM invite_rewards WHERE invitee_id = p_invitee FOR UPDATE;
  IF v_status IS DISTINCT FROM 'pending' THEN
    RETURN 'not_pending';
  END IF;

  SELECT COUNT(*) INTO v_paid
  FROM invite_rewards
  WHERE inviter_id = v_inviter
    AND status = 'paid'
    AND paid_at > NOW() - INTERVAL '7 days';

  IF v_paid >= p_weekly_cap THEN
    RETURN 'cap_reached';
  END IF;

  INSERT INTO bounty_users (user_id, gold, updated_at)
  VALUES (v_inviter, GREATEST(p_amount, 0), NOW())
  ON CONFLICT (user_id) DO UPDATE SET
    gold = GREATEST(bounty_users.gold + p_amount, 0),
    updated_at = NOW();

  UPDATE invite_rewards
  SET status = 'paid', amount = p_amount, paid_at = NOW()
  WHERE invitee_id = p_invitee;

  RETURN 'paid';
END;
$$;
