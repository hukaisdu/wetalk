// wetalk 的 MCP 服务（stdio，JSON-RPC 2.0，零依赖）。
//
// 接法：任何支持 MCP 的客户端里加一个 stdio 服务：
//   command: node
//   args:    ["/path/to/wetalk/scripts/mcp.mjs"]
//   env:     WETALK_TOKEN=wt_…（在网页「编辑资料 → API token」里生成）
//            WETALK_URL=http://127.0.0.1:8770（可选，默认就是它）
//
// 只往 stdout 写 JSON-RPC 消息，日志一律走 stderr。

import fs from 'node:fs';
import path from 'node:path';

const BASE = (process.env.WETALK_URL ?? 'http://127.0.0.1:8770').replace(/\/$/, '');
const TOKEN = process.env.WETALK_TOKEN ?? '';
// 发消息时告诉服务端是哪个 agent：只发一个名字（WETALK_AGENT，没设就叫 agent）
const AGENT = (process.env.WETALK_AGENT ?? '').trim().slice(0, 40) || 'agent';
const MAX_TEXT = 20000;

const log = (...args) => console.error('[wetalk-mcp]', ...args);

async function call(method, pathname, body) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      'x-wetalk-agent': AGENT,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      message = (await res.json()).error ?? message;
    } catch {
      /* 非 JSON 响应 */
    }
    throw new Error(message);
  }
  const type = res.headers.get('content-type') ?? '';
  return type.includes('application/json') ? res.json() : res;
}

