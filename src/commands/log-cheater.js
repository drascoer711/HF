const { randomUUID } = require('node:crypto');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder,
} = require('discord.js');
const { readRecords, writeRecords } = require('../store');

const REPORT_CHANNEL_ID = '1576649245770121578';
const REVIEWER_USER_ID = '1256992368477864029';
const USER_ID_PATTERN = /^(?:<@!? (\d{17,20})>|(\d{17,20}))$/;
const DM_BUTTON_PREFIX = 'cheater-report-dm:';

function cleanField(value, maxLength = 1000) {
  const text = String(value || '').trim();
  return (text || 'Not provided').slice(0, maxLength);
}

function copyableUserId(userId) {
  return `\`${String(userId)}\``;
}

function reportEmbed(record, username) {
  return new EmbedBuilder()
    .setTitle('New cheater report')
    .setColor(0xED4245)
    .addFields(
      { name: 'Reported user', value: `${cleanField(username, 200)} (<@${record.userId}>)`, inline: false },
      { name: 'User ID', value: copyableUserId(record.userId), inline: true },
      { name: 'Alt status', value: record.altStatus === 'alt' ? 'Alt (unverified)' : record.altStatus === 'not-alt' ? 'Not an alt (unverified)' : 'Unknown / not checked', inline: true },
      { name: 'Why they were reported', value: cleanField(record.cheating, 1000), inline: false },
      { name: 'Proof', value: cleanField(record.proof, 1000), inline: false },
      { name: 'Reported by', value: `<@${record.reporterId}>`, inline: true },
      { name: 'Server', value: record.guildId ? `\`${record.guildId}\`` : 'Unknown', inline: true },
    )
    .setTimestamp(new Date(record.createdAt));
}

function registerDmButtonHandler(client) {
  if (client.__cheaterReportDmHandlerRegistered) return;
  client.__cheaterReportDmHandlerRegistered = true;

  client.on('interactionCreate', async interaction => {
    if (!interaction.isButton() || !interaction.customId.startsWith(DM_BUTTON_PREFIX)) return;

    if (interaction.user.id !== REVIEWER_USER_ID) {
      await interaction.reply({ content: 'Only the designated reviewer can send this report by DM.', ephemeral: true }).catch(() => {});
      return;
    }

    await interaction.deferReply({ ephemeral: true });
    try {
      const reportId = interaction.customId.slice(DM_BUTTON_PREFIX.length);
      const record = readRecords().find(item => item.reportId === reportId);
      if (!record) {
        await interaction.editReply('This report is no longer available in the report log.');
        return;
      }

      const target = await interaction.client.users.fetch(record.userId).catch(() => null);
      const username = target?.tag || target?.username || `Unknown user (${record.userId})`;
      const reviewer = await interaction.client.users.fetch(REVIEWER_USER_ID);
      await reviewer.send({
        embeds: [reportEmbed(record, username)],
        allowedMentions: { parse: [] },
      });
      await interaction.editReply('The report details were sent to your DMs.');
    } catch (error) {
      console.error('Could not DM cheater report to reviewer:', error);
      await interaction.editReply('I could not DM the report. Check that your DMs are open and try again.').catch(() => {});
    }
  });
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('log-cheater')
    .setDescription('Log a cheater report')
    .addStringOption(option => option
      .setName('user')
      .setDescription('Discord user ID or mention (for example: 123456789012345678)')
      .setRequired(true))
    .addStringOption(option => option
      .setName('cheating')
      .setDescription('How they were cheating')
      .setRequired(true))
    .addStringOption(option => option
      .setName('proof')
      .setDescription('Optional proof link or description')
      .setRequired(false))
    .addStringOption(option => option
      .setName('alt-status')
      .setDescription('Optional alt-account status (not verified by the bot)')
      .addChoices(
        { name: 'Alt', value: 'alt' },
        { name: 'Not an alt', value: 'not-alt' },
        { name: 'Unknown / not checked', value: 'unknown' },
      )
      .setRequired(false)),

  async execute(interaction) {
    const userInput = interaction.options.getString('user', true).trim();
    const match = USER_ID_PATTERN.exec(userInput);
    if (!match) {
      await interaction.reply({
        content: 'Enter a valid Discord user ID (17–20 digits) or mention the user.',
        ephemeral: true,
      });
      return;
    }

    const userId = match[1] || match[2];
    const cheating = interaction.options.getString('cheating', true).trim().slice(0, 500);
    const proof = interaction.options.getString('proof')?.trim().slice(0, 1000) || 'No proof provided';
    const altStatus = interaction.options.getString('alt-status') || 'unknown';

    if (!cheating) {
      await interaction.reply({ content: 'Describe the cheating behavior.', ephemeral: true });
      return;
    }

    const record = {
      reportId: randomUUID(),
      userId,
      cheating,
      proof,
      altStatus,
      reporterId: interaction.user.id,
      guildId: interaction.guildId,
      createdAt: new Date().toISOString(),
    };

    try {
      const records = readRecords();
      records.push(record);
      writeRecords(records);
    } catch (error) {
      console.error('Could not save cheater report:', error);
      await interaction.reply({ content: 'The report could not be saved. Please try again later.', ephemeral: true });
      return;
    }

    registerDmButtonHandler(interaction.client);

    let reportSent = false;
    try {
      const channel = await interaction.client.channels.fetch(REPORT_CHANNEL_ID);
      if (!channel?.isTextBased() || typeof channel.send !== 'function') {
        throw new Error(`Report channel ${REPORT_CHANNEL_ID} is inaccessible or not text-based.`);
      }

      const target = await interaction.client.users.fetch(userId).catch(() => null);
      const username = target?.tag || target?.username || `Unknown user (${userId})`;
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(`${DM_BUTTON_PREFIX}${record.reportId}`)
          .setLabel('DM report to reviewer')
          .setStyle(ButtonStyle.Secondary),
      );

      await channel.send({
        embeds: [reportEmbed(record, username)],
        components: [row],
        allowedMentions: { parse: [] },
      });
      reportSent = true;
    } catch (error) {
      console.error('Could not post cheater report to report channel:', error);
    }

    const altLabel = altStatus === 'alt' ? ' (alt status: Alt)' : altStatus === 'not-alt' ? ' (alt status: Not an alt)' : '';
    await interaction.reply({
      content: `Logged a report for user ID ${copyableUserId(userId)}${altLabel}.${reportSent ? ` It was posted in <#${REPORT_CHANNEL_ID}>.` : ' The report was saved, but I could not post it to the report channel; please notify a moderator.'}`,
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
  },
};
