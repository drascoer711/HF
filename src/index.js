'use strict';

require('dotenv').config();

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {
  ChannelType,
  Client,
  Collection,
  GatewayIntentBits,
  Partials,
  REST,
  Routes,
} = require('discord.js');
const { readRecords } = require('./store');
const { createAiChat } = require('./ai-chat');

// ---------- logging ----------
function log(level, message, detail) {
  const entry = { time: new Date().toISOString(), level, scope: 'bot', message };
  if (detail !== undefined) {
    const text = typeof detail === 'string'
      ? detail
      : detail instanceof Error ? (detail.stack || detail.message) : JSON.stringify(detail);
    entry.detail = text.slice(0, 1000);
  }
  (level === 'error' || level === 'warn' ? console.error : console.log)(JSON.stringify(entry));
}

// ---------- configuration (fails fast at startup) ----------
function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required. Add it to your environment variables.`);
  return value;
}

function intEnv(name, fallback, { min, max }) {
  const raw = process.env[name];
  const value = raw === undefined || raw.trim() === '' ? fallback : Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

const config = Object.freeze({
  token: requireEnv('DISCORD_TOKEN'),
  clientId: requireEnv('CLIENT_ID'),
  guildId: process.env.GUILD_ID?.trim() || null,
  port: intEnv('PORT', 10000, { min: 1, max: 65535 }),
  updateChannelId: process.env.BOT_UPDATE_CHANNEL_ID?.trim() || '1543612401017159700',
  updateRepository: process.env.GITHUB_REPOSITORY?.trim() || process.env.BOT_UPDATE_REPOSITORY?.trim() || 'drascoer711/HF',
  updateNotes: process.env.BOT_UPDATE_NOTES?.trim() || null,
  releaseId: process.env.RENDER_GIT_COMMIT || process.env.GITHUB_SHA || process.env.BOT_UPDATE_ID || null,
  openaiKey: process.env.OPENAI_API_KEY?.trim() || null,
  openaiModel: process.env.OPENAI_MODEL?.trim() || 'gpt-4o-mini',
  aiRateLimitMax: intEnv('AI_RATE_LIMIT_MAX', 5, { min: 1, max: 100 }),
  aiRateLimitWindowMs: intEnv('AI_RATE_LIMIT_WINDOW_MS', 60_000, { min: 1_000, max: 3_600_000 }),
});

// ---------- per-user rate limiter (sliding window, in memory) ----------
function createRateLimiter({ max, windowMs }) {
  const hits = new Map();
  return function consume(key) {
    const now = Date.now();
    const recent = (hits.get(key) || []).filter(time => now - time < windowMs);
    if (recent.length >= max) {
      hits.set(key, recent);
      return { allowed: false, retryInMs: windowMs - (now - recent[0]) };
    }
    recent.push(now);
    hits.set(key, recent);
    if (hits.size > 10_000) {
      for (const [k, times] of hits) if (times.every(t => now - t >= windowMs)) hits.delete(k);
    }
    return { allowed: true, retryInMs: 0 };
  };
}

// ---------- client ----------
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    // Required to receive mentions and replies in server channels. Without it, AI chat
    // silently does nothing in servers.
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    // Privileged intent: enable "Message Content Intent" in the Discord Developer Portal.
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel],
});
client.commands = new Collection();

const aiChat = createAiChat(config);
const aiLimiter = createRateLimiter({ max: config.aiRateLimitMax, windowMs: config.aiRateLimitWindowMs });

function loadCommands() {
  const dir = path.join(__dirname, 'commands');
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.js')).sort()) {
    try {
      const command = require(path.join(dir, file));
      if (!command?.data?.name || typeof command.execute !== 'function') {
        log('warn', `Skipping ${file}: it must export data and execute.`);
        continue;
      }
      client.commands.set(command.data.name, command);
    } catch (error) {
      // One broken command file should not take the whole bot down.
      log('error', `Failed to load ${file}.`, error);
    }
  }
  log('info', `Loaded ${client.commands.size} command(s).`);
}

async function registerCommands() {
  const body = [...client.commands.values()].map(c => c.data.toJSON());
  const route = config.guildId
    ? Routes.applicationGuildCommands(config.clientId, config.guildId)
    : Routes.applicationCommands(config.clientId);
  await new REST({ version: '10' }).setToken(config.token).put(route, { body });
  log('info', `Registered ${body.length} slash command(s).`, config.guildId ? `guild ${config.guildId}` : 'global');
}

// ---------- health endpoint (Render uses this to confirm the service is up) ----------
const healthServer = http.createServer((req, res) => {
  const isHealthPath = req.method === 'GET' && (req.url === '/' || req.url === '/health');
  if (!isHealthPath) {
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Not found' }));
  }
  const ready = client.isReady();
  res.writeHead(ready ? 200 : 503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ status: ready ? 'ok' : 'starting', uptimeSec: Math.round(process.uptime()) }));
});
healthServer.listen(config.port, '0.0.0.0', () => log('info', `Health server listening on port ${config.port}.`));

// ---------- deployment announcement ----------
async function getUpdateChannel() {
  try {
    const channel = await client.channels.fetch(config.updateChannelId);
    if (channel?.isTextBased() && channel.type !== ChannelType.DM && typeof channel.send === 'function') return channel;
  } catch (error) {
    log('warn', 'Update channel is unavailable.', error);
  }
  return null;
}

async function getReleaseDetails(releaseId) {
  if (config.updateNotes) return { summary: config.updateNotes.slice(0, 700), files: [] };
  if (!/^[a-f0-9]{7,64}$/i.test(releaseId)) return null;
  try {
    const res = await fetch(`https://api.github.com/repos/${config.updateRepository}/commits/${releaseId}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'HF-Discord-Bot/1.0' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`GitHub returned HTTP ${res.status}`);
    const commit = await res.json();
    return {
      summary: String(commit.commit?.message || '').trim().slice(0, 700),
      files: (commit.files || []).map(f => f.filename).filter(Boolean).slice(0, 12),
    };
  } catch (error) {
    log('warn', 'Could not load release details from GitHub.', error);
    return null;
  }
}