const clip = (text) =>
  text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n\n…（后面还有 ${text.length - MAX_TEXT} 字，用 search 或看具体话题）` : text;

const fmtTime = (ts) => new Date(ts).toLocaleString('zh-CN', { hour12: false });

// ---------------------------------------------------------------- 工具

const tools = [
  {
    name: 'list_channels',
    description: '列出 wetalk 的所有频道（id、名字、是否归档）。先看这个，再用 list_topics 看话题。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run() {
      const data = await call('GET', '/api/state');
      const lines = data.channels.map(
        (c) => `[channel ${c.id}] #${c.name}${c.archivedAt ? '（已归档，只读）' : ''}${c.description ? ` — ${c.description}` : ''}`,
      );
      return `你是 ${data.user?.displayName ?? '?'}（@${data.user?.username ?? '?'}）。频道：\n${lines.join('\n')}`;
    },
  },
  {
    name: 'list_topics',
    description: '列出话题。不给 channel_id 就列所有频道的话题。返回话题 id、标题、消息数、最近活动时间。',
    inputSchema: {
      type: 'object',
      properties: { channel_id: { type: 'number', description: '频道 id，省略则列出全部' } },
      additionalProperties: false,
    },
    async run({ channel_id }) {
      const state = await call('GET', '/api/state');
      const channels = channel_id
        ? state.channels.filter((c) => c.id === channel_id)
        : state.channels;
      if (!channels.length) return '没有这个频道。先用 list_channels 看有哪些。';
      const out = [];
      for (const ch of channels) {
        const data = await call('GET', `/api/channels/${ch.id}/topics`);
        out.push(`#${ch.name}${ch.archivedAt ? '（已归档）' : ''}`);
        if (!data.topics.length) out.push('  （还没有话题）');
        for (const t of data.topics) {
          const count = t.replyCount ?? t.messageCount ?? t.postCount ?? 0;
          out.push(`  [topic ${t.id}] ${t.title}${t.archivedAt ? '（已归档）' : ''} — ${count} 条 · 最近 ${fmtTime(t.lastPostAt ?? t.createdAt)}`);
        }
      }
      return out.join('\n');
    },
  },
  {
    name: 'read_topic',
    description:
      '把一个话题读成 Markdown：根消息、回复、附件链接都在里面，附件链接需要时用 get_file 下到本地。长话题会截断。',
    inputSchema: {
      type: 'object',
      properties: { topic_id: { type: 'number', description: '话题 id' } },
      required: ['topic_id'],
      additionalProperties: false,
    },
    async run({ topic_id }) {
      const res = await call('GET', `/api/topics/${topic_id}/export.md`);
      const text = await res.text();
      return clip(text);
    },
  },
  {
    name: 'search',
    description: '按关键词搜消息正文和话题标题。引用时用返回里的 topic id / message id，方便人核对。',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: '关键词' } },
      required: ['query'],
      additionalProperties: false,
    },
    async run({ query }) {
      const data = await call('GET', `/api/search?q=${encodeURIComponent(query)}`);
      const out = [];
      if (data.topics.length) {
        out.push('话题：');
        for (const t of data.topics) out.push(`  [topic ${t.id}] ${t.title} — #${t.channelName ?? ''}`);
      }
      if (data.messages.length) {
        out.push('消息：');
        for (const m of data.messages) {
          const who = m.displayName ?? '（已注销）';
          const body = (m.excerpt ?? '').replace(/\s+/g, ' ').slice(0, 200);
          out.push(`  [topic ${m.topicId} / message ${m.id}] ${who} · ${fmtTime(m.createdAt)}：#${m.channelName ?? ''} ${body}`);
        }
      }
      return out.length ? out.join('\n') : '没搜到。换个关键词试试。';
    },
  },
  {
    name: 'post_message',
    description:
      '在话题里发一条消息；给 reply_to 就是回复某条消息。需要可写 token。消息会标成 agent 发的，所以内容要写清楚是机器整理的。',
    inputSchema: {
      type: 'object',
      properties: {
        topic_id: { type: 'number' },
        body: { type: 'string', description: '消息正文，支持 Markdown 和 $…$ 公式' },
        reply_to: { type: 'number', description: '要回复的消息 id，可选' },
      },
      required: ['topic_id', 'body'],
      additionalProperties: false,
    },
    async run({ topic_id, body, reply_to }) {
      const data = await call('POST', `/api/topics/${topic_id}/messages`, { body, reply_to });
      let link = `${BASE}/#/c/?t=${topic_id}`;
      try {
        const t = await call('GET', `/api/topics/${topic_id}`);
        link = `${BASE}/#/c/${t.topic.channelId}/t/${topic_id}`;
      } catch {
        /* 链接拼不出来就算了 */
      }
      return `已发送：message ${data.message.id}（来源标记：${data.message.via ?? '无'}）\n${link}`;
    },
  },
  {
    name: 'get_file',
    description: '把附件下载到本地指定路径，返回路径和大小；之后用本机的读文件工具看它（比如 PDF）。',
    inputSchema: {
      type: 'object',
      properties: {
        file_id: { type: 'number' },
        path: { type: 'string', description: '保存到哪，绝对路径或相对当前目录' },
      },
      required: ['file_id', 'path'],
      additionalProperties: false,
    },
    async run({ file_id, path: target }) {
      const res = await call('GET', `/api/files/${file_id}`);
      const buf = Buffer.from(await res.arrayBuffer());
      const dest = path.resolve(target);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
      return `已保存到 ${dest}（${(buf.length / 1024).toFixed(1)} KB）`;
    },
  },
];

const byName = new Map(tools.map((t) => [t.name, t]));

const toolList = tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

// ---------------------------------------------------------------- JSON-RPC

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function replyError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'wetalk', version: '0.1.0' },
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: toolList });
  if (method === 'tools/call') {
    const name = params?.name;
    const tool = byName.get(name);
    if (!tool) return replyError(id, -32602, `没有这个工具: ${name}`);
    try {
      const text = await tool.run(params?.arguments ?? {});
      return reply(id, { content: [{ type: 'text', text }] });
    } catch (err) {
      return reply(id, { content: [{ type: 'text', text: `失败：${err.message}` }], isError: true });
    }
  }
  if (id !== undefined) replyError(id, -32601, `不认识的方法: ${method}`);
}

const inflight = new Set();

process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log('收到非 JSON 行，忽略');
      continue;
    }
    const task = handle(msg)
      .catch((err) => {
        log('处理失败:', err.message);
        if (msg.id !== undefined) replyError(msg.id, -32603, err.message);
      })
      .finally(() => inflight.delete(task));
    inflight.add(task);
  }
});

// 输入关闭时等手上这几条处理完再退，否则管道用法会丢结果
process.stdin.on('end', () => {
  Promise.allSettled([...inflight]).then(() => process.exit(0));
});

if (!TOKEN) log('警告：没有 WETALK_TOKEN，所有请求都会 401');
