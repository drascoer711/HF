'use strict';

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder,
} = require('discord.js');
const { clip, createCooldown, discordTime, escapeMarkdown, isModerator } = require('../report-model');

const USER_ID = /^\d{1,15}$/;
const USERNAME = /^[A-Za-z0-9_]{3,20}$/;
const PLACE_ID = /^\d{1,15}$/;
const GAME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ERROR_CHANNEL_ID = process.env.BOT_UPDATE_CHANNEL_ID?.trim() || '1543612401017159700';
const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 500;
const MAX_RETRY_WAIT_MS = 5_000;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const PRESENCE_LABELS = { 0: 'Offline', 1: 'Online (not in a game)', 2: 'In a game', 3: 'In Roblox Studio' };
const HEADERS = { 'user-agent': 'HF-Discord-Bot/1.0', accept: 'application/json' };

const lookupCooldown = createCooldown(10_000);
const cache = new Map();

class RobloxError extends Error {
  constructor(message, { status = null, retryable = false, retryAfterMs = null } = {}) {
    super(message);
    this.name = 'RobloxError';
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Fetches JSON from Roblox with a timeout and exponential backoff on transient failures.
 * Returns null on 404. Gives up immediately when Roblox asks us to wait too long.
 */
async function robloxJson(url, options = {}, { retries = 2, timeoutMs = 8_000, baseDelayMs = 500 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...options,
        headers: { ...HEADERS, ...(options.headers || {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 404) return null;
      if (response.ok) return await response.json();

      const retryAfter = Number.parseInt(response.headers.get('retry-after') || '', 10);
      const retryAfterMs = Number.isFinite(retryAfter) ? retryAfter * 1000 : null;
      throw new RobloxError(`Roblox returned HTTP ${response.status}.`, {
        status: response.status,
        retryable: RETRYABLE_STATUS.has(response.status) && (retryAfterMs === null || retryAfterMs <= MAX_RETRY_WAIT_MS),
        retryAfterMs,
      });
    } catch (error) {
      const isNetworkFailure = error.name === 'TimeoutError' || error.name === 'AbortError' || error instanceof TypeError;
      const retryable = error instanceof RobloxError ? error.retryable : isNetworkFailure;
      if (!retryable || attempt >= retries) throw error;
      await sleep(error.retryAfterMs ?? baseDelayMs * 2 ** attempt);
    }
  }
}

function cacheGet(key) {
  const hit = cache.get(key);
  return hit && Date.now() - hit.time < CACHE_TTL_MS ? hit.data : undefined;
}

function cachePut(key, data) {
  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
  cache.set(key, { data, time: Date.now() });
  return data;
}

/** Splits input into an ID or a username, or returns null if it is neither. */
function parseTarget(input) {
  const value = String(input || '').trim();
  if (USER_ID.test(value)) return { kind: 'id', value };
  if (USERNAME.test(value)) return { kind: 'username', value };
  return null;
}

function toUser(profile) {
  return {
    id: String(profile.id),
    username: String(profile.name || 'Unknown'),
    displayName: String(profile.displayName || profile.name || 'Unknown'),
    created: profile.created || null,
    isBanned: Boolean(profile.isBanned),
    profileUrl: `https://www.roblox.com/users/${encodeURIComponent(profile.id)}/profile`,
  };
}

async function findUser(target) {
  let id = target.kind === 'id' ? target.value : null;
  if (!id) {
    const result = await robloxJson('https://users.roblox.com/v1/usernames/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ usernames: [target.value], excludeBannedUsers: false }),
    });
    id = result?.data?.[0]?.id ? String(result.data[0].id) : null;
  }
  if (!id) return null;

  const cacheKey = `user:${id}`;
  const cached = cacheGet(cacheKey);
  if (cached) return cached;
  const profile = await robloxJson(`https://users.roblox.com/v1/users/${encodeURIComponent(id)}`);
  return profile ? cachePut(cacheKey, toUser(profile)) : null;
}

async function fetchAvatar(userId) {
  const json = await robloxJson(
    `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${encodeURIComponent(userId)}&size=150x150&format=Png&isCircular=false`,
    {},
    { retries: 0, timeoutMs: 5_000 },
  );
  const url = json?.data?.[0]?.imageUrl;
  return typeof url === 'string' && url.startsWith('https://') ? url : null;
}

async function getPresence(userId) {
  const cacheKey = `presence:${userId}`;
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return cached;
  const result = await robloxJson('https://presence.roblox.com/v1/presence/users', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userIds: [Number(userId)] }),
  });
  return cachePut(cacheKey, result?.userPresences?.[0] || null);
}

