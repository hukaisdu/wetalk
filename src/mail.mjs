// 极简 SMTP 客户端：只够发一封纯文本邮件，没有任何第三方依赖。
//
// 支持两种连接方式：
//   - 465 端口隐式 TLS
//   - 587 / 25 明文连接后 STARTTLS 升级
// 认证试 AUTH LOGIN，不行再试 AUTH PLAIN。
// 没配置 WETALK_SMTP_HOST 时走开发模式：不真的发信，写到 data/outbox.log 并打印到控制台。
//
// 环境变量：
//   WETALK_SMTP_HOST  smtp 服务器
//   WETALK_SMTP_PORT  端口（默认 465）
//   WETALK_SMTP_USER  登录名
//   WETALK_SMTP_PASS  授权码 / 密码
//   WETALK_SMTP_FROM  发件人（默认用 USER）
//   WETALK_SMTP_SECURE 1=隐式 TLS，0=明文+STARTTLS；不填时按端口判断

import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './db.mjs';

const OUTBOX = path.join(DATA_DIR, 'outbox.log');

// 允许服务端用设置页里保存的配置覆盖环境变量
let override = null;
export function setSmtpOverride(cfg) {
  override = cfg ?? null;
}

export function smtpConfig() {
  if (override) return { ...override, secure: !!override.secure };
  const host = (process.env.WETALK_SMTP_HOST ?? '').trim();
  const secureRaw = (process.env.WETALK_SMTP_SECURE ?? '').trim();
  const port = Number(process.env.WETALK_SMTP_PORT ?? 0) || (secureRaw === '0' ? 587 : 465);
  return {
    host,
    port,
    user: (process.env.WETALK_SMTP_USER ?? '').trim(),
    pass: process.env.WETALK_SMTP_PASS ?? '',
    from: (process.env.WETALK_SMTP_FROM ?? process.env.WETALK_SMTP_USER ?? '').trim(),
    secure: secureRaw === '1' ? true : secureRaw === '0' ? false : port === 465,
  };
}

export const mailReady = () => !!smtpConfig().host;

// ---------------------------------------------------------------- SMTP 会话

class Session {
  constructor(socket) {
    this.socket = socket;
    this.buf = '';
    this.lines = [];
    this.waiters = [];
    this.error = null;
    this.closed = false;
    socket.setEncoding('utf8');
    socket.on('data', (d) => {
      this.buf += d;
      this.pump();
    });
    socket.on('error', (e) => {
      this.error = e;
      this.closed = true;
      this.pump();
    });
    socket.on('close', () => {
      this.closed = true;
      this.pump();
    });
  }

  pump() {
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      this.lines.push(this.buf.slice(0, i).replace(/\r$/, ''));
      this.buf = this.buf.slice(i + 1);
    }
    while (this.waiters.length) {
      if (this.lines.length) this.waiters.shift().resolve(this.lines.shift());
      else if (this.closed) this.waiters.shift().reject(this.error ?? new Error('SMTP 连接已断开'));
      else break;
    }
  }

  line(timeout = 15000) {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    if (this.closed) return Promise.reject(this.error ?? new Error('SMTP 连接已断开'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SMTP 等待回复超时')), timeout);
      this.waiters.push({
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  async reply() {
    const lines = [];
    for (;;) {
      const line = await this.line();
      lines.push(line);
      if (/^\d{3} /.test(line)) return { code: Number(line.slice(0, 3)), lines, text: lines.join('\n') };
    }
  }

  write(text) {
    this.socket.write(text);
  }

  async command(text) {
    this.write(`${text}\r\n`);
    return this.reply();
  }

  close() {
    try {
      this.socket.end();
    } catch {
      /* 已经断了 */
    }
  }
}

function connect(cfg) {
  return new Promise((resolve, reject) => {
    const socket = cfg.secure
      ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host })
      : net.connect({ host: cfg.host, port: cfg.port });
    const event = cfg.secure ? 'secureConnect' : 'connect';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('连不上 SMTP 服务器'));
    }, 15000);
    socket.once(event, () => {
      clearTimeout(timer);
      socket.removeAllListeners('error');
      socket.on('error', () => {
        /* 由 Session 处理 */
      });
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function upgrade(socket, host) {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername: host });
    secure.once('secureConnect', () => {
      secure.removeAllListeners('error');
      secure.on('error', () => {
        /* 由 Session 处理 */
      });
      resolve(secure);
    });
    secure.once('error', reject);
  });
}

