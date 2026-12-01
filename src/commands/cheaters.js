'use strict';

const {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder,
} = require('discord.js');
const { readRecords } = require('../store');
const {
  ALT_LABELS,
  STATUS_LABELS,
  clip,
  countByStatus,
  discordTime,
  isModerator,
  normalizeReport,
  toCsv,
} = require('../report-model');

const PREFIX = 'cheaters';
const PAGE_SIZE = 5;
const FILTERS = ['active', 'all', 'resolved', 'dismissed', 'alt'];
const FILTER_LABELS = { active: 'Active', all: 'All', resolved: 'Resolved', dismissed: 'Dismissed', alt: 'Marked alt' };
const SORTS = ['newest', 'oldest'];
const USER_ID = /^\d{17,20}$/;

function loadGuildReports(guildId) {
  return readRecords().map(normalizeReport).filter(r => r.guildId === guildId);
}

function filterReports(reports, { filter, sort, userId }) {
  let list = reports;
  if (userId) list = list.filter(r => r.userId === userId);
  if (filter === 'active') list = list.filter(r => r.status === 'open' || r.status === 'under-review');
  else if (filter === 'resolved') list = list.filter(r => r.status === 'resolved');
  else if (filter === 'dismissed') list = list.filter(r => r.status === 'dismissed');
  else if (filter === 'alt') list = list.filter(r => r.altStatus === 'alt');

  return [...list].sort((a, b) => (sort === 'oldest'
    ? a.createdAt.localeCompare(b.createdAt)
    : b.createdAt.localeCompare(a.createdAt)));
}

// Encodes the full view state in each button, so paging, filtering, and sorting survive
// restarts and do not depend on server-side session memory.
function customId(action, state) {
  return [PREFIX, action, state.page, state.filter, state.sort, state.userId || '-'].join(':');
}

function decodeState(id) {
  const [, action, page, filter, sort, user] = id.split(':');
  return {
    action,
    state: {
      page: Math.max(0, Number.parseInt(page, 10) || 0),
      filter: FILTERS.includes(filter) ? filter : 'all',
      sort: SORTS.includes(sort) ? sort : 'newest',
      userId: USER_ID.test(user || '') ? user : null,
    },
  };
}

function buildView(guildReports, state) {
  const matches = filterReports(guildReports, state);
  const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  const page = Math.min(state.page, pages - 1);
  const current = { ...state, page };
  const slice = matches.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);

  const counts = countByStatus(guildReports);
  const summary = `**Open:** ${counts.open} · **Under review:** ${counts['under-review']} · ` +
    `**Resolved:** ${counts.resolved} · **Dismissed:** ${counts.dismissed} · **Marked alt:** ${counts.alt}`;
  const scope = `**Showing:** ${FILTER_LABELS[current.filter]} · ` +
    `${current.sort === 'oldest' ? 'Oldest first' : 'Newest first'}` +
    `${current.userId ? ` · <@${current.userId}>` : ''}`;

  const body = slice.length
    ? slice.map(r => [
      `**${r.shortId}** · <@${r.userId}> · ${STATUS_LABELS[r.status]}`,
      `${ALT_LABELS[r.altStatus]} · ${discordTime(r.createdAt, 'd')}` +
        `${r.evidence.length ? ` · Evidence: ${r.evidence.length}` : ''}`,
      `> ${clip(r.cheating, 160).replace(/\s+/g, ' ')}`,
    ].join('\n')).join('\n\n')
    : 'No reports match this view.';

  const embed = new EmbedBuilder()
    .setTitle('Cheater reports')
    .setColor(0xED4245)
    .setDescription(`${summary}\n${scope}\n\n${body}`.slice(0, 4096))
    .setFooter({ text: `Page ${page + 1} of ${pages} · ${matches.length} match${matches.length === 1 ? '' : 'es'}` });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(customId('prev', current))
      .setLabel('Previous')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page === 0),
    new ButtonBuilder()
      .setCustomId(customId('next', current))
      .setLabel('Next')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= pages - 1),
    new ButtonBuilder()
      .setCustomId(customId('filter', current))
      .setLabel(`Filter: ${FILTER_LABELS[current.filter]}`)
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(customId('sort', current))
      .setLabel(current.sort === 'newest' ? 'Newest first' : 'Oldest first')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(customId('refresh', current))
      .setLabel('Refresh')
      .setStyle(ButtonStyle.Secondary),
  );

  return { embeds: [embed], components: [row] };
}