/**
 * Turns Roblox's presence record into what we can honestly report.
 * A join link is only offered when Roblox itself returned a valid place and server ID.
 */
function describePresence(presence) {
  const type = Number(presence?.userPresenceType);
  const placeId = String(presence?.placeId ?? '');
  const gameId = String(presence?.gameId ?? '');
  const joinable = type === 2 && PLACE_ID.test(placeId) && GAME_ID.test(gameId);
  return {
    type,
    label: PRESENCE_LABELS[type] ?? 'Unknown',
    lastLocation: typeof presence?.lastLocation === 'string' && presence.lastLocation.trim()
      ? presence.lastLocation.trim().slice(0, 100)
      : null,
    joinable,
    placeId: joinable ? placeId : null,
    gameId: joinable ? gameId : null,
  };
}

function joinLinks(placeId, gameId) {
  const web = new URL('https://www.roblox.com/games/start');
  web.searchParams.set('placeId', placeId);
  web.searchParams.set('gameInstanceId', gameId);
  return {
    web: web.toString(),
    app: `roblox://experiences/start?placeId=${placeId}&gameInstanceId=${gameId}`,
  };
}

function describeError(error) {
  if (error.name === 'TimeoutError' || error.name === 'AbortError') {
    return 'The Roblox lookup timed out. Please try again.';
  }
  if (error instanceof RobloxError) {
    if (error.status === 429) return 'Roblox is rate-limiting lookups. Try again in a minute.';
    if (error.status === 401 || error.status === 403) {
      return 'Roblox refused this lookup. Live presence details are restricted for logged-out requests.';
    }
    return `Roblox returned an error (HTTP ${error.status}). Please try again later.`;
  }
  return 'Something went wrong while contacting Roblox. Please try again.';
}

function audit(fields) {
  console.log(JSON.stringify({ time: new Date().toISOString(), level: 'info', scope: 'audit', ...fields }));
}

async function reportError(interaction, input, error) {
  try {
    const channel = await interaction.client.channels.fetch(ERROR_CHANNEL_ID);
    if (!channel?.isTextBased() || typeof channel.send !== 'function') return;
    const details = [
      '**Join-user lookup error**',
      `**Server:** ${interaction.guildId || 'none'}`,
      `**User ID:** ${interaction.user.id}`,
      `**Input:** \`${String(input).slice(0, 60).replace(/`/g, '')}\``,
      `**Error:** ${String(error?.message || error).slice(0, 400)}`,
      `**Time:** <t:${Math.floor(Date.now() / 1000)}:F>`,
    ].join('\n');
    await channel.send({ content: details.slice(0, 1900), allowedMentions: { parse: [] } });
  } catch (logError) {
    console.error('Could not write Joinuser error log:', logError);
  }
}

