'use strict';

const { randomUUID } = require('node:crypto');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { readRecords, updateRecords } = require('../store');
const {
  ALT_LABELS,
  STATUS_COLORS,
  STATUS_LABELS,
  appendHistory,
  clip,
  createCooldown,
  discordTime,
  isModerator,
  normalizeReport,
} = require('../report-model');

const REPORT_CHANNEL_ID = '1576649245770121578';
const REVIEWER_USER_ID = '1256992368477864029';
const PREFIX = 'cheater-report';
const LEGACY_DM_PREFIX = 'cheater-report-dm';
const USER_ID_PATTERN = /^(?:<@!?(\d{17,20})>|(\d{17,20}))$/;
const MAX_EVIDENCE_BYTES = 25 * 1024 * 1024;
const ACTIVE_STATUSES = ['open', 'under-review'];
const STATUS_ACTIONS = { review: 'under-review', resolve: 'resolved', dismiss: 'dismissed' };
const reportCooldown = createCooldown(60_000);

function reply(interaction, content) {
  return interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
}

/** Applies a change to one report inside a single synchronous read-modify-write. */
function mutateReport(reportId, mutator) {
  let updated = null;
  updateRecords(all => all.map(raw => {
    const record = normalizeReport(raw);
    if (record.reportId !== reportId) return record;
    updated = mutator(record);
    return updated;
  }));
  return updated;
}

function loadReport(reportId) {
  return readRecords().map(normalizeReport).find(record => record.reportId === reportId) || null;
}

function button(reportId, action, label, style) {
  return new ButtonBuilder()
    .setCustomId(`${PREFIX}:${action}:${reportId}`)
    .setLabel(label)
    .setStyle(style);
}