function capabilities(reply) {
  return reply.lines
    .slice(1)
    .map((l) => l.slice(4).trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------- 组装邮件

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

function buildMessage({ from, to, subject, text }) {
  const headers = [
    `From: WeTalk <${from}>`,
    `To: <${to}>`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@wetalk>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ].join('\r\n');
  // base64 正文里不会出现行首的点，省掉 dot-stuffing
  const body = b64(text).replace(/(.{76})/g, '$1\r\n');
  return `${headers}\r\n\r\n${body}`;
}

// ---------------------------------------------------------------- 开发模式

function devOutbox({ to, subject, text }) {
  const stamp = new Date().toISOString();
  const entry = `[${stamp}] to=${to} subject=${subject}\n${text}\n---\n`;
  try {
    fs.appendFileSync(OUTBOX, entry);
  } catch (err) {
    console.error('写 outbox.log 失败:', err.message);
  }
  console.log(`\n=== 开发模式邮件（未配置 SMTP，直接打印）===\nTo: ${to}\n主题: ${subject}\n\n${text}\n=== 结束 ===\n`);
  return { dev: true };
}

// ---------------------------------------------------------------- 对外

// SMTP 偶发断连（尤其两个站点共用同一个 QQ 账号时）——先重试一次再报错
export async function sendMail(opts) {
  try {
    return await sendOnce(opts);
  } catch (err) {
    const msg = String(err?.message ?? '');
    const transient = /连接已断开|ECONNRESET|ETIMEDOUT|超时|EPIPE|socket hang up/i.test(msg);
    if (!transient) throw err;
    await new Promise((r) => setTimeout(r, 1200));
    return sendOnce(opts);
  }
}

async function sendOnce({ to, subject, text }) {
  const cfg = smtpConfig();
  if (!cfg.host) return devOutbox({ to, subject, text });

  let socket = await connect(cfg);
  let session = new Session(socket);
  const helo = `wetalk.${cfg.host.split('.').slice(-2).join('.')}`;

  try {
    const greeting = await session.reply();
    if (greeting.code !== 220) throw new Error(`SMTP 拒绝连接：${greeting.text}`);

    let caps = [];
    let ehlo = await session.command(`EHLO ${helo}`);
    if (ehlo.code >= 400) ehlo = await session.command(`HELO ${helo}`);
    if (ehlo.code !== 250) throw new Error(`EHLO 失败：${ehlo.text}`);
    caps = capabilities(ehlo);

    if (!cfg.secure && caps.some((c) => /^STARTTLS$/i.test(c))) {
      const start = await session.command('STARTTLS');
      if (start.code !== 220) throw new Error(`STARTTLS 失败：${start.text}`);
      socket.removeAllListeners('data');
      socket.removeAllListeners('close');
      socket.removeAllListeners('error');
      socket = await upgrade(socket, cfg.host);
      session = new Session(socket);
      const again = await session.command(`EHLO ${helo}`);
      if (again.code !== 250) throw new Error(`STARTTLS 后 EHLO 失败：${again.text}`);
      caps = capabilities(again);
    }

    if (cfg.user) {
      const authLine = caps.find((c) => /^AUTH[ =]/i.test(c)) ?? '';
      let authed = false;
      if (!authLine || /LOGIN/i.test(authLine)) {
        const a1 = await session.command('AUTH LOGIN');
        if (a1.code === 334) {
          const a2 = await session.command(b64(cfg.user));
          if (a2.code === 334) {
            const a3 = await session.command(b64(cfg.pass));
            authed = a3.code === 235;
            if (!authed) throw new Error(`SMTP 认证失败：${a3.text}`);
          } else throw new Error(`SMTP 认证失败：${a2.text}`);
        }
      }
      if (!authed) {
        const plain = await session.command(`AUTH PLAIN ${b64(`\u0000${cfg.user}\u0000${cfg.pass}`)}`);
        if (plain.code !== 235) throw new Error(`SMTP 认证失败：${plain.text}`);
      }
    }

    const from = cfg.from || cfg.user;
    const mailFrom = await session.command(`MAIL FROM:<${from}>`);
    if (mailFrom.code !== 250) throw new Error(`MAIL FROM 失败：${mailFrom.text}`);
    const rcpt = await session.command(`RCPT TO:<${to}>`);
    if (rcpt.code !== 250 && rcpt.code !== 251) throw new Error(`RCPT TO 失败：${rcpt.text}`);
    const data = await session.command('DATA');
    if (data.code !== 354) throw new Error(`DATA 失败：${data.text}`);

    session.write(`${buildMessage({ from, to, subject, text })}\r\n.\r\n`);
    const done = await session.reply();
    if (done.code !== 250) throw new Error(`邮件投递失败：${done.text}`);

    await session.command('QUIT').catch(() => {});
    session.close();
    return { dev: false };
  } catch (err) {
    session.close();
    throw err;
  }
}
