// 端到端冒烟测试：自己起一个临时服务，走完注册、频道、话题、消息、附件、实时推送、搜索。
// 运行：node test/smoke.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const PORT = 8790 + Math.floor(Math.random() * 80);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'wetalk-test-'));

let passed = 0;
const ok = (cond, label, extra = '') => {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    console.error(`  ✗ ${label}${extra ? ` — ${extra}` : ''}`);
    throw new Error(`断言失败: ${label}`);
  }
};

// 假的 SMTP 服务器：把收到的信存在内存里，测试从中取验证码
const mails = [];
const smtp = net.createServer((socket) => {
  let buf = '';
  let inData = false;
  const lines = [];
  let to = '';
  socket.write('220 fake ESMTP\r\n');
  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (inData) {
        if (line === '.') {
          inData = false;
          mails.push({ to, data: lines.join('\n') });
          lines.length = 0;
          socket.write('250 queued\r\n');
        } else lines.push(line);
        continue;
      }
      if (/^EHLO/i.test(line)) socket.write('250-fake\r\n250-SIZE 10485760\r\n250 8BITMIME\r\n');
      else if (/^MAIL FROM/i.test(line)) socket.write('250 ok\r\n');
      else if (/^RCPT TO:<([^>]+)>/i.test(line)) {
        to = RegExp.$1;
        socket.write('250 ok\r\n');
      } else if (/^DATA/i.test(line)) {
        inData = true;
        socket.write('354 go\r\n');
      } else if (/^QUIT/i.test(line)) {
        socket.write('221 bye\r\n');
        socket.end();
      } else socket.write('250 ok\r\n');
    }
  });
});
await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
const SMTP_PORT = smtp.address().port;

const decodeMail = (mail) => {
  const body = String(mail?.data ?? '').split('\n\n')[1] ?? '';
  return Buffer.from(body.replace(/\n/g, ''), 'base64').toString('utf8');
};
const lastCode = () => /验证码是 (\d{6})/.exec(decodeMail(mails.at(-1)))?.[1] ?? null;

const server = spawn(process.execPath, ['src/server.mjs'], {
  env: {
    ...process.env,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    WETALK_DATA_DIR: DATA,
    WETALK_SMTP_HOST: '127.0.0.1',
    WETALK_SMTP_PORT: String(SMTP_PORT),
    WETALK_SMTP_SECURE: '0',
    WETALK_SMTP_FROM: 'wetalk@test.local',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => process.stderr.write(d));

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('服务没起来');
}

const jar = new Map();
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

async function call(method, path, body, token) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const cookies = token ? `wt=${token}` : cookieHeader();
  if (cookies) headers.cookie = cookies;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) {
    const m = /^wt=([^;]*)/.exec(setCookie);
    if (m) jar.set('wt', m[1]);
  }
  return { status: res.status, data };
}

