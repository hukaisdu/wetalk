// wetalk 服务端：一个 node:http 进程，零依赖。
// 数据存 SQLite，附件按 sha256 存盘；页面是 public/ 下的静态单页应用。
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

import { db, all, get, run, tx, setting, setSetting, DATA_DIR, FILES_DIR, AVATARS_DIR } from './db.mjs';
import { newToken } from './auth.mjs';
import { renderMarkdown, plainText } from './md.mjs';
import { sendMail, mailReady, setSmtpOverride } from './mail.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

const PORT = Number(process.env.PORT ?? 8770);
const HOST = process.env.HOST ?? '127.0.0.1';
const maxUploadBytes = () => (Number(siteConfig()['limits.maxUploadMb']) || 60) * 1024 * 1024;
const SESSION_DAYS = 90;

// ---------------------------------------------------------------- 小工具

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status }, extra);

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}
const fail = (res, status, message) => json(res, status, { error: message });

async function readJson(req, limit = 1 << 20) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, '请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, 'JSON 解析失败');
  }
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const text = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

const GUESS_MIME = {
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.c': 'text/x-c; charset=utf-8',
  '.cc': 'text/x-c++src; charset=utf-8',
  '.cpp': 'text/x-c++src; charset=utf-8',
  '.h': 'text/x-c-header; charset=utf-8',
  '.hpp': 'text/x-c++hdr; charset=utf-8',
  '.json': 'application/json',
  '.tex': 'text/x-tex; charset=utf-8',
  '.bib': 'text/x-bibtex; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

// ---------------------------------------------------------------- 会话

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

// 程序用的 API token：Authorization: Bearer wt_…
function tokenUser(req) {
  const auth = String(req.headers.authorization ?? '');
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  if (!m || !m[1].startsWith('wt_')) return null;
  const hash = hashToken(m[1]);
  const row = get(
    `SELECT t.id AS tid, t.can_write, t.last_used_at,
            u.id, u.username, u.display_name, u.bio, u.email, u.avatar_sha, u.is_admin, u.can_invite, u.digest_subscribed, u.is_owner
       FROM api_tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ?`,
    hash,
  );
  if (!row) return null;
  if (!row.last_used_at || Date.now() - row.last_used_at > 60_000) {
    run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', Date.now(), row.tid);
  }
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio ?? '',
    email: row.email ?? null,
    avatarSha: row.avatar_sha ?? null,
    isAdmin: !!row.is_admin || !!row.is_owner,
    isOwner: !!row.is_owner,
    tokenId: row.tid,
    canWrite: !!row.can_write,
  };
}

function currentUser(req) {
  const viaToken = tokenUser(req);
  if (viaToken) return viaToken;
  const token = parseCookies(req.headers.cookie ?? '')['wt'];
  if (!token) return null;
  const row = get(
    `SELECT s.expires_at, u.id, u.username, u.display_name, u.bio, u.email, u.avatar_sha, u.is_admin, u.can_invite, u.digest_subscribed, u.is_owner
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ?`,
    token,
  );
  if (!row) return null;
  if (row.expires_at < Date.now()) {
    run('DELETE FROM sessions WHERE token = ?', token);
    return null;
  }
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio ?? '',
    email: row.email ?? null,
    avatarSha: row.avatar_sha ?? null,
    isAdmin: !!row.is_admin || !!row.is_owner,
    isOwner: !!row.is_owner,
    canInvite: !!(row.can_invite || row.is_admin),
    digest: !!row.digest_subscribed,
  };
}

function startSession(req, res, userId) {
  const token = newToken();
  const now = Date.now();
  run(
    'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    token,
    userId,
    now,
    now + SESSION_DAYS * 86400_000,
  );
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader(
    'set-cookie',
    `wt=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`,
  );
}

const avatarUrl = (id, sha) => (sha ? `/api/avatars/${id}?v=${sha.slice(0, 10)}` : null);

const me = (u) => ({
  id: u.id,
  username: u.username,
  displayName: u.displayName,
  bio: u.bio ?? '',
  email: u.email ?? null,
  avatar: avatarUrl(u.id, u.avatarSha ?? u.avatar_sha ?? null),
  isAdmin: u.isAdmin,
  isOwner: !!u.isOwner,
  canInvite: !!u.canInvite,
  digest: !!u.digest,
});

// ---------------------------------------------------------------- SSE

const sseClients = new Set();

// 只把事件推给「看得见这个频道」的连接
function broadcast(payload) {
  if (!sseClients.size) return;
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      if (payload.channelId && client.user && !canSeeChannel(client.user, payload.channelId)) continue;
      client.res.write(line);
    } catch {
      sseClients.delete(client);
    }
  }
}

// ---------------------------------------------------------------- 序列化

function filesOf(messageId) {
  return all('SELECT id, name, mime, size FROM files WHERE message_id = ? ORDER BY id', messageId);
}

// ---------------------------------------------------------------- 站点配置
// 存在 settings 表里（JSON 字符串），没设过的回落到环境变量，再回落到默认值。

const DEFAULT_AI_URL = 'https://api.deepseek.com/chat/completions';

const SITE_DEFAULTS = () => ({
  'site.name': process.env.WETALK_SITE_NAME ?? 'WeTalk',
  'site.homeName': '',
  'site.homeUrl': '',
  'site.baseUrl': (process.env.WETALK_BASE_URL ?? '').replace(/\/$/, ''),
  'mail.host': process.env.WETALK_SMTP_HOST ?? '',
  'mail.port': Number(process.env.WETALK_SMTP_PORT ?? 0) || 465,
  'mail.user': process.env.WETALK_SMTP_USER ?? '',
  'mail.pass': process.env.WETALK_SMTP_PASS ?? '',
  'mail.from': process.env.WETALK_SMTP_FROM ?? process.env.WETALK_SMTP_USER ?? '',
  // null = 按端口自动判断（465 走隐式 TLS），设置页勾选后才会变成明确的 true/false
  'mail.secure':
    process.env.WETALK_SMTP_SECURE === '1' ? true : process.env.WETALK_SMTP_SECURE === '0' ? false : null,
  'ai.url': process.env.SUMMARY_API_URL ?? DEFAULT_AI_URL,
  'ai.key': process.env.SUMMARY_API_KEY ?? '',
  'ai.model': process.env.SUMMARY_MODEL ?? 'deepseek-chat',
  'ai.quota': 30,
  'maintenance.archiveDays': 7,
  'digest.hour': 21,
  'ui.quietHours': 24,
  'limits.maxUploadMb': (() => {
    const n = Number(process.env.WETALK_MAX_UPLOAD_MB ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 60;
  })(),
});

function siteConfig() {
  const out = {};
  for (const [k, dflt] of Object.entries(SITE_DEFAULTS())) {
    const raw = setting(k);
    if (raw === null) {
      out[k] = dflt;
      continue;
    }
    try {
      out[k] = JSON.parse(raw);
    } catch {
      out[k] = raw;
    }
  }
  return out;
}

function saveSiteConfig(patch) {
  const allowed = Object.keys(SITE_DEFAULTS());
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (allowed.includes(k)) setSetting(k, JSON.stringify(v));
  }
}

function mailConfigFromSite() {
  const c = siteConfig();
  const port = Number(c['mail.port']) || 465;
  return {
    host: String(c['mail.host'] ?? '').trim(),
    port,
    user: String(c['mail.user'] ?? '').trim(),
    pass: String(c['mail.pass'] ?? ''),
    from: String(c['mail.from'] ?? '').trim(),
    secure: c['mail.secure'] === null || c['mail.secure'] === undefined ? port === 465 : !!c['mail.secure'],
  };
}

function aiConfig() {
  const c = siteConfig();
  return {
    // 没填就用默认的 DeepSeek 地址，省得每个人都要手打一遍
    url:
      String(c['ai.url'] ?? '').trim() ||
      String(process.env.SUMMARY_API_URL ?? '').trim() ||
      'https://api.deepseek.com/chat/completions',
    key: String(c['ai.key'] ?? '').trim(),
    model: String(c['ai.model'] ?? 'deepseek-chat').trim() || 'deepseek-chat',
    quota: Number(c['ai.quota']) > 0 ? Number(c['ai.quota']) : 30,
  };
}

// ---------------------------------------------------------------- 频道可见性（标签）
// 频道没挂标签 = 公开；挂了标签 = 至少有一个匹配标签的人可见；管理员/站长恒可见。

function channelTagIds(channelId) {
  return all('SELECT tag_id FROM channel_tags WHERE channel_id = ?', channelId).map((r) => r.tag_id);
}

function userTagIds(userId) {
  return new Set(all('SELECT tag_id FROM user_tags WHERE user_id = ?', userId).map((r) => r.tag_id));
}

function canSeeChannel(user, channelId) {
  if (!user) return false;
  if (user.isAdmin || user.isOwner) return true;
  const ch = get('SELECT created_by FROM channels WHERE id = ?', channelId);
  if (ch && ch.created_by === user.id) return true; // 自己建的频道自己总能看到
  const need = channelTagIds(channelId);
  if (!need.length) return false; // 没挂标签 = 只有站长和管理员可见
  if (need.some((id) => get('SELECT is_public FROM tags WHERE id = ?', id)?.is_public)) return true; // 「所有人」标签
  const mine = userTagIds(user.id);
  return need.some((t) => mine.has(t));
}

function visibleChannelIds(user) {
  const rows = all('SELECT id FROM channels');
  return new Set(rows.filter((c) => canSeeChannel(user, c.id)).map((c) => c.id));
}

// 话题 → 频道 → 是否可见
function canSeeTopic(user, topicId) {
  const t = get('SELECT id, channel_id FROM topics WHERE id = ?', topicId);
  return !!t && canSeeChannel(user, t.channel_id);
}

// ---------------------------------------------------------------- [[双向引用]]

function resolveTopicRef(ref) {
  const clean = String(ref ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (clean.startsWith('#')) {
    const id = Number(clean.slice(1));
    return Number.isFinite(id) ? get('SELECT id, title, channel_id FROM topics WHERE id = ?', id) : null;
  }
  return get('SELECT id, title, channel_id FROM topics WHERE title = ?', clean) ?? null;
}

// 代码块/行内代码里的 [[…]] 不当引用（否则示例文本会被改坏）
function protectCode(body, store) {
  return String(body ?? '')
    .replace(/```[\s\S]*?```/g, (m) => `\u0002${store.push(m) - 1}\u0002`)
    .replace(/`[^`\n]+`/g, (m) => `\u0002${store.push(m) - 1}\u0002`);
}

function restoreCode(text, store) {
  return String(text ?? '').replace(/\u0002(\d+)\u0002/g, (_, i) => store[Number(i)] ?? '');
}

function extractLinks(body) {
  const store = [];
  const ids = new Set();
  for (const m of protectCode(body, store).matchAll(/\[\[([^\]|:]+?)\s*(?:([:|])\s*([^\]]*))?\]\]/g)) {
    const t = resolveTopicRef(m[1]);
    if (t) ids.add(t.id);
  }
  return [...ids];
}

// 渲染前把 [[…]] 换成普通 Markdown 链接，交给现有的渲染器
function linkifyTopicRefs(body) {
  const store = [];
  const protectedBody = protectCode(body, store);
  const out = protectedBody.replace(/\[\[([^\]|:]+?)\s*(?:([:|])\s*([^\]]*))?\]\]/g, (all, ref, sep, tail) => {
    const t = resolveTopicRef(ref);
    if (!t) return all;
    // 「|」后面是显示文字；「:」后面只是写给作者看的备注，渲染时用话题当前标题
    const text = (sep === '|' ? tail.trim() : '') || t.title;
    return `[${text.replace(/\]/g, '')}](#/c/${t.channel_id}/t/${t.id})`;
  });
  return restoreCode(out, store);
}

function recordLinks(messageId, topicId, body) {
  run('DELETE FROM links WHERE from_message = ?', messageId);
  const now = Date.now();
  for (const to of extractLinks(body)) {
    if (to === topicId) continue; // 自引用不记
    run(
      'INSERT OR IGNORE INTO links (from_message, from_topic, to_topic, created_at) VALUES (?, ?, ?, ?)',
      messageId,
      topicId,
      to,
      now,
    );
  }
}

// 从正文里挑出 @username，返回 [{ id, username, displayName }]
function extractMentions(body, authorId) {
  const names = new Set();
  const re = /@([a-zA-Z0-9_.-]{2,32})/g;
  let m;
  while ((m = re.exec(String(body ?? '')))) names.add(m[1].toLowerCase());
  const list = [...names];
  const rows = list.length
    ? all(
        `SELECT id, username, display_name FROM users WHERE lower(username) IN (${list.map(() => '?').join(',')})`,
        ...list,
      )
    : [];
  // 中文名也能 @：机器人叫「大开门」，就直接认这个称呼
  if (!NO_BOT && String(body ?? '').includes(`@${AI_NAME}`)) {
    const bot = get('SELECT id, username, display_name FROM users WHERE username = ?', AI_HANDLE);
    if (bot && !rows.some((r) => r.id === bot.id)) rows.push(bot);
  }
  return rows
    .filter((u) => u.id !== authorId)
    .map((u) => ({ id: u.id, username: u.username, displayName: u.display_name ?? u.username }));
}

