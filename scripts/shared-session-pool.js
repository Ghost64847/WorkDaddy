'use strict';

// 共享会话池的纯逻辑与备份工具。
// 池模式的核心是「单份数据 + 归属转移」：所有账号共用同一批物理会话，
// 切号时只改 sessions.user_id，不复制消息文件。开启前把历史自动同步留下
// 的同源副本按语义指纹合并成一份，只有内容完全一致才允许删除副本。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function text(value) {
  return value == null ? '' : String(value).trim();
}

function validId(value) {
  if (typeof value !== 'string' || !value || value.length > 200) return false;
  if (value === '.' || value === '..') return false;
  if (/[\\/\x00-\x1f\x7f]/.test(value)) return false;
  if (/^[ .]|[ .]$/.test(value)) return false;
  if (/[<>:"|?*]/.test(value)) return false;
  return true;
}

function sessionSnapshotFingerprint(snapshot) {
  if (!snapshot || !snapshot.files || typeof snapshot.files.entries !== 'function' || snapshot.files.size === 0) return null;
  const entries = [];
  for (const [logicalPath, entry] of snapshot.files) {
    const relative = text(logicalPath);
    const hash = text(entry && (entry.semantic || entry.hash));
    if (!relative || !hash) return null;
    entries.push([relative, hash]);
  }
  entries.sort((left, right) => left[0].localeCompare(right[0]));
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

function pickCanonicalMember(candidates, context) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  return candidates.slice().sort((left, right) => {
    const leftHas = left.hasMessages ? 1 : 0;
    const rightHas = right.hasMessages ? 1 : 0;
    if (leftHas !== rightHas) return rightHas - leftHas;
    const leftKeep = context.keepSessionId && left.id === context.keepSessionId ? 1 : 0;
    const rightKeep = context.keepSessionId && right.id === context.keepSessionId ? 1 : 0;
    if (leftKeep !== rightKeep) return rightKeep - leftKeep;
    const leftSize = Number(context.sizeById && context.sizeById.get(left.id)) || 0;
    const rightSize = Number(context.sizeById && context.sizeById.get(right.id)) || 0;
    if (leftSize !== rightSize) return rightSize - leftSize;
    const leftCurrent = context.currentUid && left.uid === context.currentUid ? 1 : 0;
    const rightCurrent = context.currentUid && right.uid === context.currentUid ? 1 : 0;
    if (leftCurrent !== rightCurrent) return rightCurrent - leftCurrent;
    if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  })[0];
}

function planSharedPoolDedupe(options = {}) {
  const sessions = options.sessions && typeof options.sessions === 'object' ? options.sessions : {};
  const rows = Array.isArray(options.rows) ? options.rows : [];
  const fingerprintById = options.fingerprintById && typeof options.fingerprintById.get === 'function' ? options.fingerprintById : new Map();
  const sizeById = options.sizeById && typeof options.sizeById.get === 'function' ? options.sizeById : new Map();
  const currentUid = text(options.currentUid);
  const keepSessionId = text(options.keepSessionId);
  const rowById = new Map();
  for (const row of rows) {
    const id = text(row && row.id);
    if (!id) continue;
    if (row.deleted_at !== null && row.deleted_at !== undefined && Number(row.deleted_at) > 0) continue;
    rowById.set(id, { id, uid: text(row.user_id), updatedAt: Number(row.updated_at) || 0 });
  }
  const keep = [], remove = [], branches = [], conflicts = [];
  for (const lineageId of Object.keys(sessions)) {
    const lineage = sessions[lineageId];
    const members = Array.isArray(lineage && lineage.members) ? lineage.members : [];
    const seenIds = new Set();
    const candidates = [], branchMembers = [];
    for (const member of members) {
      const id = text(member && member.id);
      const uid = text(member && member.uid);
      if (!id || !uid || seenIds.has(id)) continue;
      seenIds.add(id);
      const row = rowById.get(id);
      if (!row) continue;
      const item = { lineageId, uid: row.uid, id, updatedAt: row.updatedAt };
      if (member.branchCopy === true) branchMembers.push(item);
      else candidates.push(item);
    }
    for (const item of branchMembers) branches.push(item);
    if (candidates.length < 2) continue;
    const fingerprints = candidates.map((item) => {
      const value = fingerprintById.get(item.id);
      return typeof value === 'string' && value.trim() ? value : null;
    });
    const missingFingerprint = fingerprints.some((value) => value === null);
    const differentContent = !missingFingerprint && new Set(fingerprints).size > 1;
    if (missingFingerprint || differentContent) {
      conflicts.push({ lineageId, members: candidates.slice(), reason: missingFingerprint ? 'missing-message-fingerprint' : 'different-message-content' });
      branches.push(...candidates);
      continue;
    }
    const canonical = pickCanonicalMember(candidates.map((item) => ({
      ...item, hasMessages: !!fingerprintById.get(item.id),
    })), { currentUid, keepSessionId, sizeById });
    if (!canonical) continue;
    keep.push(canonical);
    for (const item of candidates) {
      if (item.id !== canonical.id) remove.push(item);
    }
  }
  return { keep, remove, branches, conflicts };
}

function sharedPoolFingerprintTargets(sessions, rows) {
  const liveIds = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = text(row && row.id);
    if (!id) continue;
    if (row.deleted_at !== null && row.deleted_at !== undefined && Number(row.deleted_at) > 0) continue;
    liveIds.add(id);
  }
  const membersById = new Map();
  for (const lineageId of Object.keys(sessions || {})) {
    const lineage = sessions[lineageId];
    const members = Array.isArray(lineage && lineage.members) ? lineage.members : [];
    const ids = Array.from(new Set(members
      .map((member) => text(member && member.id))
      .filter((id) => validId(id) && liveIds.has(id))));
    if (ids.length < 2) continue;
    for (const id of ids) {
      const existing = membersById.get(id);
      membersById.set(id, existing ? Array.from(new Set(existing.concat(ids))) : ids.slice());
    }
  }
  return { candidateIds: Array.from(membersById.keys()), membersById };
}

function sqliteQuote(value) {
  return "'" + String(value || '').replace(/'/g, "''") + "'";
}

function looksLikeSqlite(file) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const header = Buffer.alloc(16);
      fs.readSync(fd, header, 0, 16, 0);
      return header.toString('utf8') === 'SQLite format 3\u0000';
    } finally { fs.closeSync(fd); }
  } catch (_) { return false; }
}

