'use strict';

const { EmbedBuilder, SlashCommandBuilder } = require('discord.js');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('help')
    .setDescription('List the bot commands and what they do'),

  async execute(interaction) {
    // Generated from the loaded commands, so this list never goes stale.
    const commands = [...interaction.client.commands.values()]
      .sort((a, b) => a.data.name.localeCompare(b.data.name));

    const lines = commands.map(command => `**/${command.data.name}**: ${command.data.description}`);
    const embed = new EmbedBuilder()
      .setTitle('HF bot commands')
      .setColor(0x5865F2)
      .setDescription(clip(lines.join('\n'), 4000))
      .setFooter({ text: `${commands.length} commands loaded` });

    return interaction.reply({ embeds: [embed], ephemeral: true });
  },
};

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
