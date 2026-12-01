'use strict';

const { EmbedBuilder, SlashCommandBuilder } = require('discord.js');

function formatDuration(totalSeconds) {
  const s = Math.floor(totalSeconds);
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (d || h) parts.push(`${h}h`);
  parts.push(`${m}m`);
  return parts.join(' ');
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check bot latency, uptime, and health'),

  async execute(interaction) {
    // Time from Discord sending the interaction to this handler running.
    const deliveryMs = Math.max(0, Date.now() - interaction.createdTimestamp);
    const gatewayMs = Math.round(interaction.client.ws.ping);

    const sentAt = Date.now();
    await interaction.deferReply({ ephemeral: true });
    const roundTripMs = Date.now() - sentAt;

    const memoryMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(0);
    const embed = new EmbedBuilder()
      .setTitle('🏓 Pong')
      .setColor(0x57F287)
      .addFields(
        { name: 'Gateway heartbeat', value: gatewayMs >= 0 ? `${gatewayMs} ms` : 'Not connected yet', inline: true },
        { name: 'Interaction delivery', value: `${deliveryMs} ms`, inline: true },
        { name: 'Reply round trip', value: `${roundTripMs} ms`, inline: true },
        { name: 'Uptime', value: formatDuration(process.uptime()), inline: true },
        { name: 'Memory (RSS)', value: `${memoryMb} MB`, inline: true },
        { name: 'Commands loaded', value: String(interaction.client.commands?.size ?? 0), inline: true },
      )
      .setTimestamp();

    return interaction.editReply({ embeds: [embed] });
  },
};