function serializeMessage(row, { withFiles = true, withHtml = true } = {}) {
  const deleted = !!row.deleted_at;
  return {
    id: row.id,
    body: deleted ? '' : row.body,
    html: deleted || !withHtml ? '' : renderMarkdown(linkifyTopicRefs(row.body)),
    createdAt: row.created_at,
    via: row.via ?? null,
    mentions: (() => {
      try {
        return JSON.parse(row.mentions ?? '[]');
      } catch {
        return [];
      }
    })(),
    reads: row.reads ?? 0,
    replyCount: row.reply_count ?? 0,
    editedAt: row.edited_at ?? null,
    deletedAt: row.deleted_at ?? null,
    user: row.uid
      ? {
          id: row.uid,
          username: row.username,
          displayName: row.display_name,
          avatar: avatarUrl(row.uid, row.u_avatar_sha),
        }
      : null,
    replyTo: row.rid
      ? { id: row.rid, displayName: row.rname ?? '已删除', excerpt: row.rbody ? plainText(row.rbody, 60) : '' }
      : null,
    files: deleted || !withFiles ? [] : filesOf(row.id).map((f) => ({
      id: f.id,
      name: f.name,
      mime: f.mime,
      size: f.size,
    })),
  };
}

const MESSAGE_SQL = `
  SELECT m.id, m.topic_id, m.body, m.created_at, m.edited_at, m.deleted_at, m.reply_to, m.via, m.mentions,
         (SELECT COUNT(*) FROM message_reads r WHERE r.message_id = m.id) AS reads,
         (SELECT COUNT(*) FROM messages c WHERE c.reply_to = m.id AND c.deleted_at IS NULL) AS reply_count,
         u.id AS uid, u.username, u.display_name, u.avatar_sha AS u_avatar_sha,
         rm.id AS rid, rm.body AS rbody, ru.display_name AS rname
    FROM messages m
    LEFT JOIN users u ON u.id = m.user_id
    LEFT JOIN messages rm ON rm.id = m.reply_to
    LEFT JOIN users ru ON ru.id = rm.user_id`;

function messageRow(id) {
  return get(`${MESSAGE_SQL} WHERE m.id = ?`, id);
}

// ---------------------------------------------------------------- 上传

class SizeLimit extends Transform {
  constructor(max) {
    super();
    this.max = max;
    this.size = 0;
    this.hash = crypto.createHash('sha256');
    this.exceeded = false;
  }
  _transform(chunk, _enc, cb) {
    this.size += chunk.length;
    if (this.size > this.max) {
      this.exceeded = true;
      cb(httpError(413, '文件过大'));
      return;
    }
    this.hash.update(chunk);
    cb(null, chunk);
  }
}

async function storeUpload(req, maxBytes, dir = FILES_DIR) {
  const tmp = path.join(dir, `.tmp-${crypto.randomUUID()}`);
  const limiter = new SizeLimit(maxBytes);
  try {
    await pipeline(req, limiter, fs.createWriteStream(tmp));
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    if (limiter.exceeded) throw httpError(413, `文件超过 ${Math.round(maxBytes / 1048576)} MB 上限`);
    throw err;
  }
  const sha = limiter.hash.digest('hex');
  const sub = path.join(dir, sha.slice(0, 2));
  await fsp.mkdir(sub, { recursive: true });
  const dest = path.join(sub, sha);
  if (fs.existsSync(dest)) await fsp.rm(tmp, { force: true });
  else await fsp.rename(tmp, dest);
  return { sha, size: limiter.size };
}

// 删除没人再引用的 blob（同一个 sha 可能被多条消息共用）
function dropBlobIfUnused(sha) {
  if (get('SELECT id FROM files WHERE sha256 = ? LIMIT 1', sha)) return false;
  try {
    fs.unlinkSync(path.join(FILES_DIR, sha.slice(0, 2), sha));
    return true;
  } catch {
    return false;
  }
}

