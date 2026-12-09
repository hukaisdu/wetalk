// 演示数据：给一个空站点灌入一组学术讨论，方便看效果 / 截图。
// 用法：先 `npm start`，再 `node test/seed.mjs`（服务地址用 WETALK_URL 覆盖）。
import fs from 'node:fs';
import { run, get } from '../src/db.mjs';
import { newToken } from '../src/auth.mjs';

const BASE = process.env.WETALK_URL ?? 'http://127.0.0.1:8770';
const jar = new Map();

const cookies = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

async function call(method, url, body) {
  const headers = { cookie: cookies() };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(BASE + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) {
    const m = /^wt=([^;]*)/.exec(setCookie);
    if (m) jar.set('wt', m[1]);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${url} → ${res.status} ${data.error ?? ''}`);
  return data;
}

async function upload(messageId, file, name) {
  const buf = fs.readFileSync(file);
  const res = await fetch(`${BASE}/api/messages/${messageId}/files?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { cookie: cookies(), 'content-type': file.endsWith('.pdf') ? 'application/pdf' : 'image/png' },
    body: buf,
  });
  if (!res.ok) throw new Error(`上传 ${name} 失败`);
  return res.json();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // 账号和会话直接写库：登录只走邮箱验证码，演示数据不折腾邮件
  const people = [
    ['zhangsan', '张三', 1],
    ['lisi', '李四', 0],
    ['wangwu', '王五', 0],
    ['zhaoliu', '赵六', 0],
  ];
  const users = {};
  for (const [username, displayName, admin] of people) {
    let row = get('SELECT id FROM users WHERE username = ?', username);
    if (!row) {
      const info = run(
        'INSERT INTO users (username, display_name, pw_salt, pw_hash, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        username,
        displayName,
        '',
        '',
        admin,
        Date.now(),
      );
      row = { id: Number(info.lastInsertRowid) };
    }
    const token = newToken();
    const now = Date.now();
    run(
      'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
      token,
      row.id,
      now,
      now + 90 * 86400_000,
    );
    users[username] = token;
  }

  const as = async (who, method, url, body) => {
    jar.set('wt', users[who]);
    return call(method, url, body);
  };

  const channels = {
    papers: (await as('zhangsan', 'POST', '/api/channels', { name: '论文讨论', description: '在读的 paper、审稿意见、rebuttal 草稿' })).id,
    seminar: (await as('zhangsan', 'POST', '/api/channels', { name: '组会', description: '每周四下午 3 点，405 会议室' })).id,
    course: (await as('zhangsan', 'POST', '/api/channels', { name: '课程', description: '《对称密码分析》讲义与作业' })).id,
    misc: (await as('zhangsan', 'POST', '/api/channels', { name: '杂事', description: '报账、设备、打印机' })).id,
  };

  // ---- 论文讨论
  const t1 = (
    await as('zhangsan', 'POST', `/api/channels/${channels.papers}/topics`, {
      title: 'boomerang 的 sandwich 那步，两条 trail 要先验固定吗？',
      body: '在跑一个 12 轮 Feistel-SP 的 boomerang distinguisher。中间那步要把上下两条特征对接：\n\n$r_b$ 和 $r_f$ 是先定死，还是丢给 MILP 一起搜？',
    })
  ).id;
  await sleep(120);

  const m1 = await as('lisi', 'POST', `/api/topics/${t1}/messages`, {
    body: '我们之前是先固定 $r_b = r_f = 3$，再分别搜两侧。Cid 他们 2018 那篇也是这么做的，否则中间层的对齐会爆炸。\n\n写了个小脚本记一下 DDT：\n\n```python\nddt = [[0] * 16 for _ in range(16)]\nfor x in range(16):\n    for d in range(16):\n        ddt[d][sbox[x] ^ sbox[x ^ d]] += 1\n```',
  });
  await sleep(120);
  if (fs.existsSync('/tmp/demo.pdf')) {
    await upload(m1.message.id, '/tmp/demo.pdf', 'boomerang-sandwich-note.pdf');
  }

  const m2 = await as('wangwu', 'POST', `/api/topics/${t1}/messages`, {
    body: '中间层只有一个 S 盒活跃的时候，其实可以手算：\n\n$\\Pr[\\Delta \\to \\Gamma] = \\mathrm{DDT}[\\Delta][\\Gamma] / 16$\n\n只有 DDT 里非零的那些要枚举，其余直接剪掉。',
    reply_to: m1.message.id,
  });
  await sleep(120);

  await as('zhangsan', 'POST', `/api/topics/${t1}/messages`, {
    body: '问题就在 8-bit S 盒。AES 那种 256×256 的 DDT 没法建，得换成 MILP 或者 division property 的约束。\n\n参考：https://eprint.iacr.org/2014/747',
    reply_to: m2.message.id,
  });

  const t2 = (
    await as('lisi', 'POST', `/api/channels/${channels.papers}/topics`, {
      title: 'ePrint 2026/358 那个几何视角，$a$ 和 $b$ 的方向',
      body: '笔记里写 $b \\cdot M_n \\cdots M_1 \\cdot a$。这里的 $a, b$ 是列向量还是行向量？我推出来总差一个转置。',
    })
  ).id;
  await sleep(120);
  const t2msg = await as('lisi', 'POST', `/api/topics/${t2}/messages`, {
    body: '顺手画了一下 4-bit S 盒的 DDT，颜色越深计数越大：',
  });
  if (fs.existsSync('/tmp/ddt.png')) await upload(t2msg.message.id, '/tmp/ddt.png', 'ddt-heatmap.png');
  await sleep(120);
  await as('zhangsan', 'POST', `/api/topics/${t2}/messages`, {
    body: '$a$ 是列向量，$b^{\\mathsf T}$ 才是行向量。文中的 $b \\cdot$ 其实是 $b^{\\mathsf T}$，你看式 (7) 下面那行。',
    reply_to: t2msg.message.id,
  });

  // ---- 组会
  const t3 = (
    await as('wangwu', 'POST', `/api/channels/${channels.seminar}/topics`, {
      title: '第 14 周：谁来讲 DDT 那篇？',
      body: '我周四下午有空，可以讲，大概 40 分钟。',
    })
  ).id;
  await sleep(100);
  await as('zhangsan', 'POST', `/api/topics/${t3}/messages`, { body: '好，405 订了。讲义提前一天发到这里。' });

  // ---- 课程
  const t4 = (
    await as('zhangsan', 'POST', `/api/channels/${channels.course}/topics`, {
      title: '第 6 讲作业：$\\mu^u$ 的取值',
      body: '作业 3 加一道：证明 $\\mu^{u}$ 的取值只依赖 S 盒的 DDT，与具体的 $x$ 无关。下周一交。',
    })
  ).id;
  await sleep(100);
  await as('lisi', 'POST', `/api/topics/${t4}/messages`, {
    body: '题目里第 (2) 问，是不是应该是 $\\le$ 而不是 $=$？',
  });

  // ---- 杂事
  await as('zhaoliu', 'POST', `/api/channels/${channels.misc}/topics`, {
    title: '打印室那台又开始卡纸了',
    body: '今天打了三次全卡在同一个位置，报修电话打不通。',
  });

  console.log('演示数据已写入。');
  console.log('作者：zhangsan / lisi / wangwu / zhaoliu（登录只走邮箱验证码，这些账号用来当历史作者）');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
