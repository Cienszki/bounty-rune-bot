import { SlashCommandBuilder } from 'discord.js';
import {
  shopPurchase,
  shopRefund,
  getActiveRoleGrant,
  upsertRoleGrant,
  getUserStats,
} from '../db/queries.js';
import { log, error } from '../utils/logger.js';
import { sendAdminLog } from '../utils/adminLog.js';
import { zlotoAmount } from '../utils/currency.js';
import {
  REWARDS,
  GEAR,
  getItem,
  roleIdFor,
  gearBonusPts,
  shopAdminMention,
} from '../utils/shopCatalog.js';

const DAY_MS = 86_400_000;

// Discord allows max 25 choices; REWARDS + GEAR must stay within that.
const CHOICES = [
  ...REWARDS.map((r) => ({ name: `${r.name} — ${zlotoAmount(r.price)}`, value: r.id })),
  ...GEAR.map((g) => ({ name: `Uzbrojenie: ${g.name} — ${zlotoAmount(g.price)}`, value: g.id })),
];

const FAIL_MESSAGES = {
  no_funds: 'Nie masz tyle Złota.',
  limit_reached: 'Ta nagroda jest wyprzedana na ten rok.',
  already_owned: 'Masz już ten element.',
};

// Users with a purchase in progress, so a double click can't race itself.
const buying = new Set();

const unix = (date) => Math.floor(date.getTime() / 1000);

/**
 * Give the gold back. On failure, alert admins so it can be done by hand.
 * @returns {Promise<boolean>} true if refunded
 */
async function refund(client, purchaseId, userId, item) {
  try {
    await shopRefund(purchaseId);
    log(`Shop: refunded purchase #${purchaseId} (${item.id}) for ${userId}`);
    return true;
  } catch (err) {
    error(`Shop CRITICAL: refund of purchase #${purchaseId} failed:`, err.message);
    await sendAdminLog(
      client,
      `⚠️ Nie udało się zwrócić Złota za zakup **#${purchaseId}** (<@${userId}>, ${item.name}, ${zlotoAmount(item.price)}). Zrób to ręcznie.`
    );
    return false;
  }
}

function refundedText(refunded, purchaseId) {
  return refunded
    ? 'Złoto zostało zwrócone.'
    : `Zwrot Złota się nie udał, zgłoś się do admina ${shopAdminMention()} (zakup #${purchaseId}).`;
}

/**
 * Grant the Discord role and record (or extend) its expiry.
 * @returns {Promise<string|null>} line for the public reply, or null if it failed
 *   (the gold has then been refunded and the user told privately)
 */
async function deliverRole(interaction, item, roleId, purchaseId, fail) {
  const { client } = interaction;
  const userId = interaction.user.id;

  let member;
  try {
    const guild = await client.guilds.fetch(process.env.DISCORD_GUILD_ID);
    member = await guild.members.fetch(userId);
    await member.roles.add(roleId, `Sklep: ${item.name} (zakup #${purchaseId})`);
  } catch (err) {
    error(`Shop: could not add role ${roleId} to ${userId}:`, err.message);
    const refunded = await refund(client, purchaseId, userId, item);
    await fail(`❌ Nie udało się nadać roli. ${refundedText(refunded, purchaseId)}`);
    return null;
  }

  let existing = null;
  try {
    // Buying a role you already have extends it instead of creating a duplicate.
    existing = await getActiveRoleGrant(userId, roleId);
    const base = existing ? new Date(existing.expires_at).getTime() : Date.now();
    const expiresAt = new Date(base + item.durationDays * DAY_MS);
    await upsertRoleGrant({ id: existing?.id, userId, itemId: item.id, roleId, expiresAt });

    return existing
      ? `🎭 Przedłużono rolę <@&${roleId}> do <t:${unix(expiresAt)}:f> (<t:${unix(expiresAt)}:R>).`
      : `🎭 Rola <@&${roleId}> aktywna do <t:${unix(expiresAt)}:f> (<t:${unix(expiresAt)}:R>).`;
  } catch (err) {
    // Without a stored expiry the role would never be taken away, so undo the sale.
    error(`Shop: could not store role grant for ${userId}:`, err.message);
    if (!existing) {
      await member.roles.remove(roleId, `Sklep: cofnięty zakup #${purchaseId}`).catch((e) =>
        error(`Shop: could not remove role ${roleId} from ${userId} after failed grant:`, e.message)
      );
    }
    const refunded = await refund(client, purchaseId, userId, item);
    await fail(`❌ Nie udało się zapisać roli. ${refundedText(refunded, purchaseId)}`);
    return null;
  }
}