function buildReply(user, presence, avatarUrl) {
  const info = describePresence(presence);
  const embed = new EmbedBuilder()
    .setTitle(info.joinable ? 'Roblox player is in a joinable server' : 'Roblox presence')
    .setColor(info.joinable ? 0x57F287 : info.type === 0 ? 0x95A5A6 : 0xFEE75C)
    .setDescription(`**${escapeMarkdown(user.username)}** (display name: ${escapeMarkdown(user.displayName)})`)
    .addFields(
      { name: 'Status', value: info.label, inline: true },
      { name: 'User ID', value: user.id, inline: true },
      { name: 'Account created', value: user.created ? discordTime(user.created, 'D') : 'Not provided', inline: true },
    );

  if (info.lastLocation) {
    embed.addFields({ name: 'Last location (reported by Roblox)', value: clip(escapeMarkdown(info.lastLocation), 200) });
  }
  if (user.isBanned) embed.addFields({ name: 'Roblox banned flag', value: 'Yes', inline: true });
  if (avatarUrl) embed.setThumbnail(avatarUrl);

  const buttons = [
    new ButtonBuilder().setLabel('Open Roblox profile').setStyle(ButtonStyle.Link).setURL(user.profileUrl),
  ];

  if (info.joinable) {
    const links = joinLinks(info.placeId, info.gameId);
    embed.addFields(
      { name: 'Place ID', value: info.placeId, inline: true },
      { name: 'Server instance', value: `\`${info.gameId}\``, inline: true },
      {
        name: 'App link (copy into your browser)',
        value: `\`${links.app}\`\nThe web button may open a different server of the same game; the app link targets this exact server.`,
      },
    );
    buttons.unshift(new ButtonBuilder().setLabel('Open join link').setStyle(ButtonStyle.Link).setURL(links.web));
  } else {
    embed.addFields({
      name: 'Why there is no join link',
      value: 'Roblox only shares live server details when the player\'s privacy settings allow it for a logged-in viewer. ' +
        'This bot is not logged in to Roblox, so usually only the status above is visible.',
    });
  }

  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(...buttons)] };
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('joinuser')
    .setDescription('Moderators: check a Roblox user\'s presence and get a join link when Roblox exposes one')
    .addStringOption(option => option
      .setName('roblox-user')
      .setDescription('Roblox username or numeric user ID')
      .setMaxLength(20)
      .setRequired(true))
    .addStringOption(option => option
      .setName('reason')
      .setDescription('Why you are checking (saved in the audit log), e.g. report CR-1A2B3C')
      .setMinLength(3)
      .setMaxLength(150)
      .setRequired(true)),

  describePresence,
  joinLinks,
  parseTarget,

  async execute(interaction) {
    if (!interaction.guildId || !isModerator(interaction)) {
      return interaction.reply({
        content: 'Join lookups are limited to members with the Manage Server permission.',
        ephemeral: true,
      });
    }

    const input = String(interaction.options.getString('roblox-user', true)).trim();
    const reason = String(interaction.options.getString('reason', true)).trim().slice(0, 150);
    const target = parseTarget(input);
    if (!target) {
      return interaction.reply({
        content: 'Enter a Roblox username (3–20 letters, numbers, or underscores) or a numeric user ID.',
        ephemeral: true,
      });
    }

    const wait = lookupCooldown(interaction.user.id);
    if (wait) {
      return interaction.reply({ content: `Please wait ${wait}s between join lookups.`, ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });
    audit({
      action: 'joinuser',
      actorId: interaction.user.id,
      guildId: interaction.guildId,
      input: input.slice(0, 40),
      reason,
    });

    try {
      const user = await findUser(target);
      if (!user) {
        audit({ action: 'joinuser-result', actorId: interaction.user.id, outcome: 'user-not-found' });
        return await interaction.editReply('I could not find that Roblox user. Check the username or user ID and try again.');
      }

      const [presenceResult, avatarResult] = await Promise.allSettled([getPresence(user.id), fetchAvatar(user.id)]);
      if (presenceResult.status === 'rejected') throw presenceResult.reason;
      const avatarUrl = avatarResult.status === 'fulfilled' ? avatarResult.value : null;

      const reply = buildReply(user, presenceResult.value, avatarUrl);
      const info = describePresence(presenceResult.value);
      audit({
        action: 'joinuser-result',
        actorId: interaction.user.id,
        robloxUserId: user.id,
        status: info.label,
        joinable: info.joinable,
      });
      return await interaction.editReply({ ...reply, allowedMentions: { parse: [] } });
    } catch (error) {
      console.error('Joinuser lookup failed:', error);
      audit({ action: 'joinuser-result', actorId: interaction.user.id, outcome: 'error', error: String(error.message).slice(0, 120) });
      await interaction.editReply({ content: describeError(error), embeds: [], components: [] }).catch(replyError => {
        console.error('Could not send Joinuser error reply:', replyError);
      });
      // Logging must never delay the reply to the moderator.
      void reportError(interaction, input, error);
      return undefined;
    }
  },
};