async function announceDeployment() {
  if (!config.releaseId) {
    log('info', 'Deployment announcement skipped: no release identifier is set.');
    return;
  }
  const channel = await getUpdateChannel();
  if (!channel) return;

  // The marker makes restarts of the same release idempotent. If history can't be read,
  // skip rather than risk posting duplicates.
  const marker = `HF-BOT-UPDATE:${config.releaseId}`;
  let recent;
  try {
    recent = await channel.messages.fetch({ limit: 50 });
  } catch (error) {
    log('warn', 'Skipping announcement: could not read update channel history.', error);
    return;
  }
  if (recent.some(m => m.author.id === client.user.id && m.content.includes(marker))) {
    log('info', 'This release was already announced.');
    return;
  }

  const details = await getReleaseDetails(config.releaseId);
  const short = config.releaseId.slice(0, 12);
  const commands = [...client.commands.keys()].map(n => `/${n}`).join(', ') || 'none';

  const lines = [
    `**HF bot update deployed** (\`${short}\`)`,
    '',
    '**Changes**',
    details?.summary || 'Detailed commit notes were unavailable for this deployment.',
  ];
  if (details?.files?.length) lines.push('', '**Files updated**', ...details.files.map(f => `• \`${f}\``));
  lines.push('', `**Commands:** ${commands}`);

  // Truncate the body first so the marker always survives the 2,000-character limit.
  const body = lines.join('\n').slice(0, 1900 - marker.length - 4);
  await channel.send({ content: `${body}\n||${marker}||`, allowedMentions: { parse: [] } })
    .catch(error => log('error', 'Failed to post deployment announcement.', error));
}

async function reportInteractionError(interaction, error) {
  const channel = await getUpdateChannel();
  if (!channel) return;
  const detail = [
    '**Interaction error**',
    `**Command/ID:** ${interaction.commandName || interaction.customId || 'unknown'}`,
    `**Server:** ${interaction.guildId || 'DM'}`,
    `**User ID:** ${interaction.user?.id || 'unknown'}`,
    `**Error:** ${String(error?.message || error).slice(0, 800)}`,
  ].join('\n');
  await channel.send({ content: detail.slice(0, 1900), allowedMentions: { parse: [] } }).catch(() => {});
}

// ---------- AI chat ----------
async function isReplyToBot(message) {
  if (!message.reference?.messageId) return false;
  try {
    const referenced = await message.channel.messages.fetch(message.reference.messageId);
    return referenced.author.id === client.user.id;
  } catch {
    return false;
  }
}

