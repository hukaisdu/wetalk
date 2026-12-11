// 数据库：schema、路径、以及几个薄查询封装。表与列的约定见 NOTATION.md。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DATA_DIR = path.resolve(process.env.WETALK_DATA_DIR ?? 'data');
export const FILES_DIR = path.join(DATA_DIR, 'files');
export const AVATARS_DIR = path.join(DATA_DIR, 'avatars');
fs.mkdirSync(FILES_DIR, { recursive: true });
fs.mkdirSync(AVATARS_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'wetalk.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS users (
    id           INTEGER PRIMARY KEY,
    username     TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT    NOT NULL,
    pw_salt      TEXT    NOT NULL,
    pw_hash      TEXT    NOT NULL,
    is_admin     INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT    PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS channels (
    id          INTEGER PRIMARY KEY,
    name        TEXT    NOT NULL UNIQUE COLLATE NOCASE,
    description TEXT    NOT NULL DEFAULT '',
    created_by  INTEGER REFERENCES users(id),
    created_at  INTEGER NOT NULL,
    archived_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS topics (
    id           INTEGER PRIMARY KEY,
    channel_id   INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    title        TEXT    NOT NULL,
    created_by   INTEGER REFERENCES users(id),
    created_at   INTEGER NOT NULL,
    last_post_at INTEGER NOT NULL,
    post_count   INTEGER NOT NULL DEFAULT 0,
    archived_at  INTEGER
  );

  CREATE TABLE IF NOT EXISTS messages (
    id         INTEGER PRIMARY KEY,
    topic_id   INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    user_id    INTEGER REFERENCES users(id),
    body       TEXT    NOT NULL DEFAULT '',
    reply_to   INTEGER REFERENCES messages(id),
    created_at INTEGER NOT NULL,
    edited_at  INTEGER,
    deleted_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS links (
    from_message INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    from_topic   INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    to_topic     INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (from_message, to_topic)
  );

  CREATE TABLE IF NOT EXISTS message_reads (
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    read_at    INTEGER NOT NULL,
    PRIMARY KEY (message_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS tags (
    id        INTEGER PRIMARY KEY,
    name      TEXT    NOT NULL UNIQUE,
    color     TEXT,
    is_public INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS user_tags (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tag_id  INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, tag_id)
  );

  CREATE TABLE IF NOT EXISTS channel_tags (
    channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    tag_id     INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (channel_id, tag_id)
  );

  CREATE TABLE IF NOT EXISTS topic_reads (
    topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    read_at  INTEGER NOT NULL,
    PRIMARY KEY (topic_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS ai_usage (
    user_id INTEGER NOT NULL,
    day     TEXT    NOT NULL,
    count   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  );

  CREATE TABLE IF NOT EXISTS message_summaries (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    content    TEXT    NOT NULL DEFAULT '',
    model      TEXT,
    status     TEXT    NOT NULL DEFAULT 'pending',
    error      TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS files (
    id         INTEGER PRIMARY KEY,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    name       TEXT    NOT NULL,
    mime       TEXT    NOT NULL,
    size       INTEGER NOT NULL,
    sha256     TEXT    NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS api_tokens (
    id           INTEGER PRIMARY KEY,
    user_id      INTEGER NOT NULL REFERENCES users(id),
    label        TEXT    NOT NULL,
    token_hash   TEXT    NOT NULL UNIQUE,
    can_write    INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    last_used_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS invites (
    email      TEXT PRIMARY KEY,
    created_by INTEGER REFERENCES users(id),
    created_at INTEGER NOT NULL,
    used_at    INTEGER
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_topics_channel ON topics(channel_id, last_post_at DESC);
  CREATE INDEX IF NOT EXISTS idx_messages_topic ON messages(topic_id, id);
  CREATE INDEX IF NOT EXISTS idx_files_message ON files(message_id);
  CREATE INDEX IF NOT EXISTS idx_links_to ON links(to_topic);
  CREATE INDEX IF NOT EXISTS idx_links_from ON links(from_topic);
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
`);

// 老库补列：CREATE TABLE IF NOT EXISTS 不会给已有表加字段
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
ensureColumn('channels', 'archived_at', 'INTEGER');
ensureColumn('topics', 'archived_at', 'INTEGER');
ensureColumn('users', 'bio', "TEXT NOT NULL DEFAULT ''");
ensureColumn('users', 'email', 'TEXT');
ensureColumn('users', 'can_invite', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('users', 'is_owner', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('tags', 'is_public', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('users', 'digest_subscribed', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('messages', 'via', 'TEXT');
ensureColumn('messages', 'mentions', 'TEXT');
ensureColumn('channels', 'pinned_at', 'INTEGER');
ensureColumn('topics', 'pinned_at', 'INTEGER');
ensureColumn('topics', 'moved_at', 'INTEGER');
ensureColumn('topics', 'moved_from', 'INTEGER');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL;');
db.exec(`
  CREATE TABLE IF NOT EXISTS email_codes (
    id          INTEGER PRIMARY KEY,
    email       TEXT    NOT NULL,
    purpose     TEXT    NOT NULL,
    code_hash   TEXT    NOT NULL,
    expires_at  INTEGER NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    consumed_at INTEGER,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_email_codes ON email_codes(email, created_at DESC);
`);
ensureColumn('users', 'avatar_sha', 'TEXT');
ensureColumn('users', 'avatar_mime', 'TEXT');

// 预编译语句按 SQL 文本缓存，避免每次请求重新 prepare。
const cache = new Map();
function stmt(sql) {
  let s = cache.get(sql);
  if (!s) {
    s = db.prepare(sql);
    cache.set(sql, s);
  }
  return s;
}

export const all = (sql, ...params) => stmt(sql).all(...params);
export const get = (sql, ...params) => stmt(sql).get(...params);
export const run = (sql, ...params) => stmt(sql).run(...params);

export function tx(fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function setting(key, fallback = null) {
  const row = get('SELECT value FROM settings WHERE key = ?', key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
}
