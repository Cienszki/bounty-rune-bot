import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { REWARDS, GEAR, GEAR_PRICE, GEAR_BONUS_PTS, shopAdminMention } from '../utils/shopCatalog.js';

export default {
  data: new SlashCommandBuilder()
    .setName('nagrody')
    .setDescription('Pokaż nagrody i uzbrojenie, które możesz kupić za Gold'),

  async execute(interaction) {
    const rewards = [...REWARDS]
      .sort((a, b) => a.price - b.price)
      .map((r) => `**${r.name}** — ${r.price} Golda`)
      .join('\n');

    const gear =
      GEAR.map((g) => `${g.emoji} **${g.name}**`).join('\n') +
      `\n\n${GEAR_PRICE} Golda za element. Każdy daje **+${GEAR_BONUS_PTS} pkt** do szansy na pokonanie Roshana.`;

    const embed = new EmbedBuilder()
      .setColor(0xf1c40f)
      .setTitle('🏪 Sklep Bounty')
      .addFields(
        { name: '🎁 Nagrody', value: rewards },
        { name: '⚔️ Uzbrojenie', value: gear },
        {
          name: '🛒 Jak kupić',
          value:
            'Użyj `/kup` i wybierz nagrodę. Gold jest pobierany od razu. ' +
            'Role dostajesz automatycznie na czas trwania, pozostałe nagrody odbierasz ' +
            `zgłaszając się do admina ${shopAdminMention()}`,
        }
      );

    await interaction.reply({ embeds: [embed] });
  },
};
