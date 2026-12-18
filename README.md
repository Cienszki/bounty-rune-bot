# Bounty Rune Bot

Discord bot that randomly spawns "Bounty Rune" messages into selected text channels. The first user to click the **Zbierz bounty** button earns Gold. Balances are persisted in Supabase and can be viewed via slash commands.

## Features

- **Randomized spawn schedule** — uses a Poisson/exponential-interval model so spawns happen at random times, averaging ~1 per week (configurable). The schedule is persisted in Supabase and resumes across restarts.
- **Claim button** — first click wins the gold; the button is disabled instantly and the message is deleted so only one claim succeeds.
- **Persistent Gold** — balances stored in Supabase with atomic increments to prevent race conditions.
- **Shop** — `/sklep` lists rewards, `/kup` buys them: timed Discord roles (granted and removed automatically), manual rewards handed out by an admin (yearly stock limits), and gear that raises the Roshan win chance.
- **Automatic Roshan** — besides manual `/roshan`, a Roshan lobby spawns by itself twice a month.
- **Invite rewards** — the bot works out who invited each new member (any invite link, credited to its creator) and pays the inviter Złoto after the new member has stayed for a while. Players check their stats with `/zaproszenia`.
- **Slash commands** — check balance, view leaderboard, admin commands for Gold management.
- **Duplicate instance protection** — an instance lock in the database prevents a second bot process from starting a duplicate scheduler.
- **Graceful shutdown** — SIGINT/SIGTERM stop the scheduler, release the lock, and clean up.

## Tech Stack

- Node.js (LTS) + ESM
- discord.js v14
- @supabase/supabase-js
- dotenv

## Setup

### 1. Prerequisites

