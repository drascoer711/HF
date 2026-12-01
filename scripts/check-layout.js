'use strict';

// Verifies the repo matches the expected layout before the bot starts.
// Run manually with: node scripts/check-layout.js
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const errors = [];
const warnings = [];

const REQUIRED = [
  'package.json',
  'src/index.js',
  'src/store.js',
  'src/report-model.js',
  'src/ai-chat.js',
  'src/conversation-store.js',
  'src/deploy-commands.js',
  'src/commands/accountchecker.js',
  'src/commands/altchecker.js',
  'src/commands/cheaters.js',
  'src/commands/help.js',
  'src/commands/joinuser.js',
  'src/commands/log-cheater.js',
  'src/commands/ping.js',
  'src/commands/removecheater.js',
];

// Files that must not exist in the repo.
const FORBIDDEN = ['src/commands/bloxlink.js'];

// 1. Required files exist.
for (const file of REQUIRED) {
  if (!fs.existsSync(path.join(root, file))) errors.push(`Missing required file: ${file}`);
}

// 2. Forbidden files are absent.
for (const file of FORBIDDEN) {
  if (fs.existsSync(path.join(root, file))) {
    errors.push(`Remove ${file}: it duplicates another command. Delete it from the repo.`);
  }
}

// 3. Live data must not be committed.
if (fs.existsSync(path.join(root, 'cheaters.json'))) {
  warnings.push('cheaters.json is in the repo. It holds private reports; remove it from git and keep it on the Render disk.');
}

// 4. Every JavaScript file in src/ parses.
function listJs(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listJs(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

for (const file of listJs(path.join(root, 'src'))) {
  try {
    new vm.Script(fs.readFileSync(file, 'utf8'), { filename: file });
  } catch (error) {
    errors.push(`Syntax error in ${path.relative(root, file)}: ${error.message}`);
  }
}

// 5. Every command loads, has a unique name, and exports what the bot needs.
const commandDir = path.join(root, 'src', 'commands');
const seenNames = new Map();
for (const file of fs.readdirSync(commandDir).filter(f => f.endsWith('.js'))) {
  const label = `src/commands/${file}`;
  try {
    const command = require(path.join(commandDir, file));
    if (!command?.data?.name || typeof command.execute !== 'function') {
      errors.push(`${label} must export data (with a name) and execute.`);
      continue;
    }
    if (seenNames.has(command.data.name)) {
      errors.push(`Duplicate command /${command.data.name} in ${label} and ${seenNames.get(command.data.name)}.`);
    }
    seenNames.set(command.data.name, label);
  } catch (error) {
    errors.push(`${label} failed to load: ${error.message.split('\n')[0]}`);
  }
}

// Report.
for (const warning of warnings) console.warn(`WARNING: ${warning}`);
if (errors.length) {
  for (const error of errors) console.error(`ERROR: ${error}`);
  console.error(`\nLayout check failed with ${errors.length} error(s). Fix these before deploying.`);
  process.exit(1);
}
console.log(`Layout check passed: ${seenNames.size} commands, all files present.`);