import { SlashCommandBuilder } from 'discord.js';
import { tryDeductGold, addGold, tryClaimGive, releaseGiveClaim } from '../db/queries.js';
import { log, error } from '../utils/logger.js';
import { getSetting } from '../utils/settings.js';
import { zlotoAmount } from '../utils/currency.js';

export default {
  data: new SlashCommandBuilder()
    .setName('send')
    .setDescription('Wyślij część swojego Złota innemu użytkownikowi (pobierany jest podatek)')
    .addUserOption((option) =>
      option
        .setName('user')
        .setDescription('Odbiorca')
        .setRequired(true)
    )
    .addIntegerOption((option) =>
      option
        .setName('amount')
        .setDescription('Ilość Złota do przekazania')
        .setRequired(true)
        .setMinValue(2)
    ),

  async execute(interaction) {
    const giver = interaction.user;
    const target = interaction.options.getUser('user', true);
    const amount = interaction.options.getInteger('amount', true);

    // Validation (private)
    if (target.id === giver.id) {
      await interaction.reply({ content: 'Nie możesz dać Złota samemu sobie.', ephemeral: true });
      return;
    }

    if (target.bot) {
      await interaction.reply({ content: 'Nie możesz przekazać Złota botowi.', ephemeral: true });
      return;
    }

    // Tax: at least 1 Gold whenever the rate is above 0; the recipient gets the rest
    const taxPercent = getSetting('send_tax_percent');
    const tax = taxPercent > 0 ? Math.max(1, Math.floor((amount * taxPercent) / 100)) : 0;
    const received = amount - tax;

    if (received < 1) {
      await interaction.reply({
        content: `Za mała kwota — po odliczeniu podatku (${taxPercent}%) odbiorca nie dostałby nic.`,
        ephemeral: true,
      });
      return;
    }

    // Public reply: everyone sees the transfer
    await interaction.deferReply();

    // Errors are private: drop the public placeholder and tell only the giver
    const fail = async (content) => {
      await interaction.deleteReply().catch(() => {});
      await interaction.followUp({ content, ephemeral: true });
    };

    // Weekly limit: claim the giver's slot atomically *before* moving any gold
    const cooldownDays = getSetting('give_cooldown_days');
    let claimed = false;
    let deducted = false;

    try {
      if (cooldownDays > 0) {
        const nextAllowed = await tryClaimGive(giver.id, cooldownDays * 86400);
        if (nextAllowed) {
          const ts = Math.floor(nextAllowed.getTime() / 1000);
          const period = cooldownDays === 1 ? '1 dzień' : `${cooldownDays} dni`;
          await fail(
            `Możesz przekazać złoto tylko raz na ${period}, czyli dopiero po: <t:${ts}:F> (<t:${ts}:R>).`
          );
          return;
        }
        claimed = true;
      }

      deducted = await tryDeductGold(giver.id, amount);

      if (!deducted) {
        if (claimed) await releaseGiveClaim(giver.id).catch(() => {});
        await fail('Hej, nie masz tyle Złota.');
        return;
      }

      await addGold(target.id, received);

      log(`Send: ${giver.id} -> ${target.id}, amount=${amount}, tax=${tax}, received=${received}`);

      const taxLine = tax > 0
        ? `\n💸 Podatek ${taxPercent}%: **${zlotoAmount(tax)}**. Odbiorca otrzymał **${zlotoAmount(received)}**.`
        : '';

      await interaction.editReply({
        content: `<@${giver.id}> przekazał **${zlotoAmount(amount)}** użytkownikowi <@${target.id}>! 🤝${taxLine}`,
      });
    } catch (err) {
      error('Error executing /send:', err.message);
      // Nothing was transferred, so don't burn the user's weekly slot
      if (claimed && !deducted) await releaseGiveClaim(giver.id).catch(() => {});
      await fail(`❌ Wystąpił błąd podczas przekazywania Złota: ${err.message}`);
    }
  },
};