function reportView(record) {
  const embed = new EmbedBuilder()
    .setTitle(`Cheater report ${record.shortId}`)
    .setColor(STATUS_COLORS[record.status])
    .addFields(
      { name: 'Reported user', value: `${clip(record.reportedName, 100)} (<@${record.userId}>)` },
      { name: 'User ID', value: `\`${record.userId}\``, inline: true },
      { name: 'Status', value: STATUS_LABELS[record.status], inline: true },
      { name: 'Alt status', value: ALT_LABELS[record.altStatus], inline: true },
      { name: 'Why they were reported', value: clip(record.cheating, 1024) },
      { name: 'Proof', value: clip(record.proof, 1024) },
      { name: 'Reported', value: `${discordTime(record.createdAt)} by <@${record.reporterId}>` },
    )
    .setTimestamp(new Date(record.updatedAt));

  if (record.evidence.length) {
    embed.addFields({
      name: 'Evidence',
      value: clip(record.evidence.map((e, i) => `[${e.name || `File ${i + 1}`}](${e.url})`).join('\n'), 1024),
    });
    const image = record.evidence.find(e => /^image\//.test(e.contentType || ''));
    if (image) embed.setImage(image.url);
  }

  const notes = record.history.filter(h => h.action === 'note').slice(-3);
  if (notes.length) {
    embed.addFields({
      name: 'Reviewer notes',
      value: clip(notes.map(n => `• ${discordTime(n.at, 'd')} <@${n.actorId}>: ${n.text}`).join('\n'), 1024),
    });
  }

  const row = new ActionRowBuilder().addComponents(
    button(record.reportId, 'review', 'Under review', ButtonStyle.Primary),
    button(record.reportId, 'resolve', 'Resolve', ButtonStyle.Success),
    button(record.reportId, 'dismiss', 'Dismiss', ButtonStyle.Secondary),
    button(record.reportId, 'note', 'Add note', ButtonStyle.Secondary),
    button(record.reportId, 'dm', 'DM reviewer', ButtonStyle.Secondary),
  );

  return { embeds: [embed], components: [row] };
}

async function sendToReviewer(interaction, reportId) {
  if (interaction.user.id !== REVIEWER_USER_ID) {
    return reply(interaction, 'Only the designated reviewer can receive this report by DM.');
  }
  await interaction.deferReply({ ephemeral: true });
  try {
    const record = loadReport(reportId);
    if (!record) return await interaction.editReply('This report is no longer in the log.');

    const reviewer = await interaction.client.users.fetch(REVIEWER_USER_ID);
    await reviewer.send({ embeds: reportView(record).embeds, allowedMentions: { parse: [] } });

    const now = new Date().toISOString();
    mutateReport(reportId, r => appendHistory(r, { action: 'dm', actorId: interaction.user.id, at: now }));
    return await interaction.editReply('The report was sent to your DMs.');
  } catch (error) {
    console.error('Could not DM cheater report to reviewer:', error);
    return interaction.editReply('I could not DM the report. Check that your DMs are open and try again.').catch(() => {});
  }
}

async function submitNote(interaction, reportId) {
  if (!isModerator(interaction)) {
    return reply(interaction, 'You need the Manage Server permission to add notes.');
  }
  const text = interaction.fields.getTextInputValue('note').trim().slice(0, 500);
  if (!text) return reply(interaction, 'The note was empty, so nothing was saved.');

  const now = new Date().toISOString();
  const updated = mutateReport(reportId, record => ({
    ...appendHistory(record, { action: 'note', text, actorId: interaction.user.id, at: now }),
    updatedAt: now,
  }));
  if (!updated) return reply(interaction, 'This report is no longer in the log.');

  // Refresh the original report message so the note appears immediately.
  if (interaction.message) await interaction.message.edit(reportView(updated)).catch(() => {});
  return reply(interaction, 'Note saved.');
}

module.exports = {
  componentPrefixes: [PREFIX, LEGACY_DM_PREFIX],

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
      .setRequired(false))
    .addAttachmentOption(option => option
      .setName('evidence-1')
      .setDescription('Optional screenshot or video'))
    .addAttachmentOption(option => option
      .setName('evidence-2')
      .setDescription('Optional second file'))
    .addAttachmentOption(option => option
      .setName('evidence-3')
      .setDescription('Optional third file')),

  reportView,

  async execute(interaction) {
    if (!interaction.guildId) return reply(interaction, 'Use /log-cheater inside a server.');

    const wait = reportCooldown(interaction.user.id);
    if (wait) return reply(interaction, `Please wait ${wait}s before logging another report.`);

    const rawUser = interaction.options.getString('user', true).trim();
    const match = USER_ID_PATTERN.exec(rawUser);
    if (!match) return reply(interaction, 'Enter a valid Discord user ID (17–20 digits) or mention the user.');
    const userId = match[1] || match[2];
    if (userId === interaction.user.id) return reply(interaction, 'You cannot report yourself.');

    const cheating = interaction.options.getString('cheating', true).trim().slice(0, 500);
    if (!cheating) return reply(interaction, 'Describe the cheating behavior.');
    const proof = (interaction.options.getString('proof') || '').trim().slice(0, 1000) || 'No proof provided';
    const altStatus = interaction.options.getString('alt-status') || 'unknown';

    const evidence = [];
    for (const slot of [1, 2, 3]) {
      const file = interaction.options.getAttachment(`evidence-${slot}`);
      if (!file) continue;
      if (!/^(image|video)\//.test(file.contentType || '')) {
        return reply(interaction, `Evidence file ${slot} must be an image or video.`);
      }
      if (file.size > MAX_EVIDENCE_BYTES) return reply(interaction, `Evidence file ${slot} is larger than 25 MB.`);
      evidence.push({ url: file.url, name: file.name?.slice(0, 100) || null, contentType: file.contentType });
    }

    await interaction.deferReply({ ephemeral: true });
    try {
      const target = await interaction.client.users.fetch(userId).catch(() => null);
      if (target?.bot) return await interaction.editReply('Bot accounts cannot be reported.');
      const reportedName = target ? (target.globalName || target.username) : null;

      const existing = readRecords()
        .map(normalizeReport)
        .filter(r => r.guildId === interaction.guildId && r.userId === userId && ACTIVE_STATUSES.includes(r.status));

      const now = new Date().toISOString();
      const record = normalizeReport({
        reportId: randomUUID(),
        userId,
        reportedName,
        cheating,
        proof,
        evidence,
        altStatus,
        status: 'open',
        reporterId: interaction.user.id,
        guildId: interaction.guildId,
        createdAt: now,
        updatedAt: now,
        history: [{ action: 'created', actorId: interaction.user.id, at: now }],
      });
      updateRecords(all => [...all, record]);

      let posted = false;
      const channel = await interaction.client.channels.fetch(REPORT_CHANNEL_ID).catch(() => null);
      if (channel?.isTextBased() && typeof channel.send === 'function') {
        await channel.send({ ...reportView(record), allowedMentions: { parse: [] } })
          .then(() => { posted = true; })
          .catch(error => console.error('Could not post cheater report:', error));
      }

      const lines = [`Logged **${record.shortId}** for <@${userId}>.`];
      if (altStatus !== 'unknown') lines.push(`Alt status: ${ALT_LABELS[altStatus]}.`);
      if (existing.length) {
        lines.push(`Heads up: this user already has ${existing.length} active report(s): ${existing.map(r => r.shortId).join(', ')}.`);
      }
      lines.push(posted
        ? `Posted in <#${REPORT_CHANNEL_ID}>.`
        : 'Saved, but I could not post it to the report channel. Please tell a moderator.');
      return await interaction.editReply({ content: lines.join('\n'), allowedMentions: { parse: [] } });
    } catch (error) {
      console.error('Could not save cheater report:', error);
      return interaction.editReply('The report could not be saved. Please try again later.').catch(() => {});
    }
  },

  async handleComponent(interaction) {
    const parts = interaction.customId.split(':');

    // Buttons posted before this upgrade still work.
    if (parts[0] === LEGACY_DM_PREFIX) {
      if (interaction.isButton()) return sendToReviewer(interaction, parts[1]);
      return;
    }

    const [, action, reportId] = parts;
    if (!reportId) return;

    if (interaction.isModalSubmit() && action === 'note-submit') return submitNote(interaction, reportId);
    if (!interaction.isButton()) return;
    if (action === 'dm') return sendToReviewer(interaction, reportId);

    if (!isModerator(interaction)) {
      return reply(interaction, 'You need the Manage Server permission to change report status or add notes.');
    }

    if (action === 'note') {
      const modal = new ModalBuilder()
        .setCustomId(`${PREFIX}:note-submit:${reportId}`)
        .setTitle('Add a reviewer note')
        .addComponents(new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('note')
            .setLabel('Note (shown on the report)')
            .setStyle(TextInputStyle.Paragraph)
            .setMaxLength(500)
            .setRequired(true),
        ));
      return interaction.showModal(modal);
    }

    const nextStatus = STATUS_ACTIONS[action];
    if (!nextStatus) return;

    const now = new Date().toISOString();
    const updated = mutateReport(reportId, record => {
      if (record.status === nextStatus) return record;
      return {
        ...appendHistory(record, {
          action: 'status',
          from: record.status,
          to: nextStatus,
          actorId: interaction.user.id,
          at: now,
        }),
        status: nextStatus,
        updatedAt: now,
      };
    });
    if (!updated) return reply(interaction, 'This report is no longer in the log.');
    return interaction.update(reportView(updated));
  },
};