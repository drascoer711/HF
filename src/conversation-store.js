'use strict';

require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const { REST, Routes } = require('discord.js');

const token = process.env.DISCORD_TOKEN?.trim();
const clientId = process.env.CLIENT_ID?.trim();
const guildId = process.env.GUILD_ID?.trim() || null;

if (!token) throw new Error('DISCORD_TOKEN is required.');
if (!clientId) throw new Error('CLIENT_ID is required (the Discord Application ID).');

// Commands live in src/commands, next to this file.
const commandDir = path.join(__dirname, 'commands');
const body = fs.readdirSync(commandDir)
  .filter(file => file.endsWith('.js'))
  .map(file => require(path.join(commandDir, file)))
  .filter(command => command?.data?.name && typeof command.execute === 'function')
  .map(command => command.data.toJSON());

const rest = new REST({ version: '10' }).setToken(token);
const route = guildId
  ? Routes.applicationGuildCommands(clientId, guildId)
  : Routes.applicationCommands(clientId);

rest.put(route, { body })
  .then(() => {
    console.log(`Deployed ${body.length} slash command(s) ${guildId ? `to guild ${guildId}` : 'globally'}.`);
  })
  .catch(error => {
    console.error('Command deployment failed:', error);
    process.exitCode = 1;
  });
