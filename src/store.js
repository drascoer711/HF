'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Same default as conversation-store.js. On Render, point DATA_FILE at the persistent disk.
const dataPath = process.env.DATA_FILE
  ? path.resolve(process.env.DATA_FILE)
  : path.join(__dirname, '..', 'cheaters.json');

// Removed reports are appended here instead of being destroyed, so mistakes are recoverable.
const archivePath = path.join(path.dirname(dataPath), 'removed-reports.jsonl');

function log(level, message, detail) {
  const entry = { time: new Date().toISOString(), level, scope: 'store', message };
  if (detail !== undefined) entry.detail = detail instanceof Error ? (detail.message || String(detail)) : String(detail);
  (level === 'error' ? console.error : console.log)(JSON.stringify(entry));
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Returns all report records. A missing file is treated as empty.
 * A corrupt file is backed up and the call throws, so commands fail visibly
 * instead of silently overwriting the data on the next write.
 */
function readRecords() {
  let raw;
  try {
    raw = fs.readFileSync(dataPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (!raw.trim()) return [];

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const backup = `${dataPath}.corrupt-${Date.now()}`;
    try { fs.copyFileSync(dataPath, backup); } catch { /* backup is best-effort */ }
    log('error', 'Report file is not valid JSON; backed up and refusing to continue.', error);
    throw new Error(`The report file is corrupt. A backup was saved as ${path.basename(backup)}.`);
  }

  if (!Array.isArray(parsed)) {
    throw new Error('The report file must contain a JSON array.');
  }
  return parsed.filter(isRecord);
}

/** Atomically replaces the report file: write to a temp file, then rename over the original. */
function writeRecords(records) {
  if (!Array.isArray(records)) throw new TypeError('writeRecords expects an array.');

  fs.mkdirSync(path.dirname(dataPath), { recursive: true });
  const tempPath = `${dataPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(records, null, 2), { mode: 0o600 });
    fs.renameSync(tempPath, dataPath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch { /* nothing to clean up */ }
    throw error;
  }
}

/**
 * Read-modify-write in one synchronous step. Because Node runs this without yielding,
 * two commands cannot interleave and lose each other's changes.
 */
function updateRecords(mutator) {
  const next = mutator(readRecords());
  if (!Array.isArray(next)) throw new TypeError('updateRecords mutator must return an array.');
  writeRecords(next);
  return next;
}

/**
 * Appends removed records to the archive as JSON lines. Call this inside updateRecords:
 * if it throws, the mutator fails before anything is written, so nothing is lost.
 */
function archiveRecords(records, meta = {}) {
  if (!records.length) return;
  fs.mkdirSync(path.dirname(archivePath), { recursive: true });
  const archivedAt = new Date().toISOString();
  const lines = records.map(record => JSON.stringify({ archivedAt, ...meta, record })).join('\n') + '\n';
  fs.appendFileSync(archivePath, lines, { mode: 0o600 });
}

module.exports = { readRecords, writeRecords, updateRecords, archiveRecords, dataPath, archivePath };