module.exports = {
  componentPrefixes: [PREFIX],

  data: new SlashCommandBuilder()
    .setName('cheaters')
    .setDescription('Browse logged cheater reports')
    .addUserOption(option => option
      .setName('user')
      .setDescription('Show only reports about this user')
      .setRequired(false))
    .addStringOption(option => option
      .setName('status')
      .setDescription('Which reports to show')
      .addChoices(
        { name: 'All', value: 'all' },
        { name: 'Active (open or under review)', value: 'active' },
        { name: 'Resolved', value: 'resolved' },
        { name: 'Dismissed', value: 'dismissed' },
        { name: 'Marked alt', value: 'alt' },
      )
      .setRequired(false))
    .addStringOption(option => option
      .setName('sort')
      .setDescription('Sort order')
      .addChoices(
        { name: 'Newest first', value: 'newest' },
        { name: 'Oldest first', value: 'oldest' },
      )
      .setRequired(false))
    .addBooleanOption(option => option
      .setName('public')
      .setDescription('Post the list in the channel (default: only you can see it)')
      .setRequired(false))
    .addBooleanOption(option => option
      .setName('export')
      .setDescription('Moderators: download the matching reports as a CSV file')
      .setRequired(false)),

  buildView,

  async execute(interaction) {
    if (!interaction.guildId) {
      return interaction.reply({ content: 'Use /cheaters inside a server.', ephemeral: true });
    }

    let reports;
    try {
      reports = loadGuildReports(interaction.guildId);
    } catch (error) {
      console.error('Could not read cheater reports:', error);
      return interaction.reply({ content: `Reports could not be loaded: ${error.message}`, ephemeral: true });
    }

    const targetUser = interaction.options.getUser('user');
    const state = {
      page: 0,
      filter: interaction.options.getString('status') || 'all',
      sort: interaction.options.getString('sort') || 'newest',
      userId: targetUser?.id || null,
    };

    if (interaction.options.getBoolean('export') === true) {
      if (!isModerator(interaction)) {
        return interaction.reply({ content: 'Exporting reports requires the Manage Server permission.', ephemeral: true });
      }
      const rows = filterReports(reports, state);
      const file = new AttachmentBuilder(Buffer.from(toCsv(rows), 'utf8'), {
        name: `cheater-reports-${interaction.guildId}.csv`,
      });
      console.log(JSON.stringify({
        time: new Date().toISOString(),
        level: 'info',
        scope: 'audit',
        action: 'cheaters-export',
        actorId: interaction.user.id,
        guildId: interaction.guildId,
        rows: rows.length,
      }));
      return interaction.reply({ content: `Exported ${rows.length} report(s).`, files: [file], ephemeral: true });
    }

    const isPublic = interaction.options.getBoolean('public') === true;
    return interaction.reply({
      ...buildView(reports, state),
      ephemeral: !isPublic,
      allowedMentions: { parse: [] },
    });
  },

  async handleComponent(interaction) {
    if (!interaction.guildId || !interaction.isButton()) return;

    const { action, state } = decodeState(interaction.customId);
    const next = { ...state };

    if (action === 'prev') next.page = Math.max(0, state.page - 1);
    else if (action === 'next') next.page = state.page + 1;
    else if (action === 'filter') {
      next.filter = FILTERS[(FILTERS.indexOf(state.filter) + 1) % FILTERS.length];
      next.page = 0;
    } else if (action === 'sort') {
      next.sort = state.sort === 'newest' ? 'oldest' : 'newest';
      next.page = 0;
    }
    // 'refresh' keeps the same state and simply reloads the data.

    return interaction.update(buildView(loadGuildReports(interaction.guildId), next));
  },
};