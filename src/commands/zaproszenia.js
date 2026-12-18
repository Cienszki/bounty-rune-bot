import { SlashCommandBuilder } from 'discord.js';
import { getInviteStats } from '../db/queries.js';
import { getSetting } from '../utils/settings.js';
import { zlotoAmount } from '../utils/currency.js';
import { error } from '../utils/logger.js';

// Player-facing: only pending and paid invites are shown. Skipped invites,
// their reasons and the account-age rule must never appear here.

const DAY_MS = 86_400_000;

const unix = (ms) => Math.floor(ms / 1000);

function payoutRule(delayDays) {
  if (delayDays === 0) return 'wypłacane zaraz po dołączeniu tej osoby';
  return `wypłacane po ${delayDays === 1 ? '1 dniu' : `${delayDays} dniach`} jej pobytu na serwerze`;
}

function nearestPayout(stats, delayDays, weeklyCap) {
  if (stats.pendingCount === 0) return '';
  if (stats.paidLast7Days >= weeklyCap) return ' (kolejna wypłata po zwolnieniu tygodniowego limitu)';
  const due = stats.oldestPendingJoinedAt.getTime() + delayDays * DAY_MS;
  return due > Date.now()
    ? ` (najbliższa: <t:${unix(due)}:f>, <t:${unix(due)}:R>)`
    : ' (najbliższa: w ciągu 30 minut)';
}

export default {
  data: new SlashCommandBuilder()
    .setName('zaproszenia')
    .setDescription('Sprawdź, ile Złota zarobiłeś za zapraszanie nowych osób na serwer'),

  async execute(interaction) {
    await interaction.deferReply({ ephemeral: true });

    try {
      const stats = await getInviteStats(interaction.user.id);
      const reward = getSetting('invite_reward');
      const delayDays = getSetting('invite_delay_days');
      const weeklyCap = getSetting('invite_weekly_cap');

      const rule =
        reward > 0
          ? `ℹ️ Za każdą osobę, którą zaprosisz na serwer, dostajesz **${zlotoAmount(reward)}**, ` +
            `${payoutRule(delayDays)} (jedna nagroda za każdą zaproszoną osobę).`
          : 'ℹ️ Nagrody za zaproszenia są obecnie wyłączone.';

      await interaction.editReply({
        content: [
          '📨 **Twoje zaproszenia**',
          `⏳ Czekają na wypłatę: **${stats.pendingCount}**${nearestPayout(stats, delayDays, weeklyCap)}`,
          `📅 Wypłaty w ostatnich 7 dniach: **${stats.paidLast7Days}/${weeklyCap}**`,
          `💰 Łącznie zarobione: **${zlotoAmount(stats.totalPaid)}**`,
          '',
          rule,
        ].join('\n'),
      });
    } catch (err) {
      error('Error in /zaproszenia:', err.message);
      await interaction.editReply({ content: '❌ Nie udało się pobrać statystyk zaproszeń. Spróbuj ponownie później.' });
    }
  },
};
