'use strict';

const { EmbedBuilder, SlashCommandBuilder } = require('discord.js');
const { readRecords } = require('../store');
const {
  STATUS_LABELS,
  clip,
  createCooldown,
  discordTime,
  isModerator,
  normalizeReport,
} = require('../report-model');

const BASE_URL = 'https://api.blox.link/v4/public';
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_MAX_ENTRIES = 1000;
const HIGH_THRESHOLD = 70;
const MEDIUM_THRESHOLD = 40;
const ROBLOX_ID = /^\d{1,20}$/;
const DISCORD_ID = /^\d{17,20}$/;
const cache = new Map();
const checkCooldown = createCooldown(10_000);

function reply(interaction, content) {
  return interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
}

function bloxlinkConfig() {
  const apiKey = process.env.BLOXLINK_API_KEY?.trim();
  const guildId = (process.env.DISCORD_GUILD_ID || process.env.GUILD_ID || '').trim();
  if (!apiKey || !guildId) {
    throw new Error('Bloxlink is not configured. An administrator must set BLOXLINK_API_KEY and DISCORD_GUILD_ID.');
  }
  return { apiKey, guildId };
}

function remember(key, data) {
  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
  cache.set(key, { data, time: Date.now() });
  return data;
}

/** Returns null for a 404 (no link), which is a normal result rather than an error. */
async function bloxlink(path) {
  const { apiKey, guildId } = bloxlinkConfig();
  const url = `${BASE_URL}/guilds/${encodeURIComponent(guildId)}${path}`;

  const cached = cache.get(url);
  if (cached && Date.now() - cached.time < CACHE_TTL_MS) return cached.data;

  const response = await fetch(url, {
    headers: { authorization: apiKey, accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 404) return remember(url, null);
  if (response.status === 429) {
    const retry = Number.parseInt(response.headers.get('retry-after') || '', 10);
    throw new Error(`Bloxlink is rate-limiting requests. Try again in ${Number.isFinite(retry) ? `${retry}s` : 'a moment'}.`);
  }
  if (!response.ok) throw new Error(`Bloxlink returned HTTP ${response.status}.`);
  return remember(url, await response.json().catch(() => ({})));
}

function extractRobloxId(data) {
  const candidates = [
    data?.robloxID,
    data?.robloxId,
    data?.roblox_id,
    data?.user?.robloxID,
    data?.user?.robloxId,
    data?.user?.primaryAccount,
    data?.primaryAccount,
  ];
  const value = candidates.find(candidate => candidate !== undefined && candidate !== null);
  return value !== undefined && ROBLOX_ID.test(String(value)) ? String(value) : null;
}

function extractDiscordIds(data) {
  const candidates = data?.discordIDs || data?.discordIds || data?.discord_ids ||
    data?.user?.discordIDs || data?.user?.discordIds || data?.user?.discord_ids || [];
  if (!Array.isArray(candidates)) return [];
  return [...new Set(candidates.map(String).filter(id => DISCORD_ID.test(id)))];
}

async function fetchAvatar(robloxId) {
  const response = await fetch(
    `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${encodeURIComponent(robloxId)}&size=150x150&format=Png&isCircular=false`,
    { signal: AbortSignal.timeout(8_000), headers: { 'user-agent': 'HF-Discord-Bot/1.0', accept: 'application/json' } },
  );
  if (!response.ok) return null;
  const json = await response.json().catch(() => null);
  const url = json?.data?.[0]?.imageUrl;
  return typeof url === 'string' && url.startsWith('https://') ? url : null;
}

async function getRobloxUser(robloxId) {
  const response = await fetch(`https://users.roblox.com/v1/users/${encodeURIComponent(robloxId)}`, {
    signal: AbortSignal.timeout(8_000),
    headers: { 'user-agent': 'HF-Discord-Bot/1.0', accept: 'application/json' },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Roblox returned HTTP ${response.status}.`);
  const user = await response.json();
  const avatarUrl = await fetchAvatar(user.id).catch(() => null);
  return {
    id: String(user.id),
    username: user.name || 'Unknown',
    displayName: user.displayName || user.name || 'Unknown',
    description: String(user.description || '').slice(0, 250),
    created: user.created,
    isBanned: user.isBanned === true,
    profileUrl: `https://www.roblox.com/users/${encodeURIComponent(user.id)}/profile`,
    avatarUrl,
  };
}

function analyzeAccount(user, linkedAccounts) {
  const indicators = [];
  let score = 0;
  const createdTime = Date.parse(user.created);
  const ageDays = Number.isFinite(createdTime)
    ? Math.max(0, Math.floor((Date.now() - createdTime) / 86_400_000))
    : null;

  if (ageDays !== null && ageDays < 7) {
    score += 35;
    indicators.push({ name: 'Very new Roblox account', points: 35, detail: `Created ${ageDays} days ago` });
  } else if (ageDays !== null && ageDays < 30) {
    score += 20;
    indicators.push({ name: 'New Roblox account', points: 20, detail: `Created ${ageDays} days ago` });
  } else if (ageDays !== null && ageDays < 90) {
    score += 10;
    indicators.push({ name: 'Relatively new Roblox account', points: 10, detail: `Created ${ageDays} days ago` });
  }

  const discordIds = extractDiscordIds(linkedAccounts);
  if (discordIds.length > 1) {
    const points = Math.min((discordIds.length - 1) * 25, 50);
    score += points;
    indicators.push({
      name: 'Multiple linked Discord accounts',
      points,
      detail: `${discordIds.length} Discord accounts linked to this Roblox account in this server`,
    });
  }

  if (user.isBanned) {
    score += 40;
    indicators.push({ name: 'Roblox banned flag', points: 40, detail: 'Roblox reports this account as banned' });
  }

  score = Math.min(score, 100);
  return {
    score,
    rating: score >= HIGH_THRESHOLD ? 'HIGH' : score >= MEDIUM_THRESHOLD ? 'MEDIUM' : 'LOW',
    ageDays,
    indicators,
    linkedDiscordIds: discordIds,
  };
}

async function investigate(discordId) {
  const linked = await bloxlink(`/discord-to-roblox/${encodeURIComponent(discordId)}`);
  const robloxId = extractRobloxId(linked);
  if (!robloxId) return { linked: false };

  const [user, reverseLinks] = await Promise.all([
    getRobloxUser(robloxId),
    bloxlink(`/roblox-to-discord/${encodeURIComponent(robloxId)}`),
  ]);
  if (!user) return { linked: false };
  return { linked: true, user, analysis: analyzeAccount(user, reverseLinks) };
}

/** Existing reports logged in this server. Internal moderation data, shown only to moderators. */
function loadReports(discordId, guildId) {
  return readRecords()
    .map(normalizeReport)
    .filter(r => r.guildId === guildId && r.userId === discordId);
}

function reportsField(reports) {
  if (!reports.length) return 'No reports logged for this user in this server.';
  const active = reports.filter(r => r.status === 'open' || r.status === 'under-review').length;
  const lines = reports.slice(-5).reverse()
    .map(r => `• ${r.shortId}: ${STATUS_LABELS[r.status]} (${discordTime(r.createdAt, 'D')})`);
  return clip([`${reports.length} total, ${active} active`, ...lines].join('\n'), 1024);
}

function makeEmbed(target, result, reports) {
  const checked = discordTime(new Date().toISOString(), 'R');

  if (!result.linked) {
    return new EmbedBuilder()
      .setTitle('Account check')
      .setColor(0xFEE75C)
      .setDescription(`Bloxlink did not return a linked Roblox account for <@${target.id}> in this server. They may not be linked through Bloxlink.`)
      .addFields(
        { name: 'Existing reports in this server', value: reportsField(reports) },
        { name: 'Checked', value: checked },
      );
  }

  const { user, analysis } = result;
  const signals = analysis.indicators.length
    ? analysis.indicators.map(item => `• **${item.name}** (+${item.points}): ${item.detail}`).join('\n')
    : 'No configured review signals were found.';
  const linkedDiscords = analysis.linkedDiscordIds.length
    ? analysis.linkedDiscordIds.map(id => `<@${id}>`).join(', ')
    : 'No linked Discord IDs returned.';
  const age = analysis.ageDays === null ? 'Unknown' : `${analysis.ageDays} days`;

  const embed = new EmbedBuilder()
    .setTitle('Account review signals')
    .setColor(analysis.score >= HIGH_THRESHOLD ? 0xED4245 : analysis.score >= MEDIUM_THRESHOLD ? 0xFEE75C : 0x57F287)
    .setDescription(
      `Bloxlink reports this Roblox account linked to <@${target.id}> in this server.\n` +
      '**Important:** These are unverified review signals, not proof of wrongdoing. The score is a simple heuristic, not a probability. Review context before acting.',
    )
    .addFields(
      {
        name: 'Roblox account',
        value: `**Username:** ${user.username}\n**Display name:** ${user.displayName}\n**ID:** ${user.id}\n**Age:** ${age}\n**Banned flag:** ${user.isBanned ? 'Yes' : 'No'}\n[Profile](${user.profileUrl})`,
      },
      { name: `Review score: ${analysis.score}/100 (${analysis.rating})`, value: clip(signals, 1024) },
      { name: 'Discord accounts linked in this server', value: clip(linkedDiscords, 1024) },
      { name: 'Existing reports in this server', value: reportsField(reports) },
      { name: 'Checked', value: checked },
    );
  if (user.avatarUrl) embed.setThumbnail(user.avatarUrl);
  return embed;
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('accountchecker')
    .setDescription('Review Bloxlink account links and cautious account signals for a server member (moderators only)')
    .addUserOption(option => option
      .setName('user')
      .setDescription('Server member to check')
      .setRequired(true)),

  async execute(interaction) {
    if (!interaction.guildId) {
      return reply(interaction, 'Use /accountchecker in a server where Bloxlink is configured.');
    }
    if (!isModerator(interaction)) {
      return reply(interaction, 'Account checks are limited to members with the Manage Server permission.');
    }

    const target = interaction.options.getUser('user', true);
    if (target.bot) return reply(interaction, 'Bot accounts cannot be checked.');

    const wait = checkCooldown(interaction.user.id);
    if (wait) return reply(interaction, `Please wait ${wait}s between account checks.`);

    await interaction.deferReply({ ephemeral: true });
    try {
      const result = await investigate(target.id);
      const reports = loadReports(target.id, interaction.guildId);

      // Audit trail: every check is logged with who ran it and what it returned.
      console.log(JSON.stringify({
        time: new Date().toISOString(),
        level: 'info',
        scope: 'audit',
        action: 'accountchecker',
        actorId: interaction.user.id,
        targetId: target.id,
        guildId: interaction.guildId,
        linked: result.linked,
        score: result.analysis?.score ?? null,
      }));

      return await interaction.editReply({
        embeds: [makeEmbed(target, result, reports)],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      console.error('Accountchecker failed:', error);
      return interaction.editReply({ content: `Account check failed: ${error.message}` }).catch(() => {});
    }
  },
};
