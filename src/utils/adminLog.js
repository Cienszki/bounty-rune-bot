import { log } from './logger.js';

/**
 * Post a message to ADMIN_LOG_CHANNEL_ID (if configured). Best-effort:
 * failures are logged and swallowed. Mentions render but never ping.
 * @param {import('discord.js').Client} client
 * @param {string} content
 */
export async function sendAdminLog(client, content) {
  const channelId = process.env.ADMIN_LOG_CHANNEL_ID;
  if (!channelId || !client) return;
  try {
    const channel = await client.channels.fetch(channelId);
    if (channel) await channel.send({ content, allowedMentions: { parse: [] } });
  } catch (err) {
    log('Failed to send admin log message:', err.message);
  }
}