async function main() {
  await waitReady();
  console.log('wetalk 冒烟测试\n');

  console.log('初始化');
  let r = await call('GET', '/api/state');
  ok(r.data.setupRequired === true, '空站点要求先登录');

  r = await call('POST', '/api/auth/email/code', { email: 'admin@test.local' });
  ok(r.status === 200, '第一次发验证码');
  r = await call('POST', '/api/auth/email/login', { email: 'admin@test.local', code: lastCode() });
  ok(r.status === 200 && r.data.user.isAdmin, '第一个用邮箱登录的人是管理员');
  const adminId = r.data.user.id;
  const adminToken = jar.get('wt');
  ok(!!adminToken, '验证码登录后直接拿到会话');

  r = await call('POST', '/api/channels', { name: '论文讨论', description: '读 papers' });
  ok(r.status === 200, '建频道');
  const channelId = r.data.id;

  r = await call('POST', `/api/channels/${channelId}/topics`, {
    title: 'DPA 的 $\\Delta$ 怎么取',
    body: '问题：$x \\oplus \\Delta$ 之后走 S-box，`weight` 怎么数？',
  });
  ok(r.status === 200, '建话题带开场消息');
  const topicId = r.data.id;

  console.log('\n消息');
  r = await call('POST', `/api/topics/${topicId}/messages`, { body: '我一般用 **MILP**，见 https://eprint.iacr.org/2014/747' });
  ok(r.status === 200 && r.data.message.html.includes('<strong>MILP</strong>'), '发消息并渲染 Markdown');
  const msgId = r.data.message.id;

  r = await call('GET', `/api/topics/${topicId}`);
  ok(r.data.messages.length === 2, '话题里两条消息');
  ok(r.data.messages[0].html.includes('math-inline'), '公式被包成 KaTeX 挂点');
  ok(r.data.messages[1].html.includes('target="_blank"'), '链接自动加 target');

  r = await call('POST', `/api/topics/${topicId}/messages`, { body: '引用一下', reply_to: msgId });
  ok(r.data.message.replyTo?.id === msgId, '引用消息');

  r = await call('PATCH', `/api/messages/${msgId}`, { body: '改过了' });
  ok(r.data.message.body === '改过了' && !!r.data.message.editedAt, '编辑自己的消息');

  console.log('\n附件');
  const pdf = Buffer.from('%PDF-1.4\nhello wetalk\n');
  let up = await fetch(`${BASE}/api/messages/${msgId}/files?name=${encodeURIComponent('boomerang.pdf')}`, {
    method: 'POST',
    headers: { cookie: `wt=${adminToken}`, 'content-type': 'application/pdf' },
    body: pdf,
  });
  let upData = await up.json();
  ok(up.ok && upData.file.size === pdf.length, '上传 PDF');
  const fileId = upData.file.id;

  const dl = await fetch(`${BASE}/api/files/${fileId}`, { headers: { cookie: `wt=${adminToken}` } });
  const dlBuf = Buffer.from(await dl.arrayBuffer());
  ok(dl.ok && dlBuf.equals(pdf), '下载内容一致');
  ok((dl.headers.get('content-disposition') ?? '').includes("filename*=UTF-8''boomerang.pdf"), '下载文件名正确');

  const svgUp = await fetch(`${BASE}/api/messages/${msgId}/files?name=x.svg`, {
    method: 'POST',
    headers: { cookie: `wt=${adminToken}`, 'content-type': 'image/svg+xml' },
    body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
  });
  const svgData = await svgUp.json();
  const svgGet = await fetch(`${BASE}/api/files/${svgData.file.id}?inline=1`, { headers: { cookie: `wt=${adminToken}` } });
  ok(svgGet.headers.get('content-type') === 'application/octet-stream', 'SVG 不允许内联（防 XSS）');

  // 删消息时附件跟着清掉
  r = await call('POST', `/api/topics/${topicId}/messages`, { body: '带附件的临时消息' }, adminToken);
  const tmpMsgId = r.data.message.id;
  const tmpUp = await fetch(`${BASE}/api/messages/${tmpMsgId}/files?name=tmp.txt`, {
    method: 'POST',
    headers: { cookie: `wt=${adminToken}`, 'content-type': 'text/plain' },
    body: Buffer.from('tmp'),
  });
  const tmpFile = (await tmpUp.json()).file;
  ok(tmpFile?.id > 0, '给临时消息传一个附件');
  r = await call('DELETE', `/api/messages/${tmpMsgId}`, undefined, adminToken);
  const goneFile = await fetch(`${BASE}/api/files/${tmpFile.id}`, { headers: { cookie: `wt=${adminToken}` } });
  ok(goneFile.status === 404, '删消息时附件一起删掉');
  r = await call('GET', '/api/state', undefined, adminToken);
  ok(typeof r.data.storage?.bytes === 'number' && r.data.storage.bytes >= 0, '接口带出附件用量');

  console.log('\n实时推送');
  const events = [];
  const ctrl = new AbortController();
  const sse = fetch(`${BASE}/api/events`, { headers: { cookie: `wt=${adminToken}` }, signal: ctrl.signal }).then(
    async (res) => {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const line = chunk.split('\n').find((l) => l.startsWith('data: '));
            if (line) events.push(JSON.parse(line.slice(6)));
          }
        }
      } catch {}
    },
  );
  await new Promise((r) => setTimeout(r, 150));
  await call('POST', `/api/topics/${topicId}/messages`, { body: '实时测试' });
  await new Promise((r) => setTimeout(r, 250));
  ok(events.some((e) => e.type === 'message' && e.message.body === '实时测试'), 'SSE 收到新消息');
  ctrl.abort();
  await sse.catch(() => {});

  console.log('\n@ai 助手');
  r = await call('POST', `/api/topics/${topicId}/messages`, { body: '@ai 测试一下' }, adminToken);
  ok(r.status === 200 && r.data.message.mentions.some((m) => m.username === 'ai'), '@ai 能被识别成提及');
  const aiBefore = (await call('GET', `/api/topics/${topicId}`, undefined, adminToken)).data.messages
    .filter((m) => m.user?.username === 'ai').length;
  ok(aiBefore === 0, '没配模型时不会自动回答');

  console.log('\n搜索与权限');
  r = await call('GET', `/api/search?q=${encodeURIComponent('实时测试')}`);
  ok(r.data.messages.length >= 1, '搜到消息');
  r = await call('GET', `/api/search?q=${encodeURIComponent('DPA')}`);
  ok(r.data.topics.length === 1, '搜到话题');

  const anon = await fetch(`${BASE}/api/search?q=x`);
  ok(anon.status === 401, '未登录被拒');

  r = await call('POST', '/api/invites', { email: 'bobby@test.local' }, adminToken);
  ok(r.status === 200, '管理员把邮箱加入白名单');
  ok(mails.at(-1)?.to === 'bobby@test.local', '邀请时给对方发了一封通知邮件');
  r = await call('POST', '/api/auth/email/code', { email: 'bobby@test.local' });
  ok(r.status === 200, '白名单邮箱可以拿验证码');
  const bobCode = lastCode();
  r = await call('POST', '/api/auth/email/code', { email: 'stranger@test.local' });
  ok(r.status === 403, '不在白名单的邮箱拿不到验证码');
  r = await call('POST', '/api/auth/email/login', { email: 'bobby@test.local', code: bobCode });
  ok(r.status === 200, '白名单邮箱登录成功并建号');
  const bobToken = jar.get('wt');
  const bobId = r.data.user.id;
  r = await call('POST', '/api/tags', { name: '通用' }, adminToken);
  const commonTag = r.data.tag.id;
  await call('PATCH', `/api/users/${bobId}/tags`, { tagIds: [commonTag] }, adminToken);
  await call('PATCH', `/api/channels/${channelId}/tags`, { tagIds: [commonTag] }, adminToken);

  r = await call('GET', '/api/invites', undefined, adminToken);
  const bobInvite = r.data.invites.find((i) => i.email === 'bobby@test.local');
  ok(bobInvite?.registered === true && bobInvite.usedAt !== null, '登录后白名单条目变成已注册');

  console.log('\n@ 提及');
  r = await call('POST', `/api/topics/${topicId}/messages`, { body: '@bobby 看一下这条，@nobody 不存在' }, adminToken);
  ok(r.data.message.mentions.length === 1 && r.data.message.mentions[0].username === 'bobby', '@ 只认已注册的用户名');
  const mentionMsgId = r.data.message.id;
  r = await call('PATCH', `/api/messages/${mentionMsgId}`, { body: '改成 @nobody' }, adminToken);
  ok(r.data.message.mentions.length === 0, '编辑后重新计算 @');
  r = await call('POST', `/api/topics/${topicId}/messages`, { body: '@bobby 自己 @ 自己' }, bobToken);
  ok(r.data.message.mentions.length === 0, '自己 @ 自己不算');


  r = await call('PATCH', `/api/messages/${msgId}`, { body: '别人改我' }, bobToken);
  ok(r.status === 403, '不能改别人的消息');

  r = await call('GET', '/api/state');
  ok(r.data.channels.length === 1 && r.data.members.length >= 2 && r.data.members.some((m) => m.username === 'ai'), '看得到频道、成员和 AI 助手');

  r = await call('DELETE', `/api/messages/${msgId}`, undefined, adminToken);
  ok(r.status === 200, '删除自己的消息');
  r = await call('GET', `/api/topics/${topicId}`);
  const deleted = r.data.messages.find((m) => m.id === msgId);
  ok(deleted && deleted.deletedAt && deleted.body === '', '删除后只剩占位');

  console.log('\n话题移动');
  r = await call('POST', '/api/channels', { name: '组会' }, adminToken);
  const secondChannel = r.data.id;
  ok(r.status === 200, '再建一个频道');
  r = await call('POST', `/api/topics/${topicId}/move`, { channelId: secondChannel }, bobToken);
  ok(r.status === 403, '非创建者不能移动话题');
  r = await call('POST', `/api/topics/${topicId}/move`, { channelId: channelId }, adminToken);
  ok(r.status === 400, '移到原频道被拒');
  r = await call('POST', `/api/topics/${topicId}/move`, { channelId: secondChannel }, adminToken);
  ok(r.status === 200 && r.data.channelId === secondChannel, '创建者可以移动话题');
  r = await call('GET', `/api/channels/${channelId}/topics`, undefined, adminToken);
  ok(r.data.topics.every((t) => t.id !== topicId) && r.data.movedOut.some((t) => t.id === topicId), '原频道里留下移动痕迹');
  r = await call('GET', `/api/channels/${secondChannel}/topics`, undefined, adminToken);
  const movedTopic = r.data.topics.find((t) => t.id === topicId);
  ok(movedTopic?.movedFromName === '论文讨论', '新频道里标出从哪移来');
  r = await call('POST', `/api/topics/${topicId}/move`, { channelId }, adminToken);
  ok(r.status === 200, '可以移回去');

  console.log('\n合并频道');
  r = await call('POST', `/api/channels/${secondChannel}/merge`, { into: channelId }, bobToken);
  ok(r.status === 403, '非管理员不能合并频道');
  r = await call('POST', `/api/channels/${secondChannel}/merge`, { into: secondChannel }, adminToken);
  ok(r.status === 400, '不能合并到自己');
  r = await call('POST', `/api/channels/${secondChannel}/topics`, { title: '待合并的话题', body: '' }, adminToken);
  const mergeTopicId = r.data.id;
  ok(r.status === 200, '在源频道里建一个话题');
  r = await call('POST', `/api/channels/${secondChannel}/merge`, { into: channelId }, adminToken);
  ok(r.status === 200 && r.data.moved === 1, '管理员可以合并频道');
  r = await call('GET', '/api/state', undefined, adminToken);
  const mergedCh = r.data.channels.find((c) => c.id === secondChannel);
  ok(!!mergedCh?.archivedAt, '源频道合并后自动归档');
  r = await call('GET', `/api/channels/${channelId}/topics`, undefined, adminToken);
  const mergedTopic = r.data.topics.find((t) => t.id === mergeTopicId);
  ok(mergedTopic?.movedFromName === '组会', '话题搬到新频道并标出从哪来');
  ok(r.data.movedOut.length === 0, '目标频道没有搬走的痕迹');

  console.log('\n阅读人数');
  const fresh = await call('POST', `/api/channels/${channelId}/topics`, { title: '阅读计数测试', body: 'x' }, adminToken);
  const freshId = fresh.data.id;
  let r1 = await call('GET', `/api/topics/${freshId}`, undefined, adminToken);
  ok(r1.data.topic.reads === 1, '第一次读记为 1');
  let r2 = await call('GET', `/api/topics/${freshId}`, undefined, adminToken);
  ok(r2.data.topic.reads === 1, '同一个人再读不重复计数');
  let r3 = await call('GET', `/api/topics/${freshId}`, undefined, bobToken);
  ok(r3.data.topic.reads === 2, '另一个人读后变成 2');
  ok(r3.data.messages[0]?.reads === 2, '消息自己也有阅读人数');

  console.log('\n双向引用');
  const linkTopic = await call('POST', `/api/channels/${channelId}/topics`, { title: '被引用的话题', body: '作为目标' }, adminToken);
  const linkTarget = linkTopic.data.id;
  const linkMsg = await call('POST', `/api/topics/${topicId}/messages`, { body: `见 [[#${linkTarget}]] 和 [[被引用的话题|那个]]` }, adminToken);
  ok(linkMsg.data.message.html.includes(`#/c/${channelId}/t/${linkTarget}`), '正文里的 [[…]] 渲染成链接');
  let src = await call('GET', `/api/topics/${topicId}`, undefined, adminToken);
  ok(src.data.links.outbound.some((x) => x.id === linkTarget), 'source 话题记录了出链');
  let dst = await call('GET', `/api/topics/${linkTarget}`, undefined, adminToken);
  ok(dst.data.links.backlinks.some((x) => x.id === topicId && x.channel_id === channelId), '目标话题出现了反向引用（带频道 id）');
  await call('PATCH', `/api/messages/${linkMsg.data.message.id}`, { body: '引用去掉了' }, adminToken);
  src = await call('GET', `/api/topics/${topicId}`, undefined, adminToken);
  ok(!src.data.links.outbound.some((x) => x.id === linkTarget), '编辑后旧链接被清掉');
  const colon = await call('POST', `/api/topics/${topicId}/messages`, { body: `[[#${linkTarget} : 注释而已]]` }, adminToken);
  ok(colon.data.message.html.includes(linkTarget) && !colon.data.message.html.includes('注释而已'), '冒号后面只是备注，渲染用话题标题');
  await call('DELETE', `/api/messages/${colon.data.message.id}`, undefined, adminToken);
  const linkMsg2 = await call('POST', `/api/topics/${topicId}/messages`, { body: `再看 [[#${linkTarget}]]` }, adminToken);
  await call('DELETE', `/api/messages/${linkMsg2.data.message.id}`, undefined, adminToken);
  dst = await call('GET', `/api/topics/${linkTarget}`, undefined, adminToken);
  ok(!dst.data.links.backlinks.some((x) => x.id === topicId), '删掉消息后反向引用也消失');

  console.log('\n置顶');
  r = await call('PATCH', `/api/topics/${topicId}/pin`, { pinned: true }, bobToken);
  ok(r.status === 403, '非管理员不能置顶话题');
  r = await call('PATCH', `/api/topics/${topicId}/pin`, { pinned: true }, adminToken);
  ok(r.status === 200 && r.data.pinnedAt > 0, '管理员可以置顶话题');
  r = await call('GET', `/api/channels/${channelId}/topics`, undefined, adminToken);
  ok(r.data.topics[0].id === topicId, '置顶的话题排在最前');
  r = await call('PATCH', `/api/topics/${topicId}/pin`, { pinned: false }, adminToken);
  ok(r.status === 200 && r.data.pinnedAt === null, '可以取消置顶');
  r = await call('PATCH', `/api/channels/${channelId}/pin`, { pinned: true }, bobToken);
  ok(r.status === 403, '非管理员不能置顶频道');
  r = await call('PATCH', `/api/channels/${channelId}/pin`, { pinned: true }, adminToken);
  ok(r.status === 200 && r.data.pinnedAt > 0, '管理员可以置顶频道');
  r = await call('GET', '/api/state', undefined, adminToken);
  ok(r.data.channels[0].id === channelId, '置顶的频道排在最前');
  r = await call('PATCH', `/api/channels/${channelId}/pin`, { pinned: false }, adminToken);
  ok(r.status === 200, '可以取消频道置顶');

  console.log('\n话题改名');
  r = await call('PATCH', `/api/topics/${topicId}`, { title: '改过的标题' }, adminToken);
  ok(r.status === 200 && r.data.title === '改过的标题', '创建者可以改话题名');
  r = await call('PATCH', `/api/topics/${topicId}`, { title: '别人改的' }, bobToken);
  ok(r.status === 403, '非创建者不能改话题名');
  r = await call('PATCH', `/api/topics/${topicId}`, { title: '   ' }, adminToken);
  ok(r.status === 400, '空标题被拒');
  r = await call('GET', `/api/topics/${topicId}`, undefined, adminToken);
  ok(r.data.topic.title === '改过的标题', '改名已生效');

  console.log('\n归档（只有归档，没有删除）');
  r = await call('DELETE', `/api/topics/${topicId}`, undefined, adminToken);
  ok(r.status === 404, '删除话题的接口已经不存在');

  r = await call('PATCH', `/api/topics/${topicId}`, { archived: true }, adminToken);
  ok(r.status === 200 && r.data.archivedAt, '归档话题');
  r = await call('PATCH', `/api/topics/${topicId}`, { archived: false }, bobToken);
  ok(r.status === 403, '非创建者不能取消归档');
  r = await call('PATCH', `/api/topics/${topicId}`, { archived: true }, bobToken);
  ok(r.status === 403, '非创建者不能归档');
  r = await call('POST', `/api/topics/${topicId}/messages`, { body: '归档后还能发吗' }, adminToken);
  ok(r.status === 403, '归档后不能发消息');
  r = await call('PATCH', `/api/channels/${channelId}`, { archived: true }, adminToken);
  ok(r.status === 200, '归档频道');
  r = await call('POST', `/api/channels/${channelId}/topics`, { title: 'x' }, adminToken);
  ok(r.status === 403, '归档频道里不能建话题');
  r = await call('PATCH', `/api/channels/${channelId}`, { archived: false }, bobToken);
  ok(r.status === 403, '非创建者不能取消归档频道');
  r = await call('PATCH', `/api/channels/${channelId}`, { archived: true }, bobToken);
  ok(r.status === 403, '非创建者不能归档频道');
  r = await call('PATCH', `/api/channels/${channelId}`, { name: '改个名' }, bobToken);
  ok(r.status === 403, '非创建者不能改频道信息');
  r = await call('PATCH', `/api/topics/${topicId}`, { archived: false }, adminToken);
  ok(r.status === 200 && r.data.archivedAt === null, '取消归档话题');
  r = await call('PATCH', `/api/channels/${channelId}`, { archived: false }, adminToken);
  ok(r.status === 200, '取消归档频道');
  r = await call('POST', `/api/topics/${topicId}/messages`, { body: '恢复后可以发' }, adminToken);
  ok(r.status === 200, '取消归档后能继续发');

  console.log('\n删根消息连带回复');
  const root = await call('POST', `/api/topics/${topicId}/messages`, { body: '根消息' }, adminToken);
  const reply = await call('POST', `/api/topics/${topicId}/messages`, { body: '回复内容', reply_to: root.data.message.id }, adminToken);
  ok(reply.status === 200, '回复发得出去');
  r = await call('DELETE', `/api/messages/${root.data.message.id}`, undefined, adminToken);
  ok(r.status === 200 && r.data.deleted.includes(reply.data.message.id), '删根消息时带上回复');
  r = await call('GET', `/api/topics/${topicId}`, undefined, adminToken);
  const tomb = r.data.messages.find((m) => m.id === reply.data.message.id);
  ok(tomb && tomb.deletedAt && tomb.body === '', '回复变成墓碑，内容清空');

  console.log('\n角色与邀请权限');
  r = await call('PATCH', `/api/users/${bobId}/role`, { admin: true, invite: false }, adminToken);
  ok(r.status === 200 && r.data.isAdmin === true && r.data.canInvite === true, '勾上管理员就等于可邀请');
  r = await call('GET', '/api/state', undefined, adminToken);
  ok(r.data.members.find((m) => m.id === bobId)?.canInvite === true, '成员列表里管理员显示为可邀请');
  r = await call('PATCH', `/api/users/${bobId}/role`, { admin: false, invite: false }, adminToken);
  ok(r.status === 200 && r.data.canInvite === false, '降级后可以单独关掉邀请权限');

  console.log('\n名片');
  r = await call('PATCH', '/api/me', { display_name: 'Alice 王', bio: '对称密码分析' }, adminToken);
  ok(r.status === 200 && r.data.user.bio === '对称密码分析', '改昵称与签名');

  r = await call('GET', `/api/users/${adminId}`, undefined, adminToken);
  ok(r.status === 200 && r.data.user.bio === '对称密码分析', '取名片');
  ok(typeof r.data.stats.messages === 'number' && r.data.stats.messages > 0, '名片带发言数');

  r = await call('GET', `/api/users/${adminId}/activity?weeks=4`, undefined, adminToken);
  ok(r.status === 200 && r.data.days.length === 28, '活跃数据 4 周 28 天');
  ok(r.data.days.some((d) => d.count > 0), '今天有发言计数');

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  let avatarRes = await fetch(`${BASE}/api/me/avatar`, {
    method: 'POST',
    headers: { cookie: `wt=${adminToken}`, 'content-type': 'image/png' },
    body: png,
  });
  ok(avatarRes.ok, '上传头像');
  const avatarData = await avatarRes.json();
  const avatarGet = await fetch(`${BASE}${avatarData.avatar}`, { headers: { cookie: `wt=${adminToken}` } });
  ok(avatarGet.ok && avatarGet.headers.get('content-type') === 'image/png', '取回头像');
  ok((await avatarGet.arrayBuffer()).byteLength === png.length, '头像内容一致');

  const badAvatar = await fetch(`${BASE}/api/me/avatar`, {
    method: 'POST',
    headers: { cookie: `wt=${adminToken}`, 'content-type': 'image/png' },
    body: Buffer.from('this is not an image'),
  });
  ok(badAvatar.status === 400, '不是图片就拒绝');

  r = await call('DELETE', '/api/me/avatar', undefined, adminToken);
  ok(r.status === 200, '删除头像');
  const gone = await fetch(`${BASE}/api/avatars/${adminId}`, { headers: { cookie: `wt=${adminToken}` } });
  ok(gone.status === 404, '删掉后取不到');

  console.log('\n邮箱验证码登录');
  const freshEmail = 'newbie@test.local';
  r = await call('POST', '/api/invites', { email: freshEmail }, adminToken);
  ok(r.status === 200, '再邀请一个邮箱');

  r = await call('POST', '/api/auth/email/code', { email: freshEmail });
  ok(r.status === 200, '发验证码');
  ok(mails.at(-1)?.to === freshEmail, '邮件发到了这个邮箱');
  const freshCode = lastCode();
  ok(/^\d{6}$/.test(freshCode ?? ''), '邮件里有 6 位验证码');

  r = await call('POST', '/api/auth/email/code', { email: freshEmail });
  ok(r.status === 429 && r.data.retryAfter > 0, '一分钟内重复发码被限流');

  r = await call('POST', '/api/auth/email/login', { email: freshEmail, code: freshCode });
  ok(r.status === 200 && r.data.user.id, '白名单邮箱登录成功');
  const emailToken = jar.get('wt');
  ok(!!emailToken, '验证码登录后直接拿到会话');

  r = await call('POST', '/api/auth/email/login', { email: freshEmail, code: freshCode });
  ok(r.status !== 200, '验证码不能重复使用');

  // 已有账号绑邮箱，绑完就能用验证码登录
  r = await call('POST', '/api/me/email/code', { email: 'admin2@test.local' }, adminToken);
  ok(r.status === 200, '给已有账号发绑定验证码');
  r = await call('POST', '/api/me/email', { email: 'admin2@test.local', code: lastCode() }, adminToken);
  ok(r.status === 200, '绑定邮箱');
  r = await call('GET', '/api/state', undefined, adminToken);
  ok(r.data.user.email === 'admin2@test.local', '账号上记下了邮箱');

  // 收回权限立刻生效
  r = await call('POST', '/api/invites', { email: 'kick@test.local' }, adminToken);
  r = await call('POST', '/api/auth/email/code', { email: 'kick@test.local' });
  r = await call('POST', '/api/auth/email/login', { email: 'kick@test.local', code: lastCode() });
  const kickToken = jar.get('wt');
  r = await call('GET', '/api/state', undefined, kickToken);
  ok(r.status === 200, '被邀请的人能进');
  r = await call('DELETE', `/api/invites/${encodeURIComponent('kick@test.local')}`, undefined, adminToken);
  ok(r.status === 200, '移出白名单');
  r = await call('GET', '/api/search?q=x', undefined, kickToken);
  ok(r.status === 401, '移出白名单后已登录的会话立刻失效');

  // 角色：可邀请但其它都不行
  r = await call('PATCH', `/api/users/${bobId}/role`, { invite: true }, bobToken);
  ok(r.status === 403, '非管理员不能改角色');
  r = await call('PATCH', `/api/users/${bobId}/role`, { invite: true }, adminToken);
  ok(r.status === 200 && r.data.canInvite === true, '管理员可以把「可邀请」给成员');
  r = await call('POST', '/api/invites', { email: 'via-bob@test.local' }, bobToken);
  ok(r.status === 200, '拿到权限后能邀请');
  r = await call('GET', '/api/invites', undefined, bobToken);
  ok(r.status === 200, '能看白名单');
  r = await call('DELETE', `/api/invites/${encodeURIComponent('via-bob@test.local')}`, undefined, bobToken);
  ok(r.status === 403, '但没有移除权限');
  r = await call('PATCH', `/api/topics/${topicId}`, { title: 'bob 改的' }, bobToken);
  ok(r.status === 403, '也没有归档/改名权限');
  r = await call('PATCH', `/api/users/${bobId}/role`, { admin: true }, adminToken);
  r = await call('GET', '/api/state', undefined, adminToken);
  const humans = r.data.members.filter((m) => m.username !== 'ai');
  ok(humans[0]?.isAdmin === true && humans.some((m) => !m.isAdmin), '管理员排在成员列表最前（机器人除外）');
  await call('PATCH', `/api/users/${bobId}/role`, { admin: false }, adminToken);
  r = await call('PATCH', `/api/users/${adminId}/role`, { admin: false }, adminToken);
  ok(r.status === 403, '站长不能被降级');

  r = await call('POST', '/api/me/logout-all', undefined, emailToken);
  ok(r.status === 200, '退出所有设备');
  r = await call('GET', '/api/search?q=x', undefined, emailToken);
  ok(r.status === 401, '退出所有设备后会话失效');

  // 输错验证码要等：第一次 401 带 retryAfter，紧接着再来 429
  r = await call('POST', '/api/invites', { email: 'cool@test.local' }, adminToken);
  ok(r.status === 200, '邀请一个用来试错号的邮箱');
  r = await call('POST', '/api/auth/email/code', { email: 'cool@test.local' });
  ok(r.status === 200, '给它发码');
  r = await call('POST', '/api/auth/email/login', { email: 'cool@test.local', code: '000000' });
  ok(r.status === 401 && r.data.retryAfter > 0, '验证码不对，返回要等几秒');
  r = await call('POST', '/api/auth/email/login', { email: 'cool@test.local', code: '000000' });
  ok(r.status === 429 && r.data.retryAfter > 0, '等待期内再试直接 429');

  console.log('\nAPI token 与 MCP');
  r = await call('POST', '/api/me/tokens', { label: 'agent', canWrite: true }, adminToken);
  ok(r.status === 200 && r.data.token.startsWith('wt_'), '创建可写 token');
  const agentToken = r.data.token;

  r = await call('GET', '/api/me/tokens', undefined, adminToken);
  ok(r.data.tokens.length === 1 && !JSON.stringify(r.data).includes(agentToken), '列表里不回显 token 明文');

  const asAgent = (pathname, opts = {}) =>
    fetch(BASE + pathname, {
      ...opts,
      headers: {
        authorization: `Bearer ${agentToken}`,
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
        ...(opts.headers ?? {}),
      },
    });

  let res = await asAgent('/api/state');
  const agentState = await res.json();
  ok(res.ok && agentState.user.id === adminId, 'Bearer token 认得出是谁');

  res = await asAgent(`/api/topics/${topicId}/messages`, { method: 'POST', body: JSON.stringify({ body: 'agent 发的' }) });
  const agentMsg = await res.json();
  ok(res.ok && agentMsg.message.via === 'agent', 'token 发的消息标成 agent');

  r = await call('POST', '/api/me/tokens', { label: 'ro', canWrite: false }, adminToken);
  const roToken = r.data.token;
  res = await fetch(`${BASE}/api/topics/${topicId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${roToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'x' }),
  });
  ok(res.status === 403, '只读 token 不能发消息');

  // 真的把 JSON-RPC 喂给 scripts/mcp.mjs
  const mcp = spawn(process.execPath, ['scripts/mcp.mjs'], {
    env: { ...process.env, WETALK_URL: BASE, WETALK_TOKEN: agentToken },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const mcpOut = [];
  const mcpFinished = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP 超时')), 15000);
    let buf = '';
    mcp.stdout.setEncoding('utf8');
    mcp.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          mcpOut.push(JSON.parse(line));
        } catch {
          /* 忽略 */
        }
        if (mcpOut.length >= 3) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
    mcp.on('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  const sendMcp = (msg) => mcp.stdin.write(`${JSON.stringify(msg)}\n`);
  sendMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  sendMcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
  sendMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  sendMcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_channels', arguments: {} } });
  mcp.stdin.end();
  await mcpFinished;
  const mcpBy = (id) => mcpOut.find((m) => m.id === id);
  ok(mcpBy(1)?.result?.serverInfo?.name === 'wetalk', 'MCP initialize');
  ok((mcpBy(2)?.result?.tools?.length ?? 0) >= 5, 'MCP 列出工具');
  ok((mcpBy(3)?.result?.content?.[0]?.text ?? '').includes('频道'), 'MCP 能读到频道');

  r = await call('GET', '/api/me/tokens', undefined, adminToken);
  const agentTokId = r.data.tokens.find((t) => t.label === 'agent')?.id;
  r = await call('DELETE', `/api/me/tokens/${agentTokId}`, undefined, adminToken);
  ok(r.status === 200, '撤销 token');
  res = await asAgent('/api/search?q=x');
  ok(res.status === 401, '撤销后 token 立刻失效');

  console.log('\n每日摘要');
  r = await call('POST', '/api/me/digest', { subscribed: false }, adminToken);
  ok(r.status === 200 && r.data.digest === false, '可以关掉日报');
  r = await call('POST', '/api/me/digest', { subscribed: true }, adminToken);
  ok(r.status === 200 && r.data.digest === true, '可以订阅日报');
  r = await call('POST', '/api/digest/run', undefined, bobToken);
  ok(r.status === 403, '非管理员不能手动触发日报');
  const before = mails.length;
  r = await call('POST', '/api/digest/run', undefined, adminToken);
  ok(r.status === 200 && r.data.sent >= 1, '管理员能触发日报');
  ok(mails.length > before, '日报真的发出去了');
  const digestBody = decodeMail(mails.at(-1));
  ok(digestBody.includes('条新消息') && /→ 现在/.test(digestBody) && /\?m=\d+/.test(digestBody), '日报有窗口、条数和逐条链接');

  console.log('\n站点设置');
  r = await call('GET', '/api/admin/settings', undefined, bobToken);
  ok(r.status === 403, '非站长看不了站点设置');
  r = await call('GET', '/api/state', undefined, adminToken);
  ok(r.data.user.isOwner === true, '建站者被标成站长');
  r = await call('GET', '/api/admin/settings', undefined, adminToken);
  ok(r.data.settings['site.name'] === 'WeTalk' && 'ai.quota' in r.data.settings, '站长能读设置');
  r = await call('PUT', '/api/admin/settings', { settings: { 'digest.hour': 20 } }, adminToken);
  ok(r.status === 200, '能改设置');
  r = await call('GET', '/api/admin/settings', undefined, adminToken);
  ok(r.data.settings['digest.hour'] === 20, '改动生效');
  await call('PUT', '/api/admin/settings', { settings: { 'digest.hour': 21 } }, adminToken);
  r = await call(
    'PUT',
    '/api/admin/settings',
    { settings: { 'site.homeName': '实验室主页', 'site.homeUrl': 'https://example.org/' } },
    adminToken,
  );
  ok(r.status === 200, '能存侧栏外链');
  r = await call('GET', '/api/state', undefined, adminToken);
  ok(
    r.data.site.homeName === '实验室主页' && r.data.site.homeUrl === 'https://example.org/',
    '侧栏外链随状态下发',
  );
  r = await call('PUT', '/api/admin/settings', { settings: { 'site.homeUrl': 'javascript:alert(1)' } }, adminToken);
  ok(r.status === 400, '非 http(s) 外链被拒');
  r = await call('PUT', '/api/admin/settings', { settings: { 'site.homeUrl': '' } }, adminToken);
  ok(r.status === 200, '外链可以清空');

  console.log('\n站长只给真人');
  const { DatabaseSync } = await import('node:sqlite');
  let tdb = new DatabaseSync(path.join(DATA, 'wetalk.db'));
  // 模拟老库：seed 出来的演示账号持有站长，真人账号有自己的邮箱
  tdb
    .prepare(
      "INSERT INTO users (username, display_name, pw_salt, pw_hash, is_admin, is_owner, created_at) VALUES ('demo-owner', '演示站长', '', '', 1, 1, ?)",
    )
    .run(Date.now() - 10_000);
  tdb
    .prepare(
      "INSERT INTO users (username, display_name, pw_salt, pw_hash, is_admin, created_at, email) VALUES ('real-demo', '真人', '', '', 0, ?, 'real-demo@test.local')",
    )
    .run(Date.now() - 5_000);
  tdb.close();

  // 第二个实例在同一份数据上启动，会跑一次启动检查；看完就关掉
  const SIDE = PORT + 137;
  const side = spawn(process.execPath, ['src/server.mjs'], {
    env: { ...process.env, PORT: String(SIDE), HOST: '127.0.0.1', WETALK_DATA_DIR: DATA },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${SIDE}/api/health`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  side.kill();

  tdb = new DatabaseSync(path.join(DATA, 'wetalk.db'));
  const owner = tdb.prepare('SELECT username, email FROM users WHERE is_owner = 1').get();
  tdb.close();
  ok(owner?.username !== 'demo-owner', '演示账号占着的站长会被移交出去');
  ok(!!owner?.email, '站长落在有邮箱的真人身上');

  console.log('\n话题选择器');
  const pickTopic = await call('POST', `/api/channels/${channelId}/topics`, { title: '选择器测试话题', body: 'x' }, adminToken);
  r = await call('GET', '/api/topics?limit=20', undefined, adminToken);
  ok(r.status === 200 && r.data.topics.some((t) => t.id === pickTopic.data.id), '跨频道列话题');
  r = await call('GET', `/api/topics?q=${encodeURIComponent('选择器测试')}`, undefined, adminToken);
  ok(r.data.topics.some((t) => t.id === pickTopic.data.id), '按标题过滤话题');

  console.log('\n标签与可见频道');
  r = await call('POST', '/api/tags', { name: '审批组' }, adminToken);
  ok(r.status === 200 && r.data.tag.name === '审批组', '管理员能建标签');
  const tagId = r.data.tag.id;
  r = await call('POST', '/api/channels', { name: '保密频道' }, adminToken);
  const secretId = r.data.id;
  r = await call('PATCH', `/api/channels/${secretId}/tags`, { tagIds: [tagId] }, adminToken);
  ok(r.status === 200, '给频道挂标签');
  r = await call('GET', '/api/state', undefined, bobToken);
  ok(!r.data.channels.some((c) => c.id === secretId), '没有标签的人看不到这个频道');
  r = await call('POST', '/api/tags', { name: '所有人', public: true }, adminToken);
  const publicTag = r.data.tag.id;
  r = await call('POST', '/api/channels', { name: '公开频道' }, adminToken);
  const openId = r.data.id;
  await call('PATCH', `/api/channels/${openId}/tags`, { tagIds: [publicTag] }, adminToken);
  r = await call('GET', '/api/state', undefined, bobToken);
  ok(r.data.channels.some((c) => c.id === openId), '挂「所有人」标签的频道谁都能看');

  r = await call('POST', '/api/channels', { name: '未挂标签的频道' }, adminToken);
  const untaggedId = r.data.id;
  r = await call('GET', '/api/state', undefined, bobToken);
  ok(!r.data.channels.some((c) => c.id === untaggedId), '未挂标签的频道对普通成员不可见');
  r = await call('GET', '/api/state', undefined, adminToken);
  ok(r.data.channels.some((c) => c.id === untaggedId), '未挂标签的频道管理员可见');
  r = await call('GET', `/api/channels/${secretId}/topics`, undefined, bobToken);
  ok(r.status === 404, '直接访问频道接口返回 404');
  r = await call('PATCH', `/api/users/${bobId}/tags`, { tagIds: [tagId] }, adminToken);
  ok(r.status === 200, '给成员打标签');
  r = await call('GET', '/api/state', undefined, bobToken);
  ok(r.data.channels.some((c) => c.id === secretId), '打了标签就能看到');
  r = await call('GET', '/api/state', undefined, adminToken);
  ok(r.data.channels.some((c) => c.id === secretId), '管理员始终可见');

  console.log('\n表格渲染');
  const tbl = await call('POST', `/api/topics/${topicId}/messages`, { body: '| a | b |\n| --- | --- |\n| 1 | 2 |' }, adminToken);
  ok(tbl.data.message.html.includes('<table>') && tbl.data.message.html.includes('<td>2</td>'), '管道表格渲染成 table');
  const codeRef = await call('POST', `/api/topics/${topicId}/messages`, { body: '示例：`[[#' + topicId + ']]`' }, adminToken);
  ok(codeRef.data.message.html.includes('[[#' + topicId + ']]'), '行内代码里的 [[…]] 不被改写');

  console.log('\n初始化向导');
  r = await call('POST', '/api/auth/setup', { email: 'x@test.local', smtp: { host: 'smtp.example.com' } });
  ok(r.status === 403, '没开开关时初始化接口不可用');
  r = await call('GET', '/api/state');
  ok(r.data.site && r.data.site.setupWizard === false, '默认不显示初始化向导');

  console.log('\n静态资源');
  for (const p of ['/', '/app.js', '/style.css', '/vendor/katex/katex.min.js', '/vendor/katex/fonts/KaTeX_Main-Regular.woff2']) {
    const res = await fetch(BASE + p);
    ok(res.status === 200, `GET ${p}`);
  }
  ok((await (await fetch(BASE + '/')).text()).includes('id="palette-btn"'), '首页带配色按钮');
  ok((await (await fetch(BASE + '/app.js')).text()).includes('unreadChannelCount'), '标题栏带未读计数');
  ok(
    (await (await fetch(BASE + '/style.css')).text()).includes('[data-palette="blue"]'),
    '样式表里有多套配色',
  );
  const trav = await fetch(`${BASE}/../package.json`);
  ok(trav.status === 404 || trav.status === 403, '挡住路径穿越');

  console.log(`\n全部通过：${passed} 项`);
}

main()
  .catch((err) => {
    console.error(err.message ?? err);
    process.exitCode = 1;
  })
  .finally(() => {
    smtp.close();
    server.kill('SIGTERM');
    setTimeout(() => {
      fs.rmSync(DATA, { recursive: true, force: true });
      process.exit(process.exitCode ?? 0);
    }, 200);
  });
