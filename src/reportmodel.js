'use strict';

const { createHash } = require('node:crypto');
const { PermissionFlagsBits } = require('discord.js');

const STATUSES = ['open', 'under-review', 'resolved', 'dismissed'];
const ALT_STATUSES = ['alt', 'not-alt', 'unknown'];
const STATUS_LABELS = { open: 'Open', 'under-review': 'Under review', resolved: 'Resolved', dismissed: 'Dismissed' };
const STATUS_COLORS = { open: 0xED4245, 'under-review': 0xFEE75C, resolved: 0x57F287, dismissed: 0x95A5A6 };
const ALT_LABELS = { alt: 'Alt (unverified)', 'not-alt': 'Not an alt (unverified)', unknown: 'Not checked' };
const HISTORY_LIMIT = 50;
const CSV_COLUMNS = ['shortId', 'status', 'altStatus', 'userId', 'reportedName', 'cheating', 'proof', 'evidence', 'reporterId', 'createdAt', 'updatedAt'];

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function clip(text, max) {
  const value = String(text ?? '').trim();
  if (!value) return 'Not provided';
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Escapes Discord markdown so user-supplied text (bios, names) cannot restyle or link-spoof embeds. */
function escapeMarkdown(text) {
  return String(text ?? '').replace(/([\\*_`~|>[\]()])/g, '\\$1');
}

function discordTime(iso, style = 'f') {
  const seconds = Math.floor(Date.parse(iso) / 1000);
  return Number.isFinite(seconds) ? `<t:${seconds}:${style}>` : 'Unknown';
}

/**
 * Upgrades any stored record to the current schema. Legacy records without a reportId
 * get a deterministic one, so buttons and updates keep working for old reports.
 */
function normalizeReport(raw) {
  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : new Date(0).toISOString();
  const reportId = typeof raw.reportId === 'string' && raw.reportId
    ? raw.reportId
    : `legacy-${sha256(`${raw.userId}|${createdAt}`).slice(0, 16)}`;

  return {
    ...raw,
    reportId,
    shortId: `CR-${sha256(reportId).slice(0, 6).toUpperCase()}`,
    userId: String(raw.userId || ''),
    reportedName: typeof raw.reportedName === 'string' ? raw.reportedName.slice(0, 100) : null,
    cheating: String(raw.cheating ?? '').slice(0, 500),
    proof: String(raw.proof ?? '').slice(0, 1000) || 'No proof provided',
    evidence: Array.isArray(raw.evidence)
      ? raw.evidence.filter(e => e && typeof e.url === 'string').slice(0, 3)
      : [],
    altStatus: ALT_STATUSES.includes(raw.altStatus) ? raw.altStatus : 'unknown',
    status: STATUSES.includes(raw.status) ? raw.status : 'open',
    reporterId: String(raw.reporterId || ''),
    guildId: raw.guildId ? String(raw.guildId) : null,
    createdAt,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : createdAt,
    history: Array.isArray(raw.history) ? raw.history.slice(-HISTORY_LIMIT) : [],
  };
}

function appendHistory(record, entry) {
  return { ...record, history: [...record.history, entry].slice(-HISTORY_LIMIT) };
}

function isModerator(interaction) {
  return Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild));
}

/** Returns 0 when the action is allowed, otherwise the whole seconds remaining. */
function createCooldown(windowMs) {
  const last = new Map();
  return function secondsRemaining(key) {
    const now = Date.now();
    const previous = last.get(key) || 0;
    const elapsed = now - previous;
    if (previous && elapsed < windowMs) return Math.ceil((windowMs - elapsed) / 1000);
    last.set(key, now);
    if (last.size > 10_000) {
      for (const [k, time] of last) if (now - time >= windowMs) last.delete(k);
    }
    return 0;
  };
}

function countByStatus(records) {
  const counts = { open: 0, 'under-review': 0, resolved: 0, dismissed: 0, alt: 0 };
  for (const record of records) {
    counts[record.status] = (counts[record.status] || 0) + 1;
    if (record.altStatus === 'alt') counts.alt += 1;
  }
  return counts;
}

function csvCell(value) {
  let text = value == null ? '' : String(value);
  // Neutralize spreadsheet formula injection (cells starting with = + - @ or a tab/CR).
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function toCsv(records) {
  const header = CSV_COLUMNS.join(',');
  const rows = records.map(record => CSV_COLUMNS
    .map(column => csvCell(column === 'evidence' ? record.evidence.map(e => e.url).join(' | ') : record[column]))
    .join(','));
  return [header, ...rows].join('\r\n');
}

module.exports = {
  ALT_LABELS,
  ALT_STATUSES,
  STATUSES,
  STATUS_COLORS,
  STATUS_LABELS,
  appendHistory,
  clip,
  countByStatus,
  createCooldown,
  discordTime,
  escapeMarkdown,
  isModerator,
  normalizeReport,
  toCsv,
};
