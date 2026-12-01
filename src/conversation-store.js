'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Lives in src/, so the repo root is one level up. On Render, set DATA_FILE to a
// path on the persistent disk so reports and conversation memory survive deploys.
const dataFile = process.env.DATA_FILE || path.join(__dirname, '..', 'cheaters.json');
const memoryFile = path.join(path.dirname(dataFile), 'conversations.json');
const MAX_CONTEXT_MESSAGES = 40;

let cache = null;

function log(level, message, detail) {
  const line = JSON.stringify({ time: new Date().toISOString(), level, scope: 'memory', message, detail: detail ? String(detail.message || detail) : undefined });
  (level === 'error' ? console.error : console.log)(line);
}

function load() {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(fs.readFileSync(memoryFile, 'utf8'));
    cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    if (error.code === 'ENOENT') {
      cache = {};
    } else {
      // Keep the unreadable file for inspection rather than silently overwriting it.
      const backup = `${memoryFile}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(memoryFile, backup); } catch { /* nothing to back up */ }
      log('error', 'Conversation memory was unreadable; backed up and starting fresh.', error);
      cache = {};
    }
  }
  return cache;
}

function persist() {
  fs.mkdirSync(path.dirname(memoryFile), { recursive: true });
  const tempFile = `${memoryFile}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(cache), { mode: 0o600 });
  fs.renameSync(tempFile, memoryFile);
}

function getMessages(key) {
  const messages = load()[key];
  return Array.isArray(messages) ? messages.slice() : [];
}

function appendExchange(key, userText, assistantText) {
  const data = load();
  const messages = Array.isArray(data[key]) ? data[key] : [];
  const at = new Date().toISOString();
  messages.push(
    { role: 'user', content: userText, at },
    { role: 'assistant', content: assistantText, at },
  );
  data[key] = messages.slice(-MAX_CONTEXT_MESSAGES);
  try {
    persist();
  } catch (error) {
    log('error', 'Failed to persist conversation memory.', error);
  }
}

module.exports = { getMessages, appendExchange };
