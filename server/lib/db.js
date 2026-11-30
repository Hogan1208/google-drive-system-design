'use strict';
/* SQLite metadata store (DESIGN.md S1-S3 in the SQLite dialect). All timestamps are epoch milliseconds. WAL mode. */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
  quota_bytes INTEGER NOT NULL DEFAULT 1073741824, used_bytes INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL REFERENCES users(id), parent_id TEXT, name TEXT NOT NULL,
  is_folder INTEGER NOT NULL DEFAULT 0, head_version INTEGER NOT NULL DEFAULT 0, size_bytes INTEGER NOT NULL DEFAULT 0,
  mime TEXT, trashed_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS files_name_uq ON files (owner_id, COALESCE(parent_id, ''), name) WHERE trashed_at IS NULL;
CREATE INDEX IF NOT EXISTS files_parent ON files (owner_id, parent_id, name);
CREATE TABLE IF NOT EXISTS file_versions (
  file_id TEXT NOT NULL, version INTEGER NOT NULL, size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
  manifest_id TEXT NOT NULL, created_by INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (file_id, version));
CREATE TABLE IF NOT EXISTS manifests (
  manifest_id TEXT PRIMARY KEY, file_id TEXT NOT NULL, version INTEGER NOT NULL, chunk_count INTEGER NOT NULL, bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS manifest_chunks (
  manifest_id TEXT NOT NULL, idx INTEGER NOT NULL, chunk_id TEXT NOT NULL, PRIMARY KEY (manifest_id, idx)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS manifest_chunks_by_chunk ON manifest_chunks (chunk_id);
CREATE TABLE IF NOT EXISTS chunks (
  chunk_id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, refcount INTEGER NOT NULL DEFAULT 0,
  storage_class TEXT NOT NULL DEFAULT 'hot', scheme TEXT NOT NULL DEFAULT '3x', stripe_id TEXT,
  locations TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, last_access_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS stripes (
  stripe_id TEXT PRIMARY KEY, chunk_id TEXT NOT NULL, scheme TEXT NOT NULL, k INTEGER NOT NULL, shards TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'ok');
CREATE TABLE IF NOT EXISTS upload_sessions (
  id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, file_id TEXT, name TEXT NOT NULL, parent_id TEXT, total_bytes INTEGER NOT NULL DEFAULT 0,
  declared TEXT NOT NULL DEFAULT '[]', received TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL DEFAULT 'open',
  base_version INTEGER, storage_class TEXT NOT NULL DEFAULT 'hot', device TEXT, mime TEXT,
  result_version INTEGER, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, committed_at INTEGER);
CREATE TABLE IF NOT EXISTS changes (
  owner_id INTEGER NOT NULL, change_id INTEGER NOT NULL, file_id TEXT NOT NULL, kind TEXT NOT NULL, version INTEGER,
  origin TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (owner_id, change_id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS file_acl (
  file_id TEXT NOT NULL, principal_type TEXT NOT NULL DEFAULT 'user', principal_id TEXT NOT NULL, role TEXT NOT NULL,
  PRIMARY KEY (file_id, principal_type, principal_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS acl_by_principal ON file_acl (principal_type, principal_id);
CREATE TABLE IF NOT EXISTS gc_candidates (chunk_id TEXT PRIMARY KEY, first_zero_ref_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, last_seen_at INTEGER NOT NULL);
`;

function openDb(dataDir, { reset = false } = {}) {
  if (reset) fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'drive.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=3000;');
  db.exec(SCHEMA);
  return { db, file };
}

function openReadOnly(file) {
  const ro = new DatabaseSync(file, { readOnly: true });
  ro.exec('PRAGMA busy_timeout=3000;');
  return ro;
}

const SAFE_PRAGMA = /^PRAGMA\s+(table_info|table_list|index_list|index_info|foreign_key_list|page_count|page_size|journal_mode|freelist_count|database_list)\b/i;
/** Read-only SQL console guard: one statement, SELECT / WITH / EXPLAIN / a few introspection PRAGMAs. */
function checkReadOnlySql(sql) {
  const s = String(sql || '').trim().replace(/;+\s*$/, '');
  if (!s) return 'empty statement';
  if (s.includes(';')) return 'one statement only';
  if (/^(select|with|explain)\b/i.test(s)) return null;
  if (SAFE_PRAGMA.test(s) && !s.includes('=')) return null;
  return 'only SELECT / EXPLAIN / PRAGMA (introspection) are allowed';
}

function runReadOnly(ro, sql, max = 500) {
  const err = checkReadOnlySql(sql);
  if (err) throw Object.assign(new Error(err), { status: 400, code: 'read_only_sql' });
  const stmt = ro.prepare(String(sql).trim().replace(/;+\s*$/, ''));
  const rows = stmt.all();
  const cols = rows.length ? Object.keys(rows[0]) : stmt.columns().map((c) => c.name);
  return { columns: cols, rows: rows.slice(0, max).map((r) => cols.map((c) => (typeof r[c] === 'bigint' ? Number(r[c]) : r[c]))), truncated: rows.length > max, count: rows.length };
}

module.exports = { openDb, openReadOnly, runReadOnly, checkReadOnlySql, SCHEMA };