export default {
  data: new SlashCommandBuilder()
    .setName('kup')
    .setDescription('Kup nagrodę lub uzbrojenie za Złoto (lista: /sklep)')
    .addStringOption((option) =>
      option
        .setName('nagroda')
        .setDescription('Co chcesz kupić')
        .setRequired(true)
        .addChoices(...CHOICES)
    ),

  async execute(interaction) {
    const userId = interaction.user.id;
    const item = getItem(interaction.options.getString('nagroda', true));

    // Validation (private, nothing charged yet)
    if (!item) {
      await interaction.reply({ content: 'Nie ma takiej nagrody. Sprawdź `/sklep`.', ephemeral: true });
      return;
    }

    const roleId = item.type === 'role' ? roleIdFor(item) : null;
    if (item.type === 'role' && !roleId) {
      await interaction.reply({ content: 'Ta rola nie jest jeszcze skonfigurowana.', ephemeral: true });
      return;
    }

    if (buying.has(userId)) {
      await interaction.reply({ content: 'Poczekaj, poprzedni zakup jeszcze się przetwarza.', ephemeral: true });
      return;
    }
    buying.add(userId);

    try {
      // Public reply: everyone sees the purchase
      await interaction.deferReply();

      // Errors are private: drop the public placeholder and tell only the buyer
      const fail = async (content) => {
        await interaction.deleteReply().catch(() => {});
        await interaction.followUp({ content, ephemeral: true });
      };

      let purchaseId;
      try {
        const result = await shopPurchase({
          userId,
          itemId: item.id,
          price: item.price,
          limit: item.type === 'gear' ? null : item.limit, // gear: 1 per player, checked via gearKey
          status: item.type === 'manual' ? 'pending' : 'delivered',
          gearKey: item.type === 'gear' ? item.id : null,
        });

        if (result.code !== 'ok') {
          await fail(FAIL_MESSAGES[result.code] ?? `❌ Zakup się nie udał (${result.code}).`);
          return;
        }
        purchaseId = result.purchaseId;
      } catch (err) {
        error('Error executing /kup:', err.message);
        await fail(`❌ Wystąpił błąd podczas zakupu: ${err.message}`);
        return;
      }

      log(`Shop: ${userId} bought ${item.id} for ${item.price}, purchase #${purchaseId}`);

      let extra;
      if (item.type === 'role') {
        extra = await deliverRole(interaction, item, roleId, purchaseId, fail);
        if (!extra) return;
      } else if (item.type === 'gear') {
        try {
          const { gear } = await getUserStats(userId);
          extra = `⚔️ Twój bonus do Roshana: **+${gearBonusPts(gear)} pkt**.`;
        } catch (err) {
          // The purchase went through; only the summary line is missing.
          error('Shop: could not read gear after purchase:', err.message);
          extra = '⚔️ Element dodany do uzbrojenia (sprawdź `/bounty`).';
        }
      } else {
        extra = `📩 Zgłoś się do admina ${shopAdminMention()} po odbiór. Numer zakupu: **#${purchaseId}**.`;
        await sendAdminLog(
          interaction.client,
          `🛒 Zakup do realizacji **#${purchaseId}**: <@${userId}> kupił **${item.name}** za ${zlotoAmount(item.price)}.`
        );
      }

      await interaction.editReply({
        content: `🛒 <@${userId}> kupił **${item.name}** za ${zlotoAmount(item.price)}.\n${extra}`,
        allowedMentions: { parse: ['users'] }, // never ping the shop role
      });
    } finally {
      buying.delete(userId);
    }
  },
};