function safeFilename(name) {
  let n = String(name ?? '').replace(/[\u0000-\u001f\u007f/\\"]/g, '').trim();
  if (!n || n === '.' || n === '..') n = 'file';
  if (n.length > 180) {
    const dot = n.lastIndexOf('.');
    const ext = dot > 0 && n.length - dot <= 12 ? n.slice(dot) : '';
    n = n.slice(0, 180 - ext.length) + ext;
  }
  return n;
}

// ---------------------------------------------------------------- 路由表

const routes = [];
function add(method, pattern, handler, opts = {}) {
  routes.push({
    method: method.toUpperCase(),
    segs: pattern.split('/').filter(Boolean),
    handler,
    isPublic: !!opts.public,
  });
}

function match(method, pathname) {
  const segs = pathname.split('/').filter(Boolean);
  for (const r of routes) {
    if (r.method !== method || r.segs.length !== segs.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < r.segs.length; i++) {
      const p = r.segs[i];
      if (p.startsWith(':')) {
        params[p.slice(1)] = decodeURIComponent(segs[i]);
      } else if (p !== segs[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { handler: r.handler, params, isPublic: r.isPublic };
  }
  return null;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // curl / 同源导航
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function isManager(user, row) {
  return user.isAdmin || row.user_id === user.id || row.created_by === user.id;
}

// 归档 = 只读：话题本身或它所在频道归档后，都不能再写
function assertTopicWritable(topicId, user) {
  const row = get(
    `SELECT t.archived_at AS ta, c.archived_at AS ca
       FROM topics t JOIN channels c ON c.id = t.channel_id
      WHERE t.id = ?`,
    topicId,
  );
  if (!row) throw httpError(404, '话题不存在');
  if (user && !canSeeTopic(user, topicId)) throw httpError(404, '话题不存在');
  if (row.ta || row.ca) throw httpError(403, '已归档，只读');
}

// ---------------------------------------------------------------- 接口

add('GET', '/api/health', (_ctx) => json(_ctx.res, 200, { ok: true, name: 'wetalk' }), { public: true });

add('GET', '/api/state', (ctx) => {
  const setupRequired = get("SELECT COUNT(*) AS n FROM users WHERE username <> 'ai'").n === 0;
  const siteCfg = siteConfig();
  const homeUrl = String(siteCfg['site.homeUrl'] ?? '').trim();
  const siteInfo = {
    name: String(siteCfg['site.name'] ?? 'WeTalk'),
    setupWizard: setupWizardVisible(),
    homeName: String(siteCfg['site.homeName'] ?? '').trim(),
    homeUrl: /^https?:\/\//i.test(homeUrl) ? homeUrl : '',
    quietHours: Number(siteCfg['ui.quietHours']) || 24,
    maxUploadMb: Number(siteCfg['limits.maxUploadMb']) || 60,
  };
  if (!ctx.user) return json(ctx.res, 200, { user: null, setupRequired, site: siteInfo });

  const channelsAll = all(`
    SELECT c.id, c.name, c.description, c.created_by, c.created_at, c.archived_at, c.pinned_at,
           (SELECT COUNT(*) FROM topics t WHERE t.channel_id = c.id) AS topic_count,
           (SELECT MAX(t.last_post_at) FROM topics t WHERE t.channel_id = c.id) AS last_post_at,
           (SELECT MAX(m.id) FROM messages m JOIN topics t ON t.id = m.topic_id
             WHERE t.channel_id = c.id AND m.deleted_at IS NULL) AS last_message_id
      FROM channels c
      ORDER BY (c.archived_at IS NOT NULL), (c.pinned_at IS NULL), c.pinned_at DESC,
               COALESCE((SELECT MAX(t.last_post_at) FROM topics t
                          WHERE t.channel_id = c.id AND t.archived_at IS NULL), c.created_at) DESC,
               c.id`);
  const channels = channelsAll.filter((c) => canSeeChannel(ctx.user, c.id)).map((c) => ({
    id: c.id,
    name: c.name,
    description: c.description,
    createdBy: c.created_by,
    createdAt: c.created_at,
    archivedAt: c.archived_at ?? null,
    pinnedAt: c.pinned_at ?? null,
    tagIds: channelTagIds(c.id),
    topicCount: c.topic_count,
    lastPostAt: c.last_post_at ?? 0,
    lastMessageId: c.last_message_id ?? 0,
  }));

  const members = all(
    `SELECT id, username, display_name, bio, avatar_sha, is_admin, can_invite, is_owner FROM users
      ORDER BY (username = 'ai') DESC, is_owner DESC, is_admin DESC, id`,
  ).map((u) => ({
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    bio: u.bio ?? '',
    avatar: avatarUrl(u.id, u.avatar_sha),
    isAdmin: !!u.is_admin || !!u.is_owner,
    isOwner: !!u.is_owner,
    canInvite: !!(u.can_invite || u.is_admin),
    tagIds: all('SELECT tag_id FROM user_tags WHERE user_id = ?', u.id).map((r) => r.tag_id),
  }));

  const usage = get('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM files');
  json(ctx.res, 200, {
    user: me(ctx.user),
    setupRequired,
    site: siteInfo,
    storage: { files: usage.n, bytes: usage.bytes },
    channels,
    members,
    maxUploadMb: Math.round(maxUploadBytes() / 1048576),
  });
}, { public: true });

// ---------------------------------------------------------------- 输错冷却

// 连续输错要等：5s、10s、20s……最多 5 分钟；成功后清零
const loginFails = new Map();

function loginGate(...keys) {
  const now = Date.now();
  for (const key of keys) {
    const f = loginFails.get(key);
    if (f && f.until > now) {
      const wait = Math.ceil((f.until - now) / 1000);
      throw httpError(429, `输错太多次，请等 ${wait} 秒再试`, { retryAfter: wait });
    }
  }
}

function noteLoginFail(...keys) {
  const now = Date.now();
  let wait = 0;
  for (const key of keys) {
    const f = loginFails.get(key) ?? { count: 0, until: 0 };
    f.count += 1;
    f.until = now + Math.min(300, 5 * 2 ** (f.count - 1)) * 1000;
    loginFails.set(key, f);
    wait = Math.max(wait, Math.ceil((f.until - now) / 1000));
  }
  return wait;
}

const clearLoginFail = (...keys) => keys.forEach((k) => loginFails.delete(k));

// ---------------------------------------------------------------- 邮箱验证码

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE_TTL = 10 * 60_000;
const CODE_MAX_ATTEMPTS = 5;
const emailSends = new Map();
const ipSends = new Map();

// 白名单只在「站点已有成员而且名单里已经有邮箱」时才生效；
// 这样老库（成员都没有邮箱、名单是空的）第一次用邮箱登录还能进去，并成为管理员。
function whitelistActive() {
  return get('SELECT COUNT(*) AS n FROM users').n > 0 && get('SELECT COUNT(*) AS n FROM invites').n > 0;
}

// agent 标识：带 token 的请求带一个名字就够了
function agentTag(req) {
  const raw = String(req.headers['x-wetalk-agent'] ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 600);
  if (!raw) return null;
  if (!raw.startsWith('{')) return raw.slice(0, 40);
  // 兼容早期发过 JSON 的客户端
  try {
    const name = JSON.parse(raw)?.name;
    return typeof name === 'string' && name.trim() ? name.trim().slice(0, 40) : null;
  } catch {
    return raw.slice(0, 40);
  }
}

const clientIp = (req) =>
  String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '').split(',')[0].trim();

function normalizeEmail(value) {
  const email = text(value, 120).toLowerCase();
  if (!EMAIL_RE.test(email)) throw httpError(400, '邮箱格式不对');
  return email;
}

const hashCode = (code, salt) => crypto.scryptSync(String(code), salt, 32).toString('hex');

function issueCode(email, purpose) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const salt = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  run(
    'INSERT INTO email_codes (email, purpose, code_hash, expires_at, attempts, created_at) VALUES (?, ?, ?, ?, 0, ?)',
    email,
    purpose,
    `${salt}:${hashCode(code, salt)}`,
    now + CODE_TTL,
    now,
  );
  return code;
}

function checkCode(email, purpose, code) {
  const row = get(
    'SELECT * FROM email_codes WHERE email = ? AND purpose = ? AND consumed_at IS NULL ORDER BY id DESC LIMIT 1',
    email,
    purpose,
  );
  if (!row) throw httpError(400, '请先获取验证码');
  if (row.expires_at < Date.now()) throw httpError(400, '验证码已过期，请重新获取');
  if (row.attempts >= CODE_MAX_ATTEMPTS) throw httpError(429, '验证码错误次数太多，请重新获取');
  const [salt, expected] = String(row.code_hash).split(':');
  const actual = hashCode(code, salt);
  const ok = actual.length === expected.length && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
  if (!ok) {
    run('UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?', row.id);
    throw httpError(401, '验证码不对');
  }
  return row;
}

function throttleEmail(email, ip) {
  const now = Date.now();
  const own = (emailSends.get(email) ?? []).filter((t) => now - t < 3600_000);
  if (own.length && now - own[own.length - 1] < 60_000) {
    const wait = Math.ceil((60_000 - (now - own[own.length - 1])) / 1000);
    throw httpError(429, `一分钟内已经发过，请等 ${wait} 秒`, { retryAfter: wait });
  }
  if (own.length >= 5) throw httpError(429, '这个邮箱一小时内发太多次了');
  const byIp = (ipSends.get(ip) ?? []).filter((t) => now - t < 3600_000);
  if (byIp.length >= 20) throw httpError(429, '请求太频繁，稍后再试');
  own.push(now);
  emailSends.set(email, own);
  byIp.push(now);
  ipSends.set(ip, byIp);
}

function markInviteUsed(email) {
  run('UPDATE invites SET used_at = ? WHERE email = ? AND used_at IS NULL', Date.now(), email);
}

async function deliverLoginCode(email) {
  const code = issueCode(email, 'login');
  await sendMail({
    to: email,
    subject: `${siteConfig()['site.name'] ?? 'WeTalk'} 登录验证码`,
    text: `你的登录验证码是 ${code}，10 分钟内有效。\n如果不是你本人操作，忽略这封邮件即可。`,
  });
  return code;
}

// 首次初始化向导：只有「开了开关 + 一个用户都没有 + 没配 SMTP」时才可用
// 接口可用条件：开关打开 + 还没有任何真实用户（配错了还能重来）
function setupWizardOn() {
  if (process.env.WETALK_SETUP !== '1') return false;
  return get("SELECT COUNT(*) AS n FROM users WHERE username <> 'ai'").n === 0;
}

// 什么时候在登录页展示向导：还没配好发信邮箱
const setupWizardVisible = () => setupWizardOn() && !mailReady();

add('POST', '/api/auth/setup', async (ctx) => {
  if (!setupWizardOn()) throw httpError(403, '初始化向导没有开启');
  const body = await readJson(ctx.req);
  const email = normalizeEmail(body.email);
  const smtp = body.smtp ?? {};
  const host = text(smtp.host, 120);
  if (!host) throw httpError(400, '请填 SMTP 服务器');
  const port = Number(smtp.port) || 465;
  const cfg = {
    host,
    port,
    user: text(smtp.user, 120),
    pass: String(smtp.pass ?? '').slice(0, 200),
    from: text(smtp.from, 120) || text(smtp.user, 120),
    secure: port === 465,
  };

  // 先拿这套配置试发一封，成功才写进设置——配错了不会留下半吊子配置
  const prev = mailConfigFromSite();
  setSmtpOverride(cfg);
  try {
    await deliverLoginCode(email);
  } catch (err) {
    setSmtpOverride(prev);
    console.error('初始化发信失败:', err.message);
    throw httpError(400, `发不出去：${err.message}`);
  }
  saveSiteConfig({
    'mail.host': cfg.host,
    'mail.port': cfg.port,
    'mail.user': cfg.user,
    'mail.pass': cfg.pass,
    'mail.from': cfg.from,
    'mail.secure': cfg.secure,
  });
  json(ctx.res, 200, { ok: true });
}, { public: true });

add('POST', '/api/auth/email/code', async (ctx) => {
  const body = await readJson(ctx.req);
  const email = normalizeEmail(body.email);
  const gated = whitelistActive();
  if (gated && !get('SELECT email FROM invites WHERE email = ?', email)) {
    throw httpError(403, '这个邮箱不在白名单里，请让管理员邀请');
  }
  throttleEmail(email, clientIp(ctx.req));

  try {
    await deliverLoginCode(email);
  } catch (err) {
    console.error('发信失败:', err.message);
    throw httpError(502, '邮件发送失败，请稍后再试');
  }
  json(ctx.res, 200, { ok: true, dev: !mailReady() });
}, { public: true });

add('POST', '/api/auth/email/login', async (ctx) => {
  const body = await readJson(ctx.req);
  const email = normalizeEmail(body.email);
  const code = text(body.code, 10).replace(/\s/g, '');
  const ip = clientIp(ctx.req);
  loginGate(`email:${email}`, `ip:${ip}`);
  if (!code) throw httpError(400, '请填验证码');

  let row;
  try {
    row = checkCode(email, 'login', code);
  } catch (err) {
    if (err.status === 401) {
      const wait = noteLoginFail(`email:${email}`, `ip:${ip}`);
      throw httpError(401, `验证码不对，请等 ${wait} 秒再试`, { retryAfter: wait });
    }
    throw err;
  }
  clearLoginFail(`email:${email}`, `ip:${ip}`);

  let user = get('SELECT * FROM users WHERE email = ?', email);
  if (!user) {
    const count = get("SELECT COUNT(*) AS n FROM users WHERE username <> 'ai'").n;
    const ownerless = !get('SELECT id FROM users WHERE is_owner = 1');
    const gated = whitelistActive();
    if (gated && !get('SELECT * FROM invites WHERE email = ?', email)) {
      throw httpError(403, '这个邮箱不在白名单里，请让管理员邀请');
    }
    const base = email.split('@')[0].replace(/[^a-z0-9_.-]/g, '').slice(0, 20) || 'member';
    let username = base.length >= 3 ? base : `${base}${crypto.randomBytes(2).toString('hex')}`;
    let n = 1;
    while (get('SELECT id FROM users WHERE username = ?', username)) username = `${base}${n++}`.slice(0, 32);
    const info = run(
      `INSERT INTO users (username, display_name, pw_salt, pw_hash, is_admin, is_owner, created_at, email)
       VALUES (?, ?, '', '', ?, ?, ?, ?)`,
      username,
      base,
      count === 0 || ownerless ? 1 : 0,
      ownerless ? 1 : 0,
      Date.now(),
      email,
    );
    user = get('SELECT * FROM users WHERE id = ?', Number(info.lastInsertRowid));
    run(
      'INSERT OR IGNORE INTO invites (email, created_by, created_at) VALUES (?, ?, ?)',
      email,
      user.id,
      Date.now(),
    );
    markInviteUsed(email);
  }

  run('UPDATE email_codes SET consumed_at = ? WHERE id = ?', Date.now(), row.id);
  emailSends.delete(email);
  startSession(ctx.req, ctx.res, user.id);
  json(ctx.res, 200, { user: me({ ...user, displayName: user.display_name, isAdmin: !!user.is_admin }) });
}, { public: true });

// 给已有账号绑邮箱（老账号用密码登录一次，绑好以后就能用验证码）
add('POST', '/api/me/email/code', async (ctx) => {
  const body = await readJson(ctx.req);
  const email = normalizeEmail(body.email);
  if (get('SELECT id FROM users WHERE email = ? AND id <> ?', email, ctx.user.id)) {
    throw httpError(409, '这个邮箱已经绑定了别的账号');
  }
  throttleEmail(email, clientIp(ctx.req));
  const code = issueCode(email, 'bind');
  try {
    await sendMail({
      to: email,
      subject: 'WeTalk 绑定邮箱验证码',
      text: `你的验证码是 ${code}，10 分钟内有效。\n绑定后可以用这个邮箱加验证码登录。`,
    });
  } catch (err) {
    console.error('发信失败:', err.message);
    throw httpError(502, '邮件发送失败，请稍后再试');
  }
  json(ctx.res, 200, { ok: true });
});

add('POST', '/api/me/email', async (ctx) => {
  const body = await readJson(ctx.req);
  const email = normalizeEmail(body.email);
  if (get('SELECT id FROM users WHERE email = ? AND id <> ?', email, ctx.user.id)) {
    throw httpError(409, '这个邮箱已经绑定了别的账号');
  }
  const row = checkCode(email, 'bind', text(body.code, 10).replace(/\s/g, ''));
  run('UPDATE email_codes SET consumed_at = ? WHERE id = ?', Date.now(), row.id);
  emailSends.delete(email);
  run('UPDATE users SET email = ? WHERE id = ?', email, ctx.user.id);
  run(
    'INSERT OR IGNORE INTO invites (email, created_by, created_at) VALUES (?, ?, ?)',
    email,
    ctx.user.id,
    Date.now(),
  );
  markInviteUsed(email);
  json(ctx.res, 200, { email });
});

const tokenRates = new Map();

function rateToken(id, isWrite) {
  const now = Date.now();
  const slot = tokenRates.get(id) ?? { reads: [], writes: [] };
  slot.reads = slot.reads.filter((t) => now - t < 60_000);
  slot.writes = slot.writes.filter((t) => now - t < 60_000);
  if (isWrite) {
    if (slot.writes.length >= 20) throw httpError(429, '写操作太频繁（每分钟最多 20 次）', { retryAfter: 30 });
    slot.writes.push(now);
  } else {
    if (slot.reads.length >= 120) throw httpError(429, '读操作太频繁（每分钟最多 120 次）', { retryAfter: 30 });
    slot.reads.push(now);
  }
  tokenRates.set(id, slot);
}

add('GET', '/api/admin/settings', (ctx) => {
  if (!ctx.user.isOwner) throw httpError(403, '只有站长能看站点设置');
  const c = siteConfig();
  const mask = (v) => (String(v ?? '').length ? `•••• ${String(v).slice(-4)}` : '');
  json(ctx.res, 200, {
    settings: {
      'site.name': c['site.name'],
      'site.homeName': c['site.homeName'],
      'site.homeUrl': c['site.homeUrl'],
      'site.baseUrl': c['site.baseUrl'],
      'mail.host': c['mail.host'],
      'mail.port': c['mail.port'],
      'mail.user': c['mail.user'],
      'mail.from': c['mail.from'],
      'mail.secure': c['mail.secure'],
      'mail.passSet': !!String(c['mail.pass'] ?? '').length,
      'mail.passMasked': mask(c['mail.pass']),
      'ai.url': c['ai.url'],
      'ai.model': c['ai.model'],
      'ai.quota': c['ai.quota'],
      'ai.keySet': !!String(c['ai.key'] ?? '').length,
      'ai.keyMasked': mask(c['ai.key']),
      'maintenance.archiveDays': c['maintenance.archiveDays'],
      'digest.hour': c['digest.hour'],
      'ui.quietHours': c['ui.quietHours'],
      'limits.maxUploadMb': c['limits.maxUploadMb'],
    },
    mailReady: mailReady(),
    aiReady: modelConfigured(),
  });
});

add('PUT', '/api/admin/settings', async (ctx) => {
  if (!ctx.user.isOwner) throw httpError(403, '只有站长能改站点设置');
  const body = await readJson(ctx.req);
  const patch = {};
  for (const [k, v] of Object.entries(body?.settings ?? {})) {
    if (k === 'mail.pass' || k === 'ai.key') {
      if (typeof v === 'string' && v.length) patch[k] = v;
      continue;
    }
    // 侧栏外链只认 http(s)，否则留空；免得一个手滑把 javascript: 写进链接
    if (k === 'site.homeUrl') {
      const url = String(v ?? '').trim();
      if (url && !/^https?:\/\//i.test(url)) throw httpError(400, '外链地址要以 http:// 或 https:// 开头');
      patch[k] = url;
      continue;
    }
    if (k === 'site.homeName') {
      patch[k] = String(v ?? '').trim().slice(0, 40);
      continue;
    }
    if (v === undefined) continue;
    patch[k] = v;
  }
  saveSiteConfig(patch);
  if (Object.keys(patch).some((k) => k.startsWith('mail.'))) setSmtpOverride(mailConfigFromSite());
  json(ctx.res, 200, { ok: true });
});

add('POST', '/api/admin/test-mail', async (ctx) => {
  if (!ctx.user.isOwner) throw httpError(403, '只有站长能测试邮件');
  const body = await readJson(ctx.req).catch(() => ({}));
  const to = String(body?.to ?? ctx.user.email ?? '').trim();
  if (!to) throw httpError(400, '没有收件地址');
  setSmtpOverride(mailConfigFromSite());
  if (!mailReady()) throw httpError(400, '还没配置 SMTP');
  await sendMail({ to, subject: `${siteConfig()['site.name']} 测试邮件`, text: '这是一封来自站点设置页的测试邮件。' });
  json(ctx.res, 200, { ok: true, to });
});

add('POST', '/api/admin/test-ai', async (ctx) => {
  if (!ctx.user.isOwner) throw httpError(403, '只有站长能测试模型');
  const ai = aiConfig();
  if (!ai.url) throw httpError(400, '还没配置模型地址');
  const started = Date.now();
  const res = await fetch(ai.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(ai.key ? { authorization: `Bearer ${ai.key}` } : {}),
    },
    body: JSON.stringify({
      model: ai.model,
      temperature: 0.2,
      messages: [{ role: 'user', content: '只回两个字：可用' }],
    }),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  json(ctx.res, 200, {
    ok: res.ok,
    status: res.status,
    ms: Date.now() - started,
    sample: text.slice(0, 200),
  });
});

add('GET', '/api/admin/backup.db', (ctx) => {
  if (!ctx.user.isOwner) throw httpError(403, '只有站长能下载备份');
  const src = path.join(DATA_DIR, 'wetalk.db');
  const tmp = path.join(DATA_DIR, `backup-${Date.now()}.db`);
  run('PRAGMA wal_checkpoint(TRUNCATE)');
  fs.copyFileSync(src, tmp);
  const buf = fs.readFileSync(tmp);
  fs.unlinkSync(tmp);
  ctx.res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-disposition': `attachment; filename="wetalk-${new Date().toISOString().slice(0, 10)}.db"`,
    'content-length': buf.length,
  });
  ctx.res.end(buf);
});

add('POST', '/api/me/digest', async (ctx) => {
  const body = await readJson(ctx.req);
  if (!ctx.user.email) throw httpError(400, '先绑定邮箱才能收日报');
  run('UPDATE users SET digest_subscribed = ? WHERE id = ?', body.subscribed ? 1 : 0, ctx.user.id);
  json(ctx.res, 200, { digest: !!body.subscribed });
});

add('GET', '/api/me/tokens', (ctx) => {
  const rows = all(
    'SELECT id, label, can_write, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY id DESC',
    ctx.user.id,
  );
  json(ctx.res, 200, {
    tokens: rows.map((r) => ({
      id: r.id,
      label: r.label,
      canWrite: !!r.can_write,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at ?? null,
    })),
  });
});

add('POST', '/api/me/tokens', async (ctx) => {
  if (ctx.user.tokenId) throw httpError(403, 'token 不能再建 token');
  const body = await readJson(ctx.req);
  const label = text(body.label, 40);
  const count = get('SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?', ctx.user.id).n;
  if (count >= 20) throw httpError(400, '一个人最多 20 个 token');
  const token = `wt_${crypto.randomBytes(24).toString('base64url')}`;
  const info = run(
    'INSERT INTO api_tokens (user_id, label, token_hash, can_write, created_at) VALUES (?, ?, ?, ?, ?)',
    ctx.user.id,
    label,
    hashToken(token),
    body.canWrite ? 1 : 0,
    Date.now(),
  );
  json(ctx.res, 200, { id: Number(info.lastInsertRowid), token, label, canWrite: !!body.canWrite });
});

add('DELETE', '/api/me/tokens/:id', (ctx) => {
  if (ctx.user.tokenId) throw httpError(403, 'token 不能删 token');
  run('DELETE FROM api_tokens WHERE id = ? AND user_id = ?', ctx.params.id, ctx.user.id);
  json(ctx.res, 200, { ok: true });
});

add('POST', '/api/me/logout-all', (ctx) => {
  run('DELETE FROM sessions WHERE user_id = ?', ctx.user.id);
  ctx.res.setHeader('set-cookie', 'wt=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  json(ctx.res, 200, { ok: true });
});

add('POST', '/api/logout', (ctx) => {
  const token = parseCookies(ctx.req.headers.cookie ?? '')['wt'];
  if (token) run('DELETE FROM sessions WHERE token = ?', token);
  ctx.res.setHeader('set-cookie', 'wt=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  json(ctx.res, 200, { ok: true });
}, { public: true });

add('GET', '/api/tags', (ctx) => {
  json(ctx.res, 200, { tags: all('SELECT id, name, color, is_public FROM tags ORDER BY is_public DESC, name') });
});

add('POST', '/api/tags', async (ctx) => {
  if (!ctx.user.isAdmin) throw httpError(403, '只有管理员能建标签');
  const body = await readJson(ctx.req);
  const name = text(body.name, 40);
  if (!name) throw httpError(400, '标签名不能为空');
  if (get('SELECT id FROM tags WHERE name = ?', name)) throw httpError(409, '这个标签已经存在');
  const isPublic = body.public === true ? 1 : 0;
  const info = run('INSERT INTO tags (name, is_public) VALUES (?, ?)', name, isPublic);
  json(ctx.res, 200, { tag: { id: Number(info.lastInsertRowid), name, color: null, is_public: isPublic } });
});

add('DELETE', '/api/tags/:id', (ctx) => {
  if (!ctx.user.isAdmin) throw httpError(403, '只有管理员能删标签');
  run('DELETE FROM tags WHERE id = ?', ctx.params.id);
  json(ctx.res, 200, { ok: true });
});

add('PATCH', '/api/users/:id/tags', async (ctx) => {
  if (!ctx.user.isAdmin) throw httpError(403, '只有管理员能改标签');
  const body = await readJson(ctx.req);
  const ids = Array.isArray(body.tagIds) ? body.tagIds.map(Number).filter(Number.isFinite) : [];
  tx(() => {
    run('DELETE FROM user_tags WHERE user_id = ?', ctx.params.id);
    for (const id of ids) run('INSERT OR IGNORE INTO user_tags (user_id, tag_id) VALUES (?, ?)', ctx.params.id, id);
  });
  json(ctx.res, 200, { ok: true });
});

add('PATCH', '/api/channels/:id/tags', async (ctx) => {
  if (!ctx.user.isAdmin) throw httpError(403, '只有管理员能改频道可见范围');
  const body = await readJson(ctx.req);
  const ids = Array.isArray(body.tagIds) ? body.tagIds.map(Number).filter(Number.isFinite) : [];
  tx(() => {
    run('DELETE FROM channel_tags WHERE channel_id = ?', ctx.params.id);
    for (const id of ids) run('INSERT OR IGNORE INTO channel_tags (channel_id, tag_id) VALUES (?, ?)', ctx.params.id, id);
  });
  broadcast({ type: 'channels' });
  json(ctx.res, 200, { ok: true });
});

add('GET', '/api/invites', (ctx) => {
  if (!ctx.user.isAdmin && !ctx.user.canInvite) throw httpError(403, '没有邀请权限');
  const rows = all(
    `SELECT i.email, i.created_at, i.used_at, u.id AS user_id, u.display_name
       FROM invites i LEFT JOIN users u ON u.email = i.email
      ORDER BY i.created_at DESC`,
  );
  json(ctx.res, 200, {
    invites: rows.map((r) => ({
      email: r.email,
      createdAt: r.created_at,
      usedAt: r.used_at ?? null,
      registered: !!r.user_id,
      displayName: r.display_name ?? null,
    })),
  });
});

async function notifyInvite(email, req) {
  // 开发模式（没配 SMTP）时 sendMail 会把内容写进 outbox.log，这里不再提前返回
  const base = String(siteConfig()['site.baseUrl'] ?? '').replace(/\/$/, '') || `http://${req.headers.host ?? 'localhost'}`;
  try {
    await sendMail({
      to: email,
      subject: 'WeTalk：你已被加入课题组讨论区（白名单）',
      text: [
        '你好，',
        '',
        '管理员把你加进了 WeTalk 的白名单。WeTalk 是我们课题组的讨论区：',
        '按频道 / 话题组织讨论，可以发公式、传文件。',
        '',
        `现在你可以用这个邮箱（${email}）登录了：`,
        '',
        `1. 打开 ${base}`,
        `2. 在「邮箱」里填：${email}`,
        '3. 点「获取验证码」，到这个邮箱收一封 6 位数字的邮件（10 分钟内有效，没看到就看下垃圾箱）',
        '4. 填上验证码，点「登录 / 进入」',
        '',
        '第一次登录会自动建好你的账号；以后用这个邮箱再登录，不用再找任何人要邀请。',
        '登录后点左下角自己的名字，可以改昵称、传头像、写个性签名。',
        '',
        '如果这不是你本人，忽略这封邮件即可——没有验证码，谁也进不去。',
        '',
      ].join('\n'),
    });
  } catch (err) {
    console.error('邀请邮件发送失败:', err.message);
  }
}

add('POST', '/api/invites', async (ctx) => {
  if (!ctx.user.isAdmin && !ctx.user.canInvite) throw httpError(403, '没有邀请权限');
  const body = await readJson(ctx.req);
  const email = normalizeEmail(body.email);
  if (get('SELECT email FROM invites WHERE email = ?', email)) throw httpError(409, '这个邮箱已经在白名单里');
  run('INSERT INTO invites (email, created_by, created_at) VALUES (?, ?, ?)', email, ctx.user.id, Date.now());
  await notifyInvite(email, ctx.req);
  json(ctx.res, 200, { email });
});

add('DELETE', '/api/invites/:email', (ctx) => {
  if (!ctx.user.isAdmin) throw httpError(403, '只有管理员能移除');
  const email = String(ctx.params.email).toLowerCase();
  const linked = get('SELECT id, is_admin FROM users WHERE email = ?', email);
  if (linked?.is_admin) throw httpError(400, '管理员邮箱不能从白名单移除');
  run('DELETE FROM invites WHERE email = ?', email);
  // 收回权限要立刻生效：已经登录的会话一并作废
  if (linked) {
    run('DELETE FROM sessions WHERE user_id = ?', linked.id);
    run('DELETE FROM api_tokens WHERE user_id = ?', linked.id);
  }
  json(ctx.res, 200, { ok: true });
});

add('PATCH', '/api/me', async (ctx) => {
  const body = await readJson(ctx.req);
  const row = get('SELECT * FROM users WHERE id = ?', ctx.user.id);
  const displayName = body.display_name === undefined ? row.display_name : text(body.display_name, 40);
  const bio = body.bio === undefined ? row.bio : text(body.bio, 200);
  if (!displayName) throw httpError(400, '昵称不能为空');
  run('UPDATE users SET display_name = ?, bio = ? WHERE id = ?', displayName, bio, ctx.user.id);
  const updated = get('SELECT * FROM users WHERE id = ?', ctx.user.id);
  json(ctx.res, 200, { user: me({ ...updated, displayName: updated.display_name, isAdmin: !!updated.is_admin }) });
});

// 头像：客户端已裁成方形，这里只校验格式与大小
add('POST', '/api/me/avatar', async (ctx) => {
  const { sha } = await storeUpload(ctx.req, 2 * 1024 * 1024, AVATARS_DIR);
  const disk = path.join(AVATARS_DIR, sha.slice(0, 2), sha);
  const head = Buffer.alloc(12);
  const fd = fs.openSync(disk, 'r');
  fs.readSync(fd, head, 0, 12, 0);
  fs.closeSync(fd);

  let mime = null;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) mime = 'image/jpeg';
  else if (head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) mime = 'image/png';
  else if (head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP') mime = 'image/webp';
  if (!mime) throw httpError(400, '只支持 JPEG / PNG / WebP');

  run('UPDATE users SET avatar_sha = ?, avatar_mime = ? WHERE id = ?', sha, mime, ctx.user.id);
  json(ctx.res, 200, { avatar: avatarUrl(ctx.user.id, sha) });
});

add('DELETE', '/api/me/avatar', (ctx) => {
  run('UPDATE users SET avatar_sha = NULL, avatar_mime = NULL WHERE id = ?', ctx.user.id);
  json(ctx.res, 200, { ok: true });
});

add('GET', '/api/avatars/:id', (ctx) => {
  const u = get('SELECT id, avatar_sha, avatar_mime FROM users WHERE id = ?', ctx.params.id);
  if (!u || !u.avatar_sha) throw httpError(404, '没有头像');
  const disk = path.join(AVATARS_DIR, u.avatar_sha.slice(0, 2), u.avatar_sha);
  if (!fs.existsSync(disk)) throw httpError(404, '头像文件不在了');
  ctx.res.writeHead(200, {
    'content-type': u.avatar_mime ?? 'image/jpeg',
    'cache-control': 'private, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
  });
  fs.createReadStream(disk).pipe(ctx.res);
});

// 名片：资料 + 统计 + 近 26 周活跃
add('PATCH', '/api/users/:id/role', async (ctx) => {
  if (!ctx.user.isAdmin) throw httpError(403, '只有管理员能改角色');
  const target = get('SELECT id, is_admin, can_invite, is_owner FROM users WHERE id = ?', ctx.params.id);
  if (!target) throw httpError(404, '成员不存在');
  if (target.is_owner) throw httpError(403, '站长的角色不能改');
  const body = await readJson(ctx.req);
  const nextAdmin = body.admin === undefined ? !!target.is_admin : !!body.admin;
  // 管理员本来就包含邀请权限，勾上管理员就等于勾上可邀请
  const nextInvite = nextAdmin ? true : body.invite === undefined ? !!target.can_invite : !!body.invite;
  if (!!target.is_admin && !nextAdmin) {
    const admins = get('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1').n;
    if (admins <= 1) throw httpError(400, '至少留一个管理员');
  }
  run('UPDATE users SET is_admin = ?, can_invite = ? WHERE id = ?', nextAdmin ? 1 : 0, nextInvite ? 1 : 0, target.id);
  json(ctx.res, 200, { id: target.id, isAdmin: nextAdmin, canInvite: nextInvite });
});

add('GET', '/api/users/:id', (ctx) => {
  const u = get('SELECT id, username, display_name, bio, avatar_sha, is_admin, created_at FROM users WHERE id = ?', ctx.params.id);
  if (!u) throw httpError(404, '成员不存在');
  const messages = get('SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND deleted_at IS NULL', u.id).n;
  const topics = get('SELECT COUNT(*) AS n FROM topics WHERE created_by = ?', u.id).n;
  json(ctx.res, 200, {
    user: {
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      bio: u.bio ?? '',
      avatar: avatarUrl(u.id, u.avatar_sha),
      isAdmin: !!u.is_admin,
      joinedAt: u.created_at,
    },
    stats: { messages, topics },
  });
});

add('GET', '/api/users/:id/activity', (ctx) => {
  const u = get('SELECT id FROM users WHERE id = ?', ctx.params.id);
  if (!u) throw httpError(404, '成员不存在');
  const weeks = Math.min(Math.max(Number(ctx.url.searchParams.get('weeks') ?? 26), 1), 53);

  const now = new Date();
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const monday = new Date(day0);
  monday.setDate(day0.getDate() - ((day0.getDay() + 6) % 7));
  const start = new Date(monday);
  start.setDate(monday.getDate() - (weeks - 1) * 7);

  const rows = all(
    `SELECT date(created_at / 1000, 'unixepoch', 'localtime') AS day, COUNT(*) AS n
       FROM messages
      WHERE user_id = ? AND deleted_at IS NULL AND created_at >= ?
      GROUP BY day`,
    u.id,
    start.getTime(),
  );
  const byDay = new Map(rows.map((r) => [r.day, r.n]));
  const pad = (n) => String(n).padStart(2, '0');
  const days = [];
  for (let i = 0; i < weeks * 7; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    days.push({ date: key, count: byDay.get(key) ?? 0 });
  }
  json(ctx.res, 200, { weeks, days, total: days.reduce((a, d) => a + d.count, 0) });
});

add('POST', '/api/channels', async (ctx) => {
  const body = await readJson(ctx.req);
  const name = text(body.name, 60).replace(/^#+\s*/, '');
  if (!name) throw httpError(400, '频道名不能为空');
  if (get('SELECT id FROM channels WHERE name = ?', name)) throw httpError(409, '已有同名频道');
  const info = run(
    'INSERT INTO channels (name, description, created_by, created_at) VALUES (?, ?, ?, ?)',
    name,
    text(body.description, 200),
    ctx.user.id,
    Date.now(),
  );
  broadcast({ type: 'channels' });
  json(ctx.res, 200, { id: Number(info.lastInsertRowid) });
});

add('PATCH', '/api/channels/:id', async (ctx) => {
  const body = await readJson(ctx.req);
  const channel = get('SELECT * FROM channels WHERE id = ?', ctx.params.id);
  if (!channel) throw httpError(404, '频道不存在');
  if (!isManager(ctx.user, channel)) throw httpError(403, '只有创建者可以修改或归档');
  const name = body.name === undefined ? channel.name : text(body.name, 60).replace(/^#+\s*/, '');
  const description = body.description === undefined ? channel.description : text(body.description, 200);
  const archivedAt =
    body.archived === undefined
      ? channel.archived_at
      : body.archived
        ? (channel.archived_at ?? Date.now())
        : null;
  if (!name) throw httpError(400, '频道名不能为空');
  if (get('SELECT id FROM channels WHERE name = ? AND id <> ?', name, channel.id)) throw httpError(409, '已有同名频道');
  run('UPDATE channels SET name = ?, description = ?, archived_at = ? WHERE id = ?', name, description, archivedAt, channel.id);
  broadcast({ type: 'channels' });
  json(ctx.res, 200, { ok: true, archivedAt });
});

add('GET', '/api/channels/:id/topics', (ctx) => {
  if (!canSeeChannel(ctx.user, ctx.params.id)) throw httpError(404, '频道不存在');
  const channel = get('SELECT * FROM channels WHERE id = ?', ctx.params.id);
  if (!channel) throw httpError(404, '频道不存在');
  const topics = all(
    `SELECT t.id, t.channel_id, t.title, t.created_by, t.created_at, t.last_post_at, t.post_count, t.archived_at,
            t.pinned_at, t.moved_at, t.moved_from,
            (SELECT COUNT(*) FROM topic_reads r WHERE r.topic_id = t.id) AS reads,
            (SELECT name FROM channels WHERE id = t.moved_from) AS moved_from_name,
            u.display_name AS author,
            (SELECT MAX(m.id) FROM messages m WHERE m.topic_id = t.id AND m.deleted_at IS NULL) AS last_message_id,
            (SELECT m.body FROM messages m WHERE m.topic_id = t.id AND m.deleted_at IS NULL AND m.body <> ''
              ORDER BY m.id DESC LIMIT 1) AS preview,
            (SELECT COUNT(*) FROM files f JOIN messages m ON m.id = f.message_id WHERE m.topic_id = t.id) AS file_count
       FROM topics t LEFT JOIN users u ON u.id = t.created_by
      WHERE t.channel_id = ?
      ORDER BY (t.pinned_at IS NULL), t.pinned_at DESC, t.last_post_at DESC, t.id DESC`,
    channel.id,
  ).map((t) => ({
    id: t.id,
    channelId: t.channel_id,
    title: t.title,
    author: t.author ?? '（已注销）',
    createdBy: t.created_by,
    createdAt: t.created_at,
    lastPostAt: t.last_post_at,
    postCount: t.post_count,
    archivedAt: t.archived_at ?? null,
    preview: t.preview ? plainText(t.preview, 110) : '',
    fileCount: t.file_count,
    lastMessageId: t.last_message_id ?? 0,
    pinnedAt: t.pinned_at ?? null,
    reads: t.reads ?? 0,
    movedAt: t.moved_at ?? null,
    movedFrom: t.moved_from ?? null,
    movedFromName: t.moved_from_name ?? null,
  }));
  // 7 天内从本频道搬走的话题，留一条痕迹
  const movedOut = all(
    `SELECT t.id, t.channel_id, t.title, t.moved_at, c.name AS to_name
       FROM topics t JOIN channels c ON c.id = t.channel_id
      WHERE t.moved_from = ? AND t.moved_at > ?
      ORDER BY t.moved_at DESC`,
    channel.id,
    Date.now() - 7 * 86400_000,
  ).map((t) => ({
    id: t.id,
    channelId: t.channel_id,
    title: t.title,
    movedAt: t.moved_at,
    toName: t.to_name,
  }));
  json(ctx.res, 200, {
    channel: {
      id: channel.id,
      name: channel.name,
      description: channel.description,
      createdBy: channel.created_by,
      archivedAt: channel.archived_at ?? null,
      pinnedAt: channel.pinned_at ?? null,
    },
    topics,
    movedOut,
  });
});

add('PATCH', '/api/channels/:id/pin', async (ctx) => {
  if (!ctx.user.isAdmin) throw httpError(403, '只有管理员能置顶频道');
  const channel = get('SELECT id FROM channels WHERE id = ?', ctx.params.id);
  if (!channel) throw httpError(404, '频道不存在');
  const body = await readJson(ctx.req);
  const pinnedAt = body.pinned ? Date.now() : null;
  run('UPDATE channels SET pinned_at = ? WHERE id = ?', pinnedAt, channel.id);
  broadcast({ type: 'channels' });
  json(ctx.res, 200, { ok: true, pinnedAt });
});

add('PATCH', '/api/topics/:id/pin', async (ctx) => {
  if (!ctx.user.isAdmin) throw httpError(403, '只有管理员能置顶话题');
  const topic = get('SELECT id, channel_id FROM topics WHERE id = ?', ctx.params.id);
  if (!topic) throw httpError(404, '话题不存在');
  const body = await readJson(ctx.req);
  const pinnedAt = body.pinned ? Date.now() : null;
  run('UPDATE topics SET pinned_at = ? WHERE id = ?', pinnedAt, topic.id);
  broadcast({ type: 'topics', channelId: topic.channel_id });
  json(ctx.res, 200, { ok: true, pinnedAt });
});

add('POST', '/api/channels/:id/merge', async (ctx) => {
  if (!ctx.user.isAdmin) throw httpError(403, '只有管理员能合并频道');
  const body = await readJson(ctx.req);
  const src = get('SELECT * FROM channels WHERE id = ?', ctx.params.id);
  if (!src) throw httpError(404, '频道不存在');
  const dst = get('SELECT * FROM channels WHERE id = ?', Number(body.into));
  if (!dst) throw httpError(400, '目标频道不存在');
  if (dst.id === src.id) throw httpError(400, '不能合并到自己');
  if (src.archived_at) throw httpError(403, '源频道已归档');
  if (dst.archived_at) throw httpError(403, '目标频道已归档，不能往里合并');

  const topics = all('SELECT id FROM topics WHERE channel_id = ?', src.id);
  const now = Date.now();
  const note = `${src.description ? `${src.description} · ` : ''}已合并到 #${dst.name}`;
  tx(() => {
    run(
      'UPDATE topics SET channel_id = ?, moved_from = ?, moved_at = ? WHERE channel_id = ?',
      dst.id,
      src.id,
      now,
      src.id,
    );
    run('UPDATE channels SET archived_at = ?, description = ? WHERE id = ?', now, note, src.id);
  });
  broadcast({ type: 'channels' });
  broadcast({ type: 'topics', channelId: src.id });
  broadcast({ type: 'topics', channelId: dst.id });
  json(ctx.res, 200, { ok: true, moved: topics.length, into: dst.id, intoName: dst.name });
});

add('POST', '/api/channels/:id/topics', async (ctx) => {
  const body = await readJson(ctx.req);
  const channel = get('SELECT * FROM channels WHERE id = ?', ctx.params.id);
  if (!channel) throw httpError(404, '频道不存在');
  if (!canSeeChannel(ctx.user, channel.id)) throw httpError(404, '频道不存在');
  if (channel.archived_at) throw httpError(403, '频道已归档，只读');
  const title = text(body.title, 200);
  if (!title) throw httpError(400, '话题标题不能为空');
  const opening = String(body.body ?? '').slice(0, 20000);
  const now = Date.now();

  const topicId = tx(() => {
    const info = run(
      'INSERT INTO topics (channel_id, title, created_by, created_at, last_post_at, post_count) VALUES (?, ?, ?, ?, ?, ?)',
      channel.id,
      title,
      ctx.user.id,
      now,
      now,
      opening.trim() ? 1 : 0,
    );
    const id = Number(info.lastInsertRowid);
    if (opening.trim()) {
      const opened = run(
        'INSERT INTO messages (topic_id, user_id, body, created_at, via, mentions) VALUES (?, ?, ?, ?, ?, ?)',
        id,
        ctx.user.id,
        opening.trim(),
        now,
        ctx.user.tokenId ? (agentTag(ctx.req) ?? 'agent') : null,
        (() => {
          const ms = extractMentions(opening.trim(), ctx.user.id);
          return ms.length ? JSON.stringify(ms) : null;
        })(),
      );
      recordLinks(Number(opened.lastInsertRowid), id, opening.trim());
    }
    return id;
  });

  broadcast({ type: 'topics', channelId: channel.id });
  json(ctx.res, 200, { id: topicId });
});

add('GET', '/api/topics/:id', (ctx) => {
  if (!canSeeTopic(ctx.user, ctx.params.id)) throw httpError(404, '话题不存在');
  // 记一次阅读（同一人只算一次；agent 通过 token 读的不计入「人数」）
  if (!ctx.user.tokenId) {
    run(
      'INSERT OR IGNORE INTO topic_reads (topic_id, user_id, read_at) VALUES (?, ?, ?)',
      ctx.params.id,
      ctx.user.id,
      Date.now(),
    );
  }
  const topic = get(
    `SELECT t.*, c.name AS channel_name, c.archived_at AS channel_archived_at, u.display_name AS author
       FROM topics t JOIN channels c ON c.id = t.channel_id
       LEFT JOIN users u ON u.id = t.created_by
      WHERE t.id = ?`,
    ctx.params.id,
  );
  if (!topic) throw httpError(404, '话题不存在');

  if (!ctx.user.tokenId) {
    run(
      `INSERT OR IGNORE INTO message_reads (message_id, user_id, read_at)
       SELECT id, ?, ? FROM messages WHERE topic_id = ? AND deleted_at IS NULL`,
      ctx.user.id,
      Date.now(),
      topic.id,
    );
  }

  const before = Number(ctx.url.searchParams.get('before') ?? 0);
  const limit = Math.min(Math.max(Number(ctx.url.searchParams.get('limit') ?? 150), 1), 300);
  const rows = before > 0
    ? all(`${MESSAGE_SQL} WHERE m.topic_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`, topic.id, before, limit)
    : all(`${MESSAGE_SQL} WHERE m.topic_id = ? ORDER BY m.id DESC LIMIT ?`, topic.id, limit);
  const messages = rows.map((r) => serializeMessage(r)).reverse();

  json(ctx.res, 200, {
    topic: {
      id: topic.id,
      channelId: topic.channel_id,
      channelName: topic.channel_name,
      title: topic.title,
      author: topic.author ?? '（已注销）',
      createdBy: topic.created_by,
      createdAt: topic.created_at,
      reads: get('SELECT COUNT(*) AS n FROM topic_reads WHERE topic_id = ?', topic.id).n,
      movedAt: topic.moved_at ?? null,
      movedFromName: topic.moved_from
        ? get('SELECT name FROM channels WHERE id = ?', topic.moved_from)?.name ?? null
        : null,
      lastPostAt: topic.last_post_at,
      postCount: topic.post_count,
      archivedAt: topic.archived_at ?? null,
      channelArchivedAt: topic.channel_archived_at ?? null,
    },
    links: (() => {
      const outbound = all(
        `SELECT DISTINCT t.id, t.title, t.channel_id, c.name AS channel_name
           FROM links l JOIN topics t ON t.id = l.to_topic JOIN channels c ON c.id = t.channel_id
          WHERE l.from_topic = ? AND t.id <> ?
          ORDER BY t.id`,
        topic.id,
        topic.id,
      );
      const backlinks = all(
        `SELECT t.id, t.title, t.channel_id, c.name AS channel_name, MAX(l.created_at) AS at
           FROM links l JOIN topics t ON t.id = l.from_topic JOIN channels c ON c.id = t.channel_id
          WHERE l.to_topic = ? AND t.id <> ?
          GROUP BY t.id ORDER BY at DESC`,
        topic.id,
        topic.id,
      );
      return { outbound, backlinks };
    })(),
    messages,
    hasMore: rows.length === limit,
    loadedFrom: messages.length ? messages[0].id : null,
  });
});

add('GET', '/api/topics/:id/export.md', (ctx) => {
  if (!canSeeTopic(ctx.user, ctx.params.id)) throw httpError(404, '话题不存在');
  const topic = get(
    `SELECT t.*, c.name AS channel_name, u.display_name AS author
       FROM topics t JOIN channels c ON c.id = t.channel_id
       LEFT JOIN users u ON u.id = t.created_by
      WHERE t.id = ?`,
    ctx.params.id,
  );
  if (!topic) throw httpError(404, '话题不存在');

  const base = (process.env.WETALK_BASE_URL ?? '').replace(/\/$/, '') || `http://${ctx.req.headers.host ?? 'localhost'}`;
  const when = (ts) => new Date(ts).toLocaleString('zh-CN', { hour12: false });
  const rows = all(`${MESSAGE_SQL} WHERE m.topic_id = ? ORDER BY m.id`, topic.id).filter((r) => !r.deleted_at);

  const files = (id) => all('SELECT id, name FROM files WHERE message_id = ? ORDER BY id', id);
  const fileLines = (id) => {
    const list = files(id);
    if (!list.length) return '';
    return `\n附件：\n${list.map((f) => `- [${f.name}](${base}/api/files/${f.id}?inline=1)`).join('\n')}\n`;
  };

  const roots = rows.filter((r) => !r.reply_to);
  const repliesOf = (id) => rows.filter((r) => r.reply_to === id);
  const quote = (text) =>
    String(text ?? '')
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');

  const parts = [
    `# ${topic.title}`,
    '',
    `频道：${topic.channel_name} · 创建者：${topic.author ?? '（已注销）'} · 导出于 ${when(Date.now())}`,
    '',
    '---',
    '',
  ];

  for (const root of roots) {
    parts.push(`**${root.display_name ?? root.username}** · ${when(root.created_at)}`, '', root.body ?? '');
    if (files(root.id).length) parts.push(fileLines(root.id));
    const replies = repliesOf(root.id);
    if (replies.length) {
      parts.push('', `回复（${replies.length}）：`, '');
      for (const r of replies) {
        parts.push(`${quote(`**${r.display_name ?? r.username}** · ${when(r.created_at)}`)}`, '>', quote(r.body ?? ''));
        if (files(r.id).length) parts.push(quote(fileLines(r.id)));
        parts.push('');
      }
    }
    parts.push('', '---', '');
  }

  const md = parts.join('\n');
  const filename = `${topic.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60)}.md`;
  ctx.res.writeHead(200, {
    'content-type': 'text/markdown; charset=utf-8',
    'content-disposition': `attachment; filename="topic-${topic.id}.md"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'cache-control': 'no-store',
  });
  ctx.res.end(md);
});

add('POST', '/api/topics/:id/messages', async (ctx) => {
  const body = await readJson(ctx.req);
  const topic = get('SELECT * FROM topics WHERE id = ?', ctx.params.id);
  if (!topic) throw httpError(404, '话题不存在');
  assertTopicWritable(topic.id, ctx.user);
  const content = String(body.body ?? '').replace(/\r\n?/g, '\n').slice(0, 20000).trim();
  let replyTo = Number(body.reply_to ?? 0) || null;
  if (replyTo) {
    let parent = get('SELECT id, topic_id, reply_to FROM messages WHERE id = ? AND topic_id = ?', replyTo, topic.id);
    if (!parent) throw httpError(400, '被回复的消息不在这个话题里');
    // 回复只有一层：不管指的是根还是回复，一律挂到根消息上
    let guard = 0;
    while (parent.reply_to && guard++ < 50) {
      const up = get('SELECT id, topic_id, reply_to FROM messages WHERE id = ?', parent.reply_to);
      if (!up || up.topic_id !== topic.id) break;
      parent = up;
    }
    replyTo = parent.id;
  }
  const now = Date.now();
  const mentions = extractMentions(content, ctx.user.id);
  const info = run(
    'INSERT INTO messages (topic_id, user_id, body, reply_to, created_at, via, mentions) VALUES (?, ?, ?, ?, ?, ?, ?)',
    topic.id,
    ctx.user.id,
    content,
    replyTo,
    now,
    ctx.user.tokenId ? (agentTag(ctx.req) ?? 'agent') : null,
    mentions.length ? JSON.stringify(mentions) : null,
  );
  run('UPDATE topics SET last_post_at = ?, post_count = post_count + 1 WHERE id = ?', now, topic.id);
  recordLinks(Number(info.lastInsertRowid), topic.id, content);
  const message = serializeMessage(messageRow(Number(info.lastInsertRowid)));
  broadcast({ type: 'message', topicId: topic.id, channelId: topic.channel_id, message });
  if (mentions.some((m) => m.username === AI_HANDLE) && ctx.user.id !== get('SELECT id FROM users WHERE username = ?', AI_HANDLE)?.id) {
    answerAsAgent(topic.id, message.id, ctx.user.id).catch((err) => console.error('@ai 失败:', err.message));
  }
  broadcast({ type: 'topics', channelId: topic.channel_id });
  json(ctx.res, 200, { message });
});

add('GET', '/api/messages/:id', (ctx) => {
  if (!canSeeTopic(ctx.user, get('SELECT topic_id FROM messages WHERE id = ?', ctx.params.id)?.topic_id ?? 0)) {
    throw httpError(404, '消息不存在');
  }
  const row = messageRow(ctx.params.id);
  if (!row) throw httpError(404, '消息不存在');
  json(ctx.res, 200, { message: serializeMessage(row) });
});

add('PATCH', '/api/messages/:id', async (ctx) => {
  const body = await readJson(ctx.req);
  const row = get('SELECT * FROM messages WHERE id = ?', ctx.params.id);
  if (!row) throw httpError(404, '消息不存在');
  if (row.user_id !== ctx.user.id && !ctx.user.isAdmin) throw httpError(403, '只能编辑自己的消息');
  if (row.deleted_at) throw httpError(400, '消息已删除');
  assertTopicWritable(row.topic_id, ctx.user);
  const content = String(body.body ?? '').replace(/\r\n?/g, '\n').slice(0, 20000).trim();
  if (!content) throw httpError(400, '消息不能为空');
  const editMentions = extractMentions(content, row.user_id);
  run(
    'UPDATE messages SET body = ?, edited_at = ?, mentions = ? WHERE id = ?',
    content,
    Date.now(),
    editMentions.length ? JSON.stringify(editMentions) : null,
    row.id,
  );
  const topic = get('SELECT channel_id FROM topics WHERE id = ?', row.topic_id);
  recordLinks(row.id, row.topic_id, content);
  const message = serializeMessage(messageRow(row.id));
  broadcast({ type: 'message-update', topicId: row.topic_id, channelId: topic.channel_id, message });
  json(ctx.res, 200, { message });
});

add('DELETE', '/api/messages/:id', (ctx) => {
  const row = get('SELECT * FROM messages WHERE id = ?', ctx.params.id);
  if (!row) throw httpError(404, '消息不存在');
  if (row.user_id !== ctx.user.id && !ctx.user.isAdmin) throw httpError(403, '只能删除自己的消息');
  assertTopicWritable(row.topic_id, ctx.user);
  // 删一条根消息，它下面的回复一起变成墓碑（内容清掉，但保留"这条消息已删除"的痕迹）
  const ids = [row.id];
  for (let i = 0; i < ids.length; i++) {
    for (const r of all('SELECT id FROM messages WHERE reply_to = ?', ids[i])) {
      if (!ids.includes(r.id)) ids.push(r.id);
    }
  }
  const now = Date.now();
  for (const id of ids) {
    const gone = all('SELECT sha256 FROM files WHERE message_id = ?', id);
    run('DELETE FROM files WHERE message_id = ?', id);
    for (const f of gone) dropBlobIfUnused(f.sha256);
    const had = get('SELECT deleted_at FROM messages WHERE id = ?', id);
    run('UPDATE messages SET deleted_at = ?, body = ? WHERE id = ?', now, '', id);
    run('DELETE FROM links WHERE from_message = ?', id);
    if (had && !had.deleted_at) {
      run('UPDATE topics SET post_count = MAX(post_count - 1, 0) WHERE id = ?', row.topic_id);
    }
  }
  const topic = get('SELECT channel_id FROM topics WHERE id = ?', row.topic_id);
  for (const id of ids) {
    broadcast({ type: 'message-delete', topicId: row.topic_id, channelId: topic.channel_id, messageId: id });
  }
  broadcast({ type: 'topics', channelId: topic.channel_id });
  json(ctx.res, 200, { ok: true, deleted: ids });
});

add('POST', '/api/topics/:id/move', async (ctx) => {
  const body = await readJson(ctx.req);
  const topic = get('SELECT * FROM topics WHERE id = ?', ctx.params.id);
  if (!topic) throw httpError(404, '话题不存在');
  if (!isManager(ctx.user, topic)) throw httpError(403, '只有创建者或管理员能移动话题');
  const target = get('SELECT * FROM channels WHERE id = ?', Number(body.channelId));
  if (!target) throw httpError(400, '目标频道不存在');
  if (target.id === topic.channel_id) throw httpError(400, '已经在那个频道里了');
  if (target.archived_at) throw httpError(403, '目标频道已归档，不能往里移');
  if (topic.archived_at) throw httpError(403, '已归档的话题不能移动，先取消归档');

  const now = Date.now();
  run('UPDATE topics SET channel_id = ?, moved_from = ?, moved_at = ? WHERE id = ?', target.id, topic.channel_id, now, topic.id);
  broadcast({ type: 'topics', channelId: topic.channel_id });
  broadcast({ type: 'topics', channelId: target.id });
  json(ctx.res, 200, {
    ok: true,
    channelId: target.id,
    channelName: target.name,
    movedFrom: topic.channel_id,
    movedAt: now,
  });
});

add('PATCH', '/api/topics/:id', async (ctx) => {
  const body = await readJson(ctx.req);
  const topic = get('SELECT * FROM topics WHERE id = ?', ctx.params.id);
  if (!topic) throw httpError(404, '话题不存在');
  if (!isManager(ctx.user, topic)) throw httpError(403, '只有创建者可以修改');
  const title = body.title === undefined ? topic.title : text(body.title, 200);
  if (!title) throw httpError(400, '话题标题不能为空');
  const archivedAt =
    body.archived === undefined
      ? topic.archived_at
      : body.archived
        ? (topic.archived_at ?? Date.now())
        : null;
  run('UPDATE topics SET title = ?, archived_at = ? WHERE id = ?', title, archivedAt, topic.id);
  if (title !== topic.title) broadcast({ type: 'topics', channelId: topic.channel_id });
  json(ctx.res, 200, { ok: true, title, archivedAt });
});

add('POST', '/api/messages/:id/files', async (ctx) => {
  const row = get('SELECT * FROM messages WHERE id = ?', ctx.params.id);
  if (!row) throw httpError(404, '消息不存在');
  if (row.user_id !== ctx.user.id && !ctx.user.isAdmin) throw httpError(403, '只能给自己的消息加附件');
  assertTopicWritable(row.topic_id, ctx.user);
  const name = safeFilename(ctx.url.searchParams.get('name'));
  const declared = String(ctx.req.headers['content-type'] ?? '').split(';')[0].trim();
  const mime = /^[\w.+-]+\/[\w.+-]+$/.test(declared)
    ? declared
    : (GUESS_MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream');

  const { sha, size } = await storeUpload(ctx.req, maxUploadBytes());
  const info = run(
    'INSERT INTO files (message_id, name, mime, size, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    row.id,
    name,
    mime,
    size,
    sha,
    Date.now(),
  );
  const file = { id: Number(info.lastInsertRowid), name, mime, size };
  const topic = get('SELECT channel_id FROM topics WHERE id = ?', row.topic_id);
  broadcast({ type: 'files', topicId: row.topic_id, channelId: topic.channel_id, messageId: row.id, file });
  json(ctx.res, 200, { file });
});

add('GET', '/api/files/:id', (ctx) => {
  {
    const f = get('SELECT m.topic_id FROM files f JOIN messages m ON m.id = f.message_id WHERE f.id = ?', ctx.params.id);
    if (f && !canSeeTopic(ctx.user, f.topic_id)) throw httpError(404, '文件不存在');
  }
  const file = get('SELECT * FROM files WHERE id = ?', ctx.params.id);
  if (!file) throw httpError(404, '文件不存在');
  const disk = path.join(FILES_DIR, file.sha256.slice(0, 2), file.sha256);
  if (!fs.existsSync(disk)) throw httpError(410, '文件已不在磁盘上');

  const inlineOk = /^image\/(png|jpeg|gif|webp|avif)$/.test(file.mime) || file.mime === 'application/pdf';
  const inline = ctx.url.searchParams.get('inline') === '1' && inlineOk;
  const ascii = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const etag = `"${file.sha256}"`;

  // 附件 URL 里没有版本号，一旦缓存了坏响应就永远好不了；用 ETag 让浏览器回来问一声
  if (ctx.req.headers['if-none-match'] === etag) {
    ctx.res.writeHead(304, { etag, 'cache-control': 'private, max-age=3600' });
    return ctx.res.end();
  }

  ctx.res.writeHead(200, {
    'content-type': inline ? file.mime : 'application/octet-stream',
    'content-length': file.size,
    etag,
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    'cache-control': 'private, max-age=3600',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
  });
  fs.createReadStream(disk).pipe(ctx.res);
});

add('GET', '/api/events', (ctx) => {
  const { req, res } = ctx;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  const client = { res, user: ctx.user };
  sseClients.add(client);
  const ping = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* 连接已断，close 回调里清理 */
    }
  }, 25_000);
  req.on('close', () => {
    clearInterval(ping);
    sseClients.delete(client);
  });
});

// 话题选择器用：跨频道列话题（可按标题过滤）
add('GET', '/api/topics', (ctx) => {
  const q = text(ctx.url.searchParams.get('q'), 100);
  const limit = Math.min(Math.max(Number(ctx.url.searchParams.get('limit') ?? 20), 1), 50);
  const like = `%${q.replace(/[%_]/g, (c) => '\\' + c)}%`;
  const rows = q
    ? all(
        `SELECT t.id, t.title, t.channel_id, c.name AS channel_name, t.last_post_at
           FROM topics t JOIN channels c ON c.id = t.channel_id
          WHERE t.archived_at IS NULL AND t.title LIKE ? ESCAPE '\\'
          ORDER BY t.last_post_at DESC LIMIT ?`,
        like,
        limit,
      )
    : all(
        `SELECT t.id, t.title, t.channel_id, c.name AS channel_name, t.last_post_at
           FROM topics t JOIN channels c ON c.id = t.channel_id
          WHERE t.archived_at IS NULL
          ORDER BY t.last_post_at DESC LIMIT ?`,
        limit,
      );
  const visible = visibleChannelIds(ctx.user);
  json(ctx.res, 200, {
    topics: rows
      .filter((r) => visible.has(r.channel_id))
      .map((r) => ({
        id: r.id,
        title: r.title,
        channel_id: r.channel_id,
        channel_name: r.channel_name,
        last_post_at: r.last_post_at,
      })),
  });
});

add('GET', '/api/search', (ctx) => {
  const q = text(ctx.url.searchParams.get('q'), 100);
  if (!q) return json(ctx.res, 200, { messages: [], topics: [] });
  const like = `%${q.replace(/[%_]/g, (c) => '\\' + c)}%`;
  const visible = visibleChannelIds(ctx.user);
  const messages = all(
    `${MESSAGE_SQL}
      WHERE m.deleted_at IS NULL AND m.body LIKE ? ESCAPE '\\'
      ORDER BY m.id DESC LIMIT 40`,
    like,
  ).map((r) => ({
    ...serializeMessage(r, { withFiles: false, withHtml: false }),
    topic: get('SELECT t.id, t.title, t.channel_id, c.name AS channel_name FROM topics t JOIN channels c ON c.id = t.channel_id WHERE t.id = ?', r.topic_id),
  }));
  const topics = all(
    `SELECT t.id, t.title, t.channel_id, c.name AS channel_name, t.last_post_at
       FROM topics t JOIN channels c ON c.id = t.channel_id
      WHERE t.title LIKE ? ESCAPE '\\' ORDER BY t.last_post_at DESC LIMIT 20`,
    like,
  ).filter((t) => visible.has(t.channel_id));
  json(ctx.res, 200, {
    messages: messages.map((m) => ({
      id: m.id,
      createdAt: m.createdAt,
      displayName: m.user?.displayName ?? '（已注销）',
      excerpt: plainText(m.body, 160),
      topicId: m.topic?.id ?? m.topic_id ?? null,
      topicTitle: m.topic?.title ?? '',
      channelId: m.topic?.channel_id ?? null,
      channelName: m.topic?.channel_name ?? '',
    })),
    topics: topics.map((t) => ({
      id: t.id,
      title: t.title,
      channelId: t.channel_id,
      channelName: t.channel_name,
      lastPostAt: t.last_post_at,
    })),
  });
});

// ---------------------------------------------------------------- 自动归档

// 超过 N 天没有新消息的话题/频道自动归档（仍可在「已归档」里取消归档）
function archiveStale(days = 7) {
  const cutoff = Date.now() - days * 86400_000;
  const now = Date.now();
  const staleTopics = all(
    'SELECT id, channel_id FROM topics WHERE archived_at IS NULL AND last_post_at < ?',
    cutoff,
  );
  for (const t of staleTopics) run('UPDATE topics SET archived_at = ? WHERE id = ?', now, t.id);

  const staleChannels = all(
    `SELECT c.id FROM channels c
      WHERE c.archived_at IS NULL
        AND COALESCE((SELECT MAX(t.last_post_at) FROM topics t WHERE t.channel_id = c.id AND t.archived_at IS NULL), c.created_at) < ?`,
    cutoff,
  );
  for (const c of staleChannels) run('UPDATE channels SET archived_at = ? WHERE id = ?', now, c.id);

  for (const id of new Set([...staleTopics.map((t) => t.channel_id), ...staleChannels.map((c) => c.id)])) {
    broadcast({ type: 'topics', channelId: id });
  }
  if (staleChannels.length) broadcast({ type: 'channels' });
  if (staleTopics.length || staleChannels.length) {
    console.log(`自动归档：${staleTopics.length} 个话题、${staleChannels.length} 个频道（${days} 天未活跃）`);
  }
  return { topics: staleTopics.length, channels: staleChannels.length };
}

add('POST', '/api/maintenance/archive', async (ctx) => {
  if (!ctx.user.isAdmin) throw httpError(403, '只有管理员能手动执行归档');
  const body = await readJson(ctx.req).catch(() => ({}));
  const days = Number(body?.days ?? 7);
  json(ctx.res, 200, { ok: true, ...archiveStale(Number.isFinite(days) && days >= 0 ? days : 7) });
});

// ---------------------------------------------------------------- @ai 助手

const AI_HANDLE = 'ai';
const NO_BOT = process.env.WETALK_NO_BOT === '1';
const AI_NAME = '大开门';
// 模型配置（@ai 用；变量名沿用 SUMMARY_*，因为服务和 key 是同一套）
// 「配好了模型」的判定：有 key，或者换了别的接口（比如本地 Ollama，不需要 key）
function modelConfigured() {
  const c = siteConfig();
  const key = String(c['ai.key'] ?? '').trim() || String(process.env.SUMMARY_API_KEY ?? '').trim();
  if (key) return true;
  const url = String(c['ai.url'] ?? '').trim() || String(process.env.SUMMARY_API_URL ?? '').trim();
  return !!url && url !== DEFAULT_AI_URL;
}
const AI_DAILY_LIMIT = 30;
const AI_CONTEXT_MESSAGES = 30;

function ensureBotUser() {
  if (NO_BOT) return null;
  const bot = get('SELECT * FROM users WHERE username = ?', AI_HANDLE);
  if (bot) {
    if (bot.display_name !== AI_NAME) {
      run('UPDATE users SET display_name = ?, bio = ? WHERE id = ?', AI_NAME, `在话题里 @${AI_NAME} 就能让我回答；回答由模型生成，可能出错。`, bot.id);
      return get('SELECT * FROM users WHERE username = ?', AI_HANDLE);
    }
    return bot;
  }
  run(
    'INSERT INTO users (username, display_name, pw_salt, pw_hash, is_admin, created_at, bio) VALUES (?, ?, ?, ?, 0, ?, ?)',
    AI_HANDLE,
    AI_NAME,
    '',
    '',
    Date.now(),
    '在话题里 @ai 就能让我回答；回答由 deepseek-chat 生成，可能出错。',
  );
  return get('SELECT * FROM users WHERE username = ?', AI_HANDLE);
}

// 站长只能是有邮箱的真人：邮箱只有走验证码登录才会写进库，所以它是「真人登录过」的可靠标记。
// 老库里如果演示账号（seed 出来的历史作者）占着站长，这里移交给最早的真人；一个真人都没有就先空着，
// 等第一个用邮箱登录的人接手。
function ensureRealOwner() {
  const owner = get('SELECT id, email FROM users WHERE is_owner = 1');
  if (owner?.email) return owner;
  const real = get(
    "SELECT id FROM users WHERE username <> 'ai' AND email IS NOT NULL ORDER BY created_at, id LIMIT 1",
  );
  if (!real) return null;
  if (owner) {
    run('UPDATE users SET is_owner = 0 WHERE id = ?', owner.id);
    console.log(`站长从演示账号移交给真人（id ${real.id}）：演示账号登不进来，没法管理站点。`);
  } else {
    console.log(`已把最早的真人成员设为站长（id ${real.id}）`);
  }
  run('UPDATE users SET is_owner = 1, is_admin = 1 WHERE id = ?', real.id);
  return get('SELECT id, email FROM users WHERE id = ?', real.id);
}

const AI_PROMPT =
  `你是课题组论坛里帖子的助手，名字叫${AI_NAME}，用中文回答。` +
  '直接给结论，再给必要的解释；控制在 400 字以内。' +
  '涉及文献、数字或结论时，只说你确实知道的；不确定就明说「我不确定」，不要编造引用。\n\n' +
  '当请求超出手头能力时（附件是 PDF 或图片、内容读不出来、需要访问本地文件或做长时间检索），不要硬猜，也不要只说「做不到」：\n' +
  '1. 先用一两句说明你缺什么；\n' +
  '2. 然后给出一段可以直接粘贴给对方自己的 agent（Claude Code、Codex、DSH 等）的 prompt，用三个反引号包起来；\n' +
  '   这段 prompt 要写清：站点地址、频道和话题、文件在哪条消息、要完成的目标、期望的输出格式，\n' +
  '   并提示对方可以用论坛的 MCP 工具（list_topics / read_topic / get_file）把附件下载到本地再处理。\n' +
  '3. 最后一句告诉对方：把上面那段复制给你的 agent 就行。';

// 从附件里尽量抽出可读的文字：纯文本直接读，docx 解 zip 取 document.xml
function readAttachmentText(file) {
  const name = String(file.name ?? '').toLowerCase();
  const disk = path.join(FILES_DIR, file.sha256.slice(0, 2), file.sha256);
  let buf;
  try {
    if (fs.statSync(disk).size > 4 * 1024 * 1024) return null;
    buf = fs.readFileSync(disk);
  } catch {
    return null;
  }

  const textLike = /\b(text|markdown|json|csv|javascript|typescript|xml|x-sh|yaml)\b/.test(file.mime) ||
    /\.(txt|md|markdown|csv|json|ya?ml|log|tex|py|js|ts|c|cc|cpp|h|hpp|java|go|rs|sh)$/.test(name);
  if (textLike) return buf.toString('utf8').slice(0, 20000);

  if (name.endsWith('.docx')) return docxText(buf);
  return null;
}

// 极简 docx 文本提取：读 zip 目录 → 找 word/document.xml → inflate → 去标签
function docxText(buf) {
  try {
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return null;
    const count = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    let target = null;
    for (let i = 0; i < count; i++) {
      if (buf.readUInt32LE(off) !== 0x02014b50) break;
      const method = buf.readUInt16LE(off + 10);
      const compSize = buf.readUInt32LE(off + 20);
      const nameLen = buf.readUInt16LE(off + 28);
      const extraLen = buf.readUInt16LE(off + 30);
      const commentLen = buf.readUInt16LE(off + 32);
      const localOff = buf.readUInt32LE(off + 42);
      const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
      if (name === 'word/document.xml') target = { method, compSize, localOff };
      off += 46 + nameLen + extraLen + commentLen;
      if (target) break;
    }
    if (!target) return null;
    const lNameLen = buf.readUInt16LE(target.localOff + 26);
    const lExtraLen = buf.readUInt16LE(target.localOff + 28);
    const start = target.localOff + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + target.compSize);
    const xml = target.method === 0 ? data : zlib.inflateRawSync(data);
    return xml
      .toString('utf8')
      .replace(/<w:p[ >][\s\S]*?<\/w:p>/g, (para) => para.replace(/<[^>]+>/g, '') + '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 20000);
  } catch {
    return null;
  }
}

function aiContext(topicId) {
  const rows = all(
    `SELECT m.id, m.body, m.deleted_at, u.display_name, u.username
       FROM messages m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.topic_id = ? ORDER BY m.id DESC LIMIT ?`,
    topicId,
    AI_CONTEXT_MESSAGES,
  ).reverse();
  const lines = [];
  let budget = 12000; // 附件正文的总预算，避免把上下文撑爆
  for (const r of rows) {
    if (r.deleted_at) continue;
    const who = r.display_name ?? r.username ?? '（已注销）';
    const body = String(r.body ?? '').replace(/\s+/g, ' ').slice(0, 1200);
    lines.push(`[${who}] ${body}`);
    for (const f of all('SELECT name, mime, sha256 FROM files WHERE message_id = ?', r.id)) {
      if (budget <= 0) break;
      const text = readAttachmentText(f);
      if (!text) {
        lines.push(`[附件] ${f.name}（${f.mime}，内容无法读取）`);
        continue;
      }
      const take = text.slice(0, Math.min(4000, budget));
      budget -= take.length;
      lines.push(`[附件] ${f.name}\n${take}`);
    }
  }
  return lines.join('\n');
}

function aiQuotaLeft(userId) {
  const day = new Date().toISOString().slice(0, 10);
  const row = get('SELECT count FROM ai_usage WHERE user_id = ? AND day = ?', userId, day);
  return aiConfig().quota - (row?.count ?? 0);
}

function bumpAiQuota(userId) {
  const day = new Date().toISOString().slice(0, 10);
  run(
    `INSERT INTO ai_usage (user_id, day, count) VALUES (?, ?, 1)
     ON CONFLICT(user_id, day) DO UPDATE SET count = count + 1`,
    userId,
    day,
  );
}

async function answerAsAgent(topicId, triggerId, askerId) {
  if (NO_BOT || !modelConfigured()) return;
  const topic = get('SELECT t.id, t.title, t.channel_id, c.name AS channel FROM topics t JOIN channels c ON c.id = t.channel_id WHERE t.id = ?', topicId);
  if (!topic || topic.archived_at) return;
  if (aiQuotaLeft(askerId) <= 0) return;

  const bot = ensureBotUser();
  const ai = aiConfig();
  const model = ai.model;
  const context = aiContext(topicId);

  bumpAiQuota(askerId);
  let content = '';
  try {
    const res = await fetch(ai.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(ai.key ? { authorization: `Bearer ${ai.key}` } : {}),
      },
      body: JSON.stringify({
        model,
        temperature: 0.3,
        messages: [
          { role: 'system', content: AI_PROMPT },
          {
            role: 'user',
            content:
              `站点：${baseUrl()}\n频道：#${topic.channel}（channel ${topic.channel_id}）\n` +
              `话题：${topic.title}（topic ${topic.id}）\n\n最近的对话（按时间顺序）：\n${context}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(90000),
    });
    if (!res.ok) throw new Error(`模型返回 ${res.status}`);
    const data = await res.json();
    content = (data.choices?.[0]?.message?.content ?? '').trim();
    if (!content) throw new Error('模型没有返回内容');
  } catch (err) {
    console.error('@ai 回答失败:', err.message);
    content = `没能回答这个问题（模型调用失败：${String(err.message ?? err).slice(0, 80)}）。`;
  }

  const now = Date.now();
  const info = run(
    'INSERT INTO messages (topic_id, user_id, body, reply_to, created_at, via, mentions) VALUES (?, ?, ?, ?, ?, ?, ?)',
    topicId,
    bot.id,
    content.slice(0, 8000),
    triggerId,
    now,
    model,
    null,
  );
  run('UPDATE topics SET last_post_at = ?, post_count = post_count + 1 WHERE id = ?', now, topicId);
  const message = serializeMessage(messageRow(Number(info.lastInsertRowid)));
  broadcast({ type: 'message', topicId, channelId: topic.channel_id, message });
  broadcast({ type: 'topics', channelId: topic.channel_id });
}

// ---------------------------------------------------------------- 每日摘要

function digestSince() {
  const last = Number(setting('digest_last_at') ?? 0);
  // 第一次跑、或者记录太久远，就取过去 24 小时
  if (!last || Date.now() - last > 48 * 3600_000) return Date.now() - 24 * 3600_000;
  return last;
}

function buildDigest(since = digestSince()) {
  const rows = all(
    `${MESSAGE_SQL} WHERE m.created_at >= ? AND m.deleted_at IS NULL ORDER BY m.created_at ASC`,
    since,
  );
  const byTopic = new Map();
  for (const r of rows) {
    if (!byTopic.has(r.topic_id)) {
      const t = get(
        `SELECT t.id, t.channel_id, t.title, c.name AS channel_name
           FROM topics t JOIN channels c ON c.id = t.channel_id WHERE t.id = ?`,
        r.topic_id,
      );
      byTopic.set(r.topic_id, {
        id: t.id,
        channelId: t.channel_id,
        channelName: t.channel_name,
        title: t.title,
        items: [],
      });
    }
    byTopic.get(r.topic_id).items.push({
      id: r.id,
      author: r.display_name ?? r.username ?? '（已注销）',
      body: plainText(r.body ?? '', 90),
      createdAt: r.created_at,
    });
  }
  return { count: rows.length, topics: [...byTopic.values()] };
}

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function digestText(data, base, since = digestSince()) {
  const fmt = (ts) =>
    new Date(ts).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  if (!data.count) return `${fmt(since)} 到现在没有新消息。\n`;
  const lines = [`${fmt(since)} → 现在，共 ${data.count} 条新消息，来自 ${data.topics.length} 个话题：`, ''];
  let shown = 0;
  for (const t of data.topics) {
    if (shown >= 30) break;
    lines.push(`【#${t.channelName} · ${t.title}】`);
    for (const it of t.items) {
      if (shown >= 30) break;
      shown += 1;
      const time = new Date(it.createdAt).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
      lines.push(`  ${time} ${it.author}：${it.body || '（附件）'}`);
      lines.push(`    ${base}/#/c/${t.channelId}/t/${t.id}?m=${it.id}`);
    }
    lines.push(`  （话题：${t.title}）`);
    lines.push('');
  }
  if (data.count > 30) lines.push(`还有 ${data.count - 30} 条，去站里看吧。`, '');
  lines.push('想退订：在网站左侧栏点「订阅日报」取消。');
  return lines.join('\n');
}

const baseUrl = () =>
  String(siteConfig()['site.baseUrl'] ?? '').replace(/\/$/, '') || `http://127.0.0.1:${PORT}`;

async function sendDigests(since = digestSince()) {
  const base = baseUrl();
  const data = buildDigest(since);
  const users = all('SELECT id, display_name, email FROM users WHERE digest_subscribed = 1 AND email IS NOT NULL');
  let sent = 0;
  for (const u of users) {
    try {
      await sendMail({
        to: u.email,
        subject: `WeTalk 今日动态（${new Date().toLocaleDateString('zh-CN')}）`,
        text: digestText(data, base),
      });
      sent += 1;
    } catch (err) {
      console.error('日报发送失败:', u.email, err.message);
    }
  }
  setSetting('digest_last_at', Date.now());
  return { sent, count: data.count };
}

// 每天 21:00 跑一次；重启后重新算
function scheduleDigest() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(Number(siteConfig()['digest.hour']) || 21, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

add('POST', '/api/digest/run', async (ctx) => {
  if (!ctx.user.isAdmin) throw httpError(403, '只有管理员能手动发日报');
  const since = digestSince();
  const res = await sendDigests(since);
  json(ctx.res, 200, { ...res, since, preview: digestText(buildDigest(since), baseUrl(), since) });
});

// ---------------------------------------------------------------- 静态文件

// 首页里的 app.js / style.css 加 mtime 版本号
let indexCache = { key: '', html: '' };

function indexHtml() {
  const file = path.join(PUBLIC_DIR, 'index.html');
  const stamp = (name) => {
    try {
      return Math.round(fs.statSync(path.join(PUBLIC_DIR, name)).mtimeMs).toString(36);
    } catch {
      return '0';
    }
  };
  const key = `${stamp('app.js')}.${stamp('style.css')}.${stamp('index.html')}`;
  if (indexCache.key === key) return indexCache.html;
  let html = fs.readFileSync(file, 'utf8');
  html = html.replace('href="/style.css"', `href="/style.css?v=${stamp('style.css')}"`);
  html = html.replace('src="/app.js"', `src="/app.js?v=${stamp('app.js')}"`);
  indexCache = { key, html };
  return html;
}


function serveStatic(req, res, url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return fail(res, 400, '路径编码错误');
  }
  if (pathname === '/') pathname = '/index.html';
  const filePath = path.resolve(PUBLIC_DIR, '.' + pathname);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    return fail(res, 403, '不许出去');
  }
  let target = filePath;
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, 'index.html');
  if (!fs.existsSync(target)) {
    // 前端是 hash 路由，这里其实用不到，兜底免得刷新 404。
    if (!path.extname(pathname)) target = path.join(PUBLIC_DIR, 'index.html');
    else return fail(res, 404, '文件不存在');
  }
  const ext = path.extname(target).toLowerCase();
  const rel = path.relative(PUBLIC_DIR, target);
  const immutable = rel.startsWith('vendor/');
  const headers = {
    'content-type': MIME_BY_EXT[ext] ?? 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
  };

  // 首页：给 app.js / style.css 带上 mtime 版本号，改完刷新一定拿到新的，
  // 不会被旧标签页或内存缓存拖住。
  if (rel === 'index.html') {
    const html = indexHtml();
    headers['cache-control'] = 'no-store';
    headers['content-type'] = 'text/html; charset=utf-8';
    headers['content-length'] = Buffer.byteLength(html);
    headers['content-security-policy'] =
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; connect-src 'self'";
    res.writeHead(200, headers);
    res.end(html);
    return;
  }

  // 其它静态文件：给出 ETag，浏览器用 If-None-Match 换 304，不再整包重下
  const stat = fs.statSync(target);
  const etag = `"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
  headers.etag = etag;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { etag, 'cache-control': headers['cache-control'] });
    res.end();
    return;
  }
  res.writeHead(200, headers);
  fs.createReadStream(target).pipe(res);
}

// ---------------------------------------------------------------- 主循环

async function handle(req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return fail(res, 400, 'URL 解析失败');
  }

  // 给用户下载 MCP 客户端脚本，agent 拿到一行 curl 就能用
  if (req.method === 'GET' && url.pathname === '/mcp.mjs') {
    const file = path.join(ROOT, 'scripts', 'mcp.mjs');
    if (!fs.existsSync(file)) return fail(res, 404, '脚本不存在');
    res.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    return fs.createReadStream(file).pipe(res);
  }

  if (!url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET') return fail(res, 405, '只支持 GET');
    return serveStatic(req, res, url);
  }

  const hit = match(req.method, url.pathname);
  if (!hit) return fail(res, 404, '接口不存在');
  const ctx = { req, res, url, params: hit.params, user: currentUser(req) };
  if (hit.isPublic) return hit.handler(ctx);
  if (!ctx.user) return fail(res, 401, '请先登录');
  if (ctx.user.tokenId) rateToken(ctx.user.tokenId, req.method !== 'GET');
  if (ctx.user.tokenId && req.method !== 'GET' && !ctx.user.canWrite) {
    return fail(res, 403, '这个 token 是只读的，要发消息请用可写 token');
  }
  if (req.method !== 'GET' && !sameOrigin(req)) return fail(res, 403, '来源校验失败');
  return hit.handler(ctx);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    const status = err.status ?? 500;
    if (status >= 500) console.error(new Date().toISOString(), req.method, req.url, err);
    if (!res.headersSent) {
      const body = { error: status >= 500 ? '服务器内部错误' : err.message };
      if (err.retryAfter) body.retryAfter = err.retryAfter;
      json(res, status, body);
    } else {
      try { res.end(); } catch {}
    }
  });
});

// 每天 03:15 归档 7 天没动静的话题和频道
function armArchiveTimer() {
  const now = new Date();
  const next = new Date(now);
  next.setHours(3, 15, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  setTimeout(() => {
    try {
      archiveStale(Number(siteConfig()['maintenance.archiveDays']) || 7);
    } catch (err) {
      console.error('自动归档失败:', err.message);
    }
    armArchiveTimer();
  }, next - now).unref?.();
}

// 每天 21:00 发一次日报
function armDigestTimer() {
  const ms = scheduleDigest();
  setTimeout(async () => {
    try {
      const res = await sendDigests();
      if (res.sent) console.log(`日报已发 ${res.sent} 人，共 ${res.count} 条消息`);
    } catch (err) {
      console.error('日报失败:', err.message);
    }
    armDigestTimer();
  }, ms).unref?.();
}

server.listen(PORT, HOST, () => {
  const userCount = get("SELECT COUNT(*) AS n FROM users WHERE username <> 'ai'").n;
  const shown = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
  console.log(`WeTalk 已启动  http://${shown}:${PORT}`);
  console.log(`数据目录      ${DATA_DIR}`);
  const inviteCount = get('SELECT COUNT(*) AS n FROM invites').n;
  ensureBotUser();
  ensureRealOwner();
  setSmtpOverride(mailConfigFromSite());
  armArchiveTimer();
  armDigestTimer();
  if (userCount === 0 || inviteCount === 0) {
    console.log('还没有白名单邮箱：下一个用邮箱验证码登录的人会成为管理员。');
  } else {
    console.log(`已有 ${userCount} 位成员、${inviteCount} 个白名单邮箱；新成员要管理员先加白名单。`);
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('\n再见。');
    try { db.close(); } catch {}
    process.exit(0);
  });
}
