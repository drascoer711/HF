'use strict';

const { randomUUID } = require('node:crypto');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');
const { archiveRecords, readRecords, updateRecords } = require('../store');
const { isModerator } = require('../report-model');

const PREFIX = 'removecheater';
const USER_ID_PATTERN = /^(?:<@!?(\d{17,20})>|(\d{17,20}))$/;
const PENDING_TTL_MS = 60_000;
const MAX_PENDING = 200;

// Confirmation requests live in memory for 60 seconds. Keyed by a short token used in the buttons.
const pending = new Map();

function reply(interaction, content) {
  return interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
}

function sweepPending(now) {
  for (const [token, entry] of pending) if (entry.expiresAt <= now) pending.delete(token);
  while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
}

function countReports(guildId, userId) {
  return readRecords().filter(r => r.guildId === guildId && r.userId === userId).length;
}

function confirmRow(token) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${PREFIX}:confirm:${token}`)
      .setLabel('Remove and archive')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`${PREFIX}:cancel:${token}`)
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Secondary),
  );
}

module.exports = {
  componentPrefixes: [PREFIX],

  data: new SlashCommandBuilder()
    .setName('removecheater')
    .setDescription('Remove all cheater reports for a user in this server (archived, with confirmation)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(option => option
      .setName('user-id')
      .setDescription('Discord user ID or mention to remove from the logs')
      .setRequired(true))
    .addStringOption(option => option
      .setName('reason')
      .setDescription('Why these reports are being removed (saved in the archive)')
      .setMaxLength(200)
      .setRequired(false)),

  async execute(interaction) {
    if (!interaction.guildId) return reply(interaction, 'Use /removecheater inside a server.');
    // Enforced at runtime too, in case Discord command permissions are changed.
    if (!isModerator(interaction)) return reply(interaction, 'You need the Manage Server permission to remove reports.');

    const input = interaction.options.getString('user-id', true).trim();
    const match = USER_ID_PATTERN.exec(input);
    if (!match) return reply(interaction, 'Enter a valid Discord user ID (17–20 digits) or mention the user.');
    const userId = match[1] || match[2];
    const reason = (interaction.options.getString('reason') || '').trim().slice(0, 200) || null;

    let count;
    try {
      count = countReports(interaction.guildId, userId);
    } catch (error) {
      console.error('Could not read reports for removal:', error);
      return reply(interaction, `Reports could not be read: ${error.message}`);
    }
    if (!count) return reply(interaction, `No reports for user ID ${userId} were found in this server's logs.`);

    const now = Date.now();
    sweepPending(now);
    const token = randomUUID().slice(0, 12);
    pending.set(token, {
      guildId: interaction.guildId,
      userId,
      reason,
      actorId: interaction.user.id,
      expiresAt: now + PENDING_TTL_MS,
    });

    return interaction.reply({
      content: `This will remove **${count} report${count === 1 ? '' : 's'}** for user ID \`${userId}\` from this server's logs.\n` +
        'Removed reports are moved to an archive file, not destroyed. Confirm within 60 seconds.',
      components: [confirmRow(token)],
      ephemeral: true,
      allowedMentions: { parse: [] },
    });
  },

  async handleComponent(interaction) {
    if (!interaction.isButton()) return;
    const [, action, token] = interaction.customId.split(':');
    const entry = pending.get(token);

    if (!entry || entry.expiresAt <= Date.now()) {
      pending.delete(token);
      return interaction.update({ content: 'This removal request expired. Run /removecheater again.', components: [] });
    }
    if (entry.actorId !== interaction.user.id) {
      return reply(interaction, 'Only the moderator who started this removal can confirm it.');
    }
    if (!isModerator(interaction)) {
      pending.delete(token);
      return reply(interaction, 'You need the Manage Server permission to remove reports.');
    }
    pending.delete(token);

    if (action === 'cancel') {
      return interaction.update({ content: 'Removal cancelled. No reports were changed.', components: [] });
    }
    if (action !== 'confirm') return;

    let removed = 0;
    try {
      updateRecords(all => {
        const keep = [];
        const drop = [];
        for (const record of all) {
          if (record.guildId === entry.guildId && record.userId === entry.userId) drop.push(record);
          else keep.push(record);
        }
        // Archive before returning. If the archive write throws, the mutator fails before
        // anything is written, so no report is removed without a copy.
        archiveRecords(drop, {
          guildId: entry.guildId,
          userId: entry.userId,
          actorId: entry.actorId,
          reason: entry.reason,
        });
        removed = drop.length;
        return keep;
      });
    } catch (error) {
      console.error('Could not remove reports:', error);
      return interaction.update({
        content: `Removal failed and nothing was changed: ${error.message}`,
        components: [],
      });
    }

    console.log(JSON.stringify({
      time: new Date().toISOString(),
      level: 'info',
      scope: 'audit',
      action: 'removecheater',
      actorId: interaction.user.id,
      guildId: entry.guildId,
      targetId: entry.userId,
      removed,
      reason: entry.reason,
    }));

    return interaction.update({
      content: removed
        ? `Removed ${removed} report${removed === 1 ? '' : 's'} for user ID \`${entry.userId}\`. They are archived in \`removed-reports.jsonl\`.`
        : `No reports for user ID ${entry.userId} remained to remove.`,
      components: [],
    });
  },
};