- Node.js v18 or later
- A Discord application with a bot token (https://discord.com/developers/applications)
- A Supabase project (https://supabase.com)

### 2. Environment variables

Copy `.env.example` to `.env` and fill in the values:

```bash
cp .env.example .env
```

| Variable | Description |
|---|---|
| `DISCORD_TOKEN` | Bot token from Discord Developer Portal |
| `DISCORD_CLIENT_ID` | Application client ID |
| `DISCORD_GUILD_ID` | Server (guild) ID for guild-scoped command registration |
| `BOUNTY_CHANNEL_IDS` | Comma-separated list of text channel IDs where runes can spawn |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service role key (server-side, not anon key) |
| `BOUNTY_AVG_PER_WEEK` | Average spawns per week (default: 1) |
| `BOUNTY_GOLD_REWARD` | Gold awarded per claim (default: 50) |
| `BOUNTY_CLAIM_TIMEOUT_MS` | Ephemeral confirmation auto-delete delay in ms (default: 30000) |
| `ADMIN_LOG_CHANNEL_ID` | Optional: channel ID for scheduler error notifications |
| `MAX_GOLD_ADJUSTMENT` | Optional: max gold per /add or /remove command (default: 100000) |
| `BOUNTY_GIVE_COOLDOWN_DAYS` | Optional: /send limit, one transfer per this many days per user (default: 7, 0 = no limit). Requires the `last_give_at` migration in `db/schema.sql` |
| `BOUNTY_SEND_TAX_PERCENT` | Optional: /send tax in percent (0–100, default: 10). At least 1 Gold when above 0; the recipient gets the amount minus the tax |
| `ROSHAN_CHANNEL_IDS` | Optional: comma-separated channel IDs for the automatic Roshan; if empty, `BOUNTY_CHANNEL_IDS` is used |
| `SHOP_ROLE_7D_ID` / `SHOP_ROLE_LEGENDARY_ID` / `SHOP_ROLE_PREMIUM_ID` | Discord role IDs for the timed role rewards in `/kup` (7 / 30 / 30 days). A role reward can't be bought until its ID is set |
| `SHOP_ADMIN_USER_ID` | User ID of the admin who hands out manual rewards (mentioned in `/kup`; shows "@sato" if empty) |
| `SHOP_ADMIN_ROLE_ID` | ID of the admin role mentioned in `/sklep` ("zgłaszając się do …"); if empty, `SHOP_ADMIN_USER_ID` is used |
| `INVITE_EXCLUDED_AUTHOR_IDS` | Comma-separated user IDs (admins, bots) whose invites never earn a reward |
| `BOUNTY_INVITE_REWARD` | Optional: Złoto per rewarded invite (default: 10, 0 disables invite rewards) |
| `BOUNTY_INVITE_DELAY_DAYS` | Optional: days the invited person must stay before the payout (default: 7) |
| `BOUNTY_INVITE_WEEKLY_CAP` | Optional: max rewarded invites per inviter in any 7 days (default: 20); the rest wait for the next free slot |
| `BOUNTY_INVITE_MIN_ACCOUNT_AGE` | Optional: admin-only rule, see [Ustawienia zmieniane z Discorda](#ustawienia-zmieniane-z-discorda) |
| `BOUNTY_DUEL_STAKE` | Optional: base gold stake per player in /duel (default: 50); the real stake is rolled after acceptance (x1/x2/x4/x6 or VA BANK) |
| `BOUNTY_ROSHAN_ENTRY` | Optional: entry fee per player in /roshan (default: 50). Paid when the fight starts, never refunded; a lost fight costs only this fee |
| `BOUNTY_ROSHAN_GOLD` | Optional: gold prize pool in /roshan, split among the party (default: 660). The per-player share is rounded up (pool / party size), so with a pool that doesn't divide evenly the total payout can slightly exceed the pool. |
| `BOUNTY_ROSHAN_DEATH_CHANCE` | Optional: chance in percent (default: 5, 0 disables) that after a won /roshan fight one random player dies and gets no reward; the pool is then split among the survivors |
| `BOUNTY_ROSHAN_CHANCE_3` / `_4` / `_5` | Optional: /roshan win chance in percent for 3/4/5 players (defaults: 20/28/38) |
| `BOUNTY_ROSHAN_LOBBY_TIMEOUT_MIN` | Optional: minutes before an unfilled /roshan lobby expires (default: 10) |

### 3. Database

Run the SQL in `db/schema.sql` in your Supabase SQL editor. This creates all required tables and functions:

| Table | Purpose |
|---|---|
| `bounty_users` | User gold balances |
| `bounty_schedule` | Persisted next-spawn timestamp (singleton row) |
| `bot_instance_lock` | Instance lock for duplicate-process prevention (singleton row) |
| `shop_purchases` | Every `/kup` purchase (`delivered`, `pending` for manual rewards, `refunded`) |
| `role_grants` | Timed shop roles and when they expire |
| `roshan_schedule` | Persisted next automatic Roshan spawn (singleton row) |
| `invite_rewards` | One row per invited person: inviter, invite code, `pending` / `paid` / `skipped` (+ reason) |

`bounty_users.gear` holds the gear pieces each player owns.

| Function | Purpose |
|---|---|
| `increment_gold` | Atomic gold increment/decrement with 0-floor clamping |
| `try_deduct_gold` | Atomic gold deduction with row-level locking (returns false if insufficient) |
| `try_acquire_lock` | Atomic instance lock acquire with stale-threshold check |
| `shop_purchase` | Atomic purchase: yearly stock limit, gear ownership, gold deduction and purchase row in one transaction |
| `shop_refund` | Return the gold for a purchase, mark it `refunded`, remove the gear piece |
| `pay_invite_reward` | Atomic invite payout: checks the row is pending and the inviter's weekly cap, credits the Złoto |

The file is safe to re-run: new parts are added with `IF NOT EXISTS` / `CREATE OR REPLACE`.

### 4. Install dependencies

```bash
npm install
```

### 5. Register slash commands

```bash
npm run deploy
```

This registers all 10 slash commands to your test guild (guild-scoped for instant updates).

### 6. Start the bot

```bash
npm start        # Production
npm run dev      # Development (with nodemon auto-restart)
```

## Slash Commands

| Command | Description |
|---|---|
| `/bounty [user]` | Publiczny profil gracza: Gold, zebrane Bounty, zabite Roshany oraz uzbrojenie (✅/❌ dla 5 elementów i bonus do Roshana) |
| `/sklep` | Sklep: lista nagród i uzbrojenia z cenami (miniatura z `assets/sklep.png`, jeśli plik istnieje) |
| `/kup <nagroda>` | Kup nagrodę lub element uzbrojenia. Gold pobierany od razu. Role nadawane automatycznie na czas trwania (ponowny zakup przedłuża), pozostałe nagrody wydaje admin |
| `/bountyrank` | Top 10 leaderboard |
| `/resetglobal` | (Admin) Reset all users' Gold to 0 |
| `/reset <user>` | (Admin) Reset a specific user's Gold to 0 |
| `/add <user> <gold>` | (Admin) Add Gold to a user |
| `/remove <user> <gold>` | (Admin) Remove Gold from a user (won't go below 0) |
| `/rerollschedule` | (Admin) Clear the persisted schedule and recompute the next Bounty Rune spawn time using the current `BOUNTY_AVG_PER_WEEK` value |
| `/send <user> <amount>` | Wyślij część swojego Golda innemu użytkownikowi (min. 2). Pobierany jest podatek (`/send_tax_percent`, domyślnie 10%, min. 1 Gold), odbiorca dostaje resztę. Limit: 1 przelew na tydzień, patrz `/give_cooldown_days` |
| `/duel <user>` | Wyzwij innego użytkownika na pojedynek o Gold. Stawka jest losowana kostką k100 po akceptacji: 1–50 → x1, 51–75 → x2, 76–90 → x4, 91–99 → x6 bazowej stawki (BOUNTY_DUEL_STAKE), 100 → **VA BANK** (cały portfel uboższego gracza). Stawka nigdy nie przekracza portfela uboższego gracza, a obaj płacą tyle samo. Zwycięzca dostaje 2× stawka |
| `/next` | Sprawdź kiedy pojawi się następna Bounty Runa (odczyt tylko, brak efektów ubocznych) |
| `/bounty_settings` | (Admin) Podsumowanie wszystkich ustawień w jednym embedzie |
| `/bounty_gold_reward [value]` | (Admin) Nagroda za Bounty Runę w Gold; bez argumentu pokazuje aktualną wartość |
| `/bounty_avg_per_week [value]` | (Admin) Średnia liczba spawnów na tydzień; od razu przelicza termin następnej runy |
| `/bounty_claim_timeout [value]` | (Admin) Po ilu sekundach znika potwierdzenie zebrania runy |
| `/give_cooldown_days [value]` | (Admin) Co ile dni gracz może użyć `/send` (domyślnie 7, 0 = bez limitu) |
| `/send_tax_percent [value]` | (Admin) Podatek od `/send` w % (0–100, domyślnie 10) |
| `/bounty_duel_stake [value]` | (Admin) Stawka w /duel (na gracza) |
| `/roshan_entry [value]` | (Admin) Wpisowe do walki z Roshanem (na gracza) |
| `/roshan_gold [value]` | (Admin) Pula nagrody za Roshana, dzielona na drużynę |
| `/roshan_5_winchance`, `/roshan_4_winchance`, `/roshan_3_winchance [value]` | (Admin) Szansa na pokonanie Roshana w % dla 5/4/3 graczy |
| `/roshan_death_chance [value]` | (Admin) Szansa w % (domyślnie 5, 0 wyłącza), że po wygranej walce jeden losowy gracz poległ i nie dostaje nagrody — pulę dzielą ocaleni |
| `/roshan_lobby_timeout [value]` | (Admin) Po ilu minutach wygasa niezapełnione lobby Roshana |
| `/zaproszenia` | Twoje zaproszenia (widoczne tylko dla ciebie): ile osób czeka na wypłatę i kiedy najbliższa, wypłaty w ostatnich 7 dniach względem limitu, łącznie zarobione Złoto |
| `/invite_reward [value]` | (Admin) Nagroda za zaproszenie w Złocie (domyślnie 10, 0 wyłącza nagrody) |
| `/invite_delay_days [value]` | (Admin) Po ilu dniach pobytu zaproszonej osoby wypłacić nagrodę (domyślnie 7) |
| `/invite_weekly_cap [value]` | (Admin) Limit nagradzanych zaproszeń na osobę na 7 dni (domyślnie 20) |
| `/roshan` | Przywołaj Roshana: zbierz 3–5 graczy, walka z ukrytą szansą na wygraną (nagroda/kara: BOUNTY_ROSHAN_GOLD dzielone na drużynę, udział na osobę zaokrąglany w górę — przy puli niepodzielnej równo suma wypłat może lekko przekroczyć pulę) |

## Sklep i uzbrojenie

Katalog jest w `src/utils/shopCatalog.js` (nowa rola Discorda = nowy wpis `type: 'role'` z własną zmienną env). Obrazek w rogu `/sklep` to `assets/sklep.png` (opcjonalny: bez pliku embed wyświetla się bez miniatury).

- **Role** (`Rola na 7 dni`, `Rola legendarna na 30 dni`, `Rola premium subskrybenta na 30 dni`): bot nadaje rolę od razu i zapisuje termin w `role_grants`. Co 5 minut zdejmuje wygasłe role. Jeśli nadanie roli się nie uda, Gold wraca do gracza. Bot potrzebuje uprawnienia **Manage Roles**, a jego rola musi być wyżej niż role ze sklepu.
- **Nagrody wydawane ręcznie** (shoutout, item, coaching, emoji, sticker, zniżka, pizza, karta Steam): zakup ma status `pending`, gracz dostaje numer zakupu, a na `ADMIN_LOG_CHANNEL_ID` trafia wpis do realizacji. Limity sztuk liczą się na rok kalendarzowy, łącznie dla wszystkich graczy (zwroty się nie liczą).
- **Uzbrojenie** (Miecz, Zbroja, Hełm, Buty, Błogosławieństwo; 175 Golda, każdy element raz na gracza): każdy element to +2 pkt proc. Bonus drużyny w walce z Roshanem to średnia z bonusów wszystkich walczących, dodawana do bazowej szansy. Szansa i bonus nie są pokazywane w walce. `/reset` i `/resetglobal` zabierają też uzbrojenie.

## Automatyczny Roshan

Oprócz ręcznego `/roshan` bot sam otwiera lobby Roshana dwa razy w miesiącu: raz w dniach 1–14 i raz od 15. do końca miesiąca, w losowym dniu o losowej godzinie między 12:00 a 22:00 (Europe/Warsaw). Kanał jest losowany z `ROSHAN_CHANNEL_IDS` (lub `BOUNTY_CHANNEL_IDS`). Termin jest zapisany w `roshan_schedule`, więc restart go nie zmienia. Jeśli bot był wyłączony i termin minął ponad 12 godzin temu, zostaje pominięty. Jeśli na kanale trwa już lobby, spawn jest pomijany. Problemy trafiają na `ADMIN_LOG_CHANNEL_ID`. Działa tylko w instancji, która ma lock (tak jak scheduler Bounty).

## Nagrody za zaproszenia

Gracz zaprasza znajomych dowolnym linkiem zaproszenia (także zwykłym, tymczasowym). Gdy ktoś dołącza, bot porównuje liczniki użyć zaproszeń sprzed i po dołączeniu i przypisuje nową osobę twórcy linku. Link jednorazowy znika po użyciu, więc bot pamięta przez 15 s zaproszenia usunięte przez Discorda i też je dopasowuje. Dołączenia są obsługiwane po kolei. Jeśli nie da się jednoznacznie ustalić zapraszającego (vanity URL, brak uprawnień, kilka dołączeń naraz), na `ADMIN_LOG_CHANNEL_ID` trafia „Nie udało się ustalić, kto zaprosił …” i nagrody nie ma.

- Nagroda (`/invite_reward`) jest wypłacana po `/invite_delay_days` dniach pobytu zaproszonej osoby; co 30 minut bot sprawdza zaległe wypłaty.
- Jedna nagroda za każdą zaproszoną osobę, na zawsze: ponowne dołączenie tej samej osoby nic nie daje.
- Limit `/invite_weekly_cap` na zapraszającego w każdych 7 dniach; nadwyżka czeka i jest wypłacana, gdy limit się zwolni.
- Bez nagrody (status `skipped`, widoczny tylko dla adminów w logu i w tabeli): zapraszający z `INVITE_EXCLUDED_AUTHOR_IDS`, zaproszenie samego siebie, zapraszający bot, osoba lub zapraszający, którzy opuścili serwer przed wypłatą, oraz reguły tylko dla adminów (patrz [Ustawienia zmieniane z Discorda](#ustawienia-zmieniane-z-discorda)).
- Wymagania: uprawnienie bota **Manage Guild** (odczyt zaproszeń) i intent `GuildInvites` (włączony w kodzie, nie jest uprzywilejowany). Bez uprawnienia bot działa dalej i raz wysyła ostrzeżenie na kanał admina.
- Śledzenie i wypłaty działają tylko w instancji, która ma lock (tak jak schedulery).

## Reliability

- **Race-safe claims**: button is disabled as the first action, an in-memory claim set prevents double-processing, and gold is awarded atomically via a Postgres function.
- **Persistent schedule**: the next spawn time is stored in Supabase. Restarting the bot mid-wait does not reset the timer.
- **Duplicate-process guard**: on startup the bot acquires a DB lock with a 60-second stale threshold and sends a 30-second heartbeat. A second instance will refuse to start its scheduler.
- **Graceful shutdown**: SIGINT/SIGTERM stop the scheduler, release the lock, and close the Discord connection.
- **Input validation**: `/add` and `/remove` enforce a configurable upper bound (`MAX_GOLD_ADJUSTMENT`).
- **Admin alerts**: if `ADMIN_LOG_CHANNEL_ID` is set, scheduler errors are posted to that channel.

## Project Structure

```
├── db/
│   └── schema.sql              # Supabase table + function SQL
├── src/
│   ├── commands/               # One file per slash command
│   ├── db/
│   │   ├── supabaseClient.js   # Supabase client init
│   │   └── queries.js          # DB query helpers
│   ├── events/
│   │   ├── ready.js            # Client ready handler + instance lock
│   │   └── interactionCreate.js# Interaction handler (commands + buttons)
│   ├── scheduler/
│   │   ├── bountyScheduler.js  # Randomized bounty rune spawn scheduler
│   │   ├── roshanScheduler.js  # Automatic Roshan, twice a month
│   │   ├── roleExpiry.js       # Removes expired shop roles every 5 min
│   │   └── inviteRewards.js    # Pays due invite rewards every 30 min
│   ├── utils/
│   │   ├── bountyEmbed.js      # Embed + button builder
│   │   ├── heartbeat.js        # Instance lock heartbeat loop
│   │   ├── shopCatalog.js      # Shop rewards and gear (/sklep, /kup)
│   │   ├── adminLog.js         # Posts to ADMIN_LOG_CHANNEL_ID
│   │   ├── inviteTracker.js    # Works out who invited each new member
│   │   └── logger.js           # Simple logger with timestamps
│   ├── deployCommands.js       # Slash command registration script
│   └── index.js                # Bot entry point + graceful shutdown
├── .env.example
├── .gitignore
├── package.json
└── README.md
```

## License

MIT

## Ustawienia zmieniane z Discorda

Wartości powyższych komend są zapisywane w tabeli `bot_settings` (Supabase) i działają od razu, bez restartu. Kolejność: wartość ustawiona z Discorda > `.env` > domyślna. Wymaga uruchomienia sekcji `bot_settings` z `db/schema.sql`.

### Ukryta reguła zaproszeń (tylko dla adminów)

`/invite_min_account_age [value]` (env `BOUNTY_INVITE_MIN_ACCOUNT_AGE`, domyślnie **14**, 0 wyłącza): zaproszenie nie daje nagrody, jeśli konto Discord zaproszonej osoby było w chwili dołączenia młodsze niż tyle dni (status `skipped`, powód `account_too_new`, widoczny tylko w logu admina). Ta reguła nie może pojawiać się w żadnym tekście dla graczy (`/zaproszenia`, komunikaty, podpowiedzi).