function vacuumIntoSnapshot(sessionDbPath, targetPath) {
  let stat;
  try { stat = fs.statSync(sessionDbPath); } catch (_) { return false; }
  if (!stat.isFile() || stat.size < 512) return false;
  try { fs.rmSync(targetPath, { force: true }); } catch (_) { return false; }
  let sqlite;
  try { sqlite = require('node:sqlite'); } catch (_) { return false; }
  let db;
  try {
    db = new sqlite.DatabaseSync(sessionDbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 8000');
    db.exec('VACUUM INTO ' + sqliteQuote(targetPath));
  } catch (_) {
    return false;
  } finally {
    try { if (db) db.close(); } catch (_) {}
  }
  return looksLikeSqlite(targetPath);
}

function backupSharedPoolState(options = {}) {
  const appDataDir = text(options.appDataDir);
  const sessionDbPath = text(options.sessionDbPath);
  const metaPath = text(options.metaPath);
  if (!appDataDir || !sessionDbPath || !metaPath) throw new Error('Missing shared pool backup arguments');
  const dbFileName = text(options.dbFileName) || 'workbuddy.db';
  const now = options.now instanceof Date ? options.now : new Date();
  const backupDir = path.join(appDataDir, 'shared-pool-backup');
  const tempDir = path.join(appDataDir, '.shared-pool-backup.tmp-' + process.pid + '-' + now.getTime());
  fs.mkdirSync(appDataDir, { recursive: true, mode: 0o700 });
  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
  const copied = [];
  let da = '';
  const oldDir = backupDir + '.old-' + process.pid + '-' + now.getTime();
  try {
    if (vacuumIntoSnapshot(sessionDbPath, path.join(tempDir, dbFileName))) {
      da = 'vacuum-into';
      copied.push(dbFileName);
    } else {
      if (!fs.existsSync(sessionDbPath)) throw new Error('Backup database does not exist');
      fs.copyFileSync(sessionDbPath, path.join(tempDir, dbFileName));
      copied.push(dbFileName);
      const walPath = sessionDbPath + '-wal';
      try {
        const before = fs.statSync(walPath).size + ':' + fs.statSync(walPath).mtimeMs;
        fs.copyFileSync(walPath, path.join(tempDir, dbFileName + '-wal'));
        const after = fs.statSync(walPath).size + ':' + fs.statSync(walPath).mtimeMs;
        if (before === after) copied.push(dbFileName + '-wal');
        else fs.rmSync(path.join(tempDir, dbFileName + '-wal'), { force: true });
      } catch (_) {}
    }
    let metaText = '{}';
    try { metaText = fs.readFileSync(metaPath, 'utf8'); } catch (_) {}
    fs.writeFileSync(path.join(tempDir, 'meta.json'), metaText, { mode: 0o600 });
    copied.push('meta.json');
    fs.writeFileSync(path.join(tempDir, 'manifest.json'), JSON.stringify({
      createdAt: now.toISOString(), files: copied, dbSnapshot: da,
    }, null, 2), { mode: 0o600 });
    let movedOld = false;
    if (fs.existsSync(backupDir)) {
      fs.renameSync(backupDir, oldDir);
      movedOld = true;
    }
    try {
      fs.renameSync(tempDir, backupDir);
    } catch (error) {
      if (movedOld) { try { fs.renameSync(oldDir, backupDir); } catch (_) {} }
      throw error;
    }
    if (movedOld) { try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch (_) {} }
    return { dir: backupDir, files: copied, dbSnapshot: da };
  } catch (error) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) {}
    throw error;
  }
}

function readSharedPoolBackupInfo(appDataDir, dbFileName = 'workbuddy.db') {
  const dir = path.join(text(appDataDir), 'shared-pool-backup');
  try {
    if (!fs.statSync(dir).isDirectory()) return { exists: false, dir: '', createdAt: null, files: [] };
    if (!fs.statSync(path.join(dir, dbFileName)).isFile()) return { exists: false, dir: '', createdAt: null, files: [] };
    let manifest = null;
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch (_) {}
    return { exists: true, dir, createdAt: manifest && manifest.createdAt ? manifest.createdAt : null, files: manifest && Array.isArray(manifest.files) ? manifest.files : [] };
  } catch (_) {
    return { exists: false, dir: '', createdAt: null, files: [] };
  }
}

module.exports = {
  sessionSnapshotFingerprint,
  pickCanonicalMember,
  planSharedPoolDedupe,
  sharedPoolFingerprintTargets,
  vacuumIntoSnapshot,
  backupSharedPoolState,
  readSharedPoolBackupInfo,
};