async function sendInChunks(message, text) {
  const chunks = text.match(/[\s\S]{1,1900}/g) || ['I could not produce a response.'];
  for (let i = 0; i < chunks.length; i += 1) {
    const options = { content: chunks[i], allowedMentions: { parse: [] } };
    if (i === 0) await message.reply(options);
    else await message.channel.send(options);
  }
}

client.on('messageCreate', async message => {
  if (message.author.bot || message.webhookId || !client.user) return;
  try {
    const isDm = !message.guild;
    const mentioned = message.mentions.users.has(client.user.id);
    if (!isDm && !mentioned && !(await isReplyToBot(message))) return;

    const prompt = message.content.replace(new RegExp(`<@!?${client.user.id}>`, 'g'), '').trim();
    if (!prompt) {
      await message.reply({ content: 'Mention me with a question, reply to one of my messages, or DM me.', allowedMentions: { parse: [] } });
      return;
    }

    const limit = aiLimiter(message.author.id);
    if (!limit.allowed) {
      const seconds = Math.ceil(limit.retryInMs / 1000);
      await message.reply({ content: `You're sending messages quickly. Try again in ${seconds}s.`, allowedMentions: { parse: [] } });
      return;
    }

    const conversationKey = `${message.guildId || 'dm'}:${message.channelId}:${message.author.id}`;
    await message.channel.sendTyping().catch(() => {});
    const answer = await aiChat.getReply(conversationKey, prompt);
    await sendInChunks(message, answer);
  } catch (error) {
    log('error', 'AI reply failed.', error);
    await message.reply({
      content: `I couldn't answer right now. ${error.message}`.slice(0, 1900),
      allowedMentions: { parse: [] },
    }).catch(() => {});
  }
});

// ---------- interactions ----------
async function handleCheatersPage(interaction) {
  const [, direction, rawPage] = interaction.customId.split(':');
  const current = Number(rawPage);
  if (!Number.isInteger(current) || !interaction.guildId) return;

  const command = client.commands.get('cheaters');
  if (typeof command?.pageEmbed !== 'function') return;

  const next = direction === 'next' ? current + 1 : current - 1;
  const records = readRecords().filter(r => r.guildId === interaction.guildId).reverse();
  return interaction.update({ ...command.pageEmbed(records, next), allowedMentions: { parse: [] } });
}

client.on('interactionCreate', async interaction => {
  try {
    if (interaction.isChatInputCommand()) {
      const command = client.commands.get(interaction.commandName);
      if (!command) return await interaction.reply({ content: 'That command is not available.', ephemeral: true });
      return await command.execute(interaction);
    }

    if (interaction.isButton() && interaction.customId.startsWith('cheaters:')) {
      return await handleCheatersPage(interaction);
    }

    if ((interaction.isButton() || interaction.isModalSubmit()) && interaction.customId.startsWith('altchecker:')) {
      const command = client.commands.get('altchecker');
      if (typeof command?.handleComponent !== 'function') return;
      return await command.handleComponent(interaction);
    }
  } catch (error) {
    log('error', 'Interaction failed.', error);
    await reportInteractionError(interaction, error);
    if (!interaction.isRepliable()) return;
    const reply = { content: 'Something went wrong handling that. It has been logged.', ephemeral: true };
    if (interaction.deferred || interaction.replied) await interaction.followUp(reply).catch(() => {});
    else await interaction.reply(reply).catch(() => {});
  }
});

// ---------- lifecycle ----------
client.once('ready', async readyClient => {
  log('info', 'Logged in.', readyClient.user.tag);
  try {
    await registerCommands();
  } catch (error) {
    // Previously registered commands stay active, so this is not fatal.
    log('error', 'Command registration failed; previously registered commands remain active.', error);
  }
  await announceDeployment().catch(error => log('error', 'Announcement step failed.', error));
});

client.on('error', error => log('error', 'Discord client error.', error));
process.on('unhandledRejection', reason => log('error', 'Unhandled promise rejection.', reason instanceof Error ? reason : String(reason)));
process.on('uncaughtException', error => {
  log('error', 'Uncaught exception; exiting.', error);
  process.exit(1);
});

loadCommands();
client.login(config.token).catch(error => {
  log('error', 'Login failed. Check DISCORD_TOKEN and the Message Content intent.', error);
  process.exit(1);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', 'Shutting down.', signal);
  healthServer.close();
  client.destroy();
  setTimeout(() => process.exit(0), 500);
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
