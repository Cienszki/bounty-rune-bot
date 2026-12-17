import { SlashCommandBuilder, EmbedBuilder, AttachmentBuilder } from 'discord.js';
import { join } from 'path';
import { readFileSync } from 'fs';
import {
  REWARDS,
  GEAR,
  GEAR_PRICE,
  GEAR_BONUS_PTS,
  shopLabelFor,
  shopAdminRoleMention,
} from '../utils/shopCatalog.js';

/** sklep.png from the assets folder, or null if missing (embed works without it). */
function buildShopAttachment() {
  try {
    const buffer = readFileSync(join(process.cwd(), 'assets', 'sklep.png'));
    return new AttachmentBuilder(buffer, { name: 'sklep.png' });
  } catch {
    return null;
  }
}

export default {
  data: new SlashCommandBuilder()
    .setName('sklep')
    .setDescription('Pokaż sklep: nagrody i uzbrojenie, które możesz kupić za Złoto'),

  async execute(interaction) {
    const description = [
      ...REWARDS.map((r) => `${r.emoji} ${shopLabelFor(r)} — ${r.price}g`),
      '-'.repeat(29),
      `**Uzbrojenie** (${GEAR_PRICE}g każdy)`,
      ...GEAR.map((g) => `${g.emoji} ${g.name}`),
      `*Każdy element uzbrojenia daje **+${GEAR_BONUS_PTS} pkt** do szansy na pokonanie Roshana.*`,
      '',
      '🛒 **Jak kupić ?**',
      'Użyj `/kup` i wybierz nagrodę. Role dostajesz automatycznie, a pozostałe nagrody odbierasz ' +
        `zgłaszając się do ${shopAdminRoleMention()}`,
    ].join('\n');

    const embed = new EmbedBuilder()
      .setColor(0xe74c3c)
      .setTitle('SKLEP BOUNTY RUNY')
      .setDescription(description);

    const reply = { embeds: [embed] };
    const attachment = buildShopAttachment();
    if (attachment) {
      embed.setThumbnail('attachment://sklep.png');
      reply.files = [attachment];
    }

    await interaction.reply(reply);
  },
};
