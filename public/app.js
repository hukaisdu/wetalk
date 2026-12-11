// wetalk 前端：原生 JS + hash 路由，没有框架、没有构建步骤。

const $ = (sel, root = document) => root.querySelector(sel);

const els = {
  auth: $('#auth'),
  authForm: $('#auth-form'),
  authTitle: $('#auth-title'),
  authSubmit: $('#auth-submit'),
  authErr: $('#auth-err'),
  authAlt: $('#auth-alt'),
  app: $('#app'),
  channels: $('#channels'),
  rail: $('#rail'),
  railClose: $('#rail-close'),
  backdrop: $('#backdrop'),
  lightbox: $('#lightbox'),
  lightboxClose: $('#lightbox-close'),
  listHead: $('#list-head'),
  topics: $('#topics'),
  chatHead: $('#chat-head'),
  messages: $('#messages'),
  readonlyNote: $('#readonly-note'),
  composerResize: $('#composer-resize'),
  composerWrap: $('#composer-wrap'),
  composer: $('#composer'),
  input: $('#input'),
  send: $('#send'),
  pending: $('#pending'),
  fileInput: $('#file-input'),
  meMini: $('#me-mini'),
  addChannel: $('#add-channel'),
  openSearch: $('#open-search'),
  openMembers: $('#open-members'),
  openSiteSettings: $('#open-site-settings'),
  openDigest: $('#open-digest'),
  railHome: $('#rail-home'),
  paletteBtn: $('#palette-btn'),
  paletteLabel: $('#palette-label'),
  digestLabel: $('#digest-label'),
  modal: $('#modal'),
  toast: $('#toast'),
};

const state = {
  user: null,
  members: [],
  channels: [],
  maxUploadMb: 50,
  channelId: null,
  channel: null,
  topics: [],
  topicId: null,
  topic: null,
  messages: [],
  hasMore: false,
  movedOut: [],
  showArchivedChannels: false,
  showArchivedTopics: false,
  pending: [],
  composerHeight: 76,
  composerRoot: null,   // 哪个对话块里开着回复输入框
  composerDraft: '',
  inlineFiles: [],
  editing: null,
  expanded: new Set(),
  seen: {},
  unreadFrom: 0,   // 刚进话题时“上次读到哪条”，渲染完清掉
  es: null,
  wasDown: false,
  sending: false,
};

// ------------------------------------------------------------ 小工具

const ENT = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ENT[c]);
const pad = (n) => String(n).padStart(2, '0');
const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const sameDay = (a, b) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const EYE_ICON = '<svg class="eye" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.6 8s2.4-4 6.4-4 6.4 4 6.4 4-2.4 4-6.4 4S1.6 8 1.6 8z"/><circle cx="8" cy="8" r="1.9"/></svg>';
const initial = (s) => [...String(s ?? '?')][0] ?? '?';

function hueOf(s) {
  let h = 0;
  for (const ch of String(s)) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

function avatarHtml(user, cls = '', link = true) {
  const name = typeof user === 'string' ? user : user?.displayName ?? '?';
  const avatar = typeof user === 'object' ? user?.avatar : null;
  const id = typeof user === 'object' ? user?.id : null;
  const attr = link && id ? ` data-user="${id}"` : '';
  if (avatar) {
    return `<img class="avatar avatar-img ${cls}" src="${esc(avatar)}" alt="${esc(name)}"${attr}>`;
  }
  return `<div class="avatar ${cls}" style="--h:${hueOf(name)}"${attr}>${esc(initial(name))}</div>`;
}

const fullDate = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};

function dayLabel(ts) {
  const d = new Date(ts);
  const now = new Date();
  if (sameDay(d, now)) return '今天';
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (sameDay(d, y)) return '昨天';
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function shortTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  return sameDay(d, now) ? hhmm(d) : `${d.getMonth() + 1}/${d.getDate()} ${hhmm(d)}`;
}

function relTime(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
  const d = new Date(ts);
  const now = new Date();
  if (sameDay(d, now)) return hhmm(d);
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (sameDay(d, y)) return `昨天 ${hhmm(d)}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

// 话题标题按纯文本显示：去掉 $ 定界符，别在列表里露出 TeX 源码
const dispTitle = (t) => String(t ?? '').replace(/\$([^$]+)\$/g, '$1');

const extOf = (name) => {
  const m = /\.([a-z0-9]{1,5})$/i.exec(name ?? '');
  return m ? m[1].toUpperCase() : 'FILE';
};

const isImage = (mime) => /^image\/(png|jpeg|gif|webp|avif)$/.test(mime ?? '');

function plainPreview(body, max = 110) {
  return String(body ?? '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' [公式] ')
    .replace(/\$[^$\n]{1,200}\$/g, ' [公式] ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// ------------------------------------------------------------ 配色
// 每个浏览器记一套强调色，localStorage 本来就按域名隔离——同一个账号在几个站点
// 上可以各自不同，用来一眼分清是哪个站。默认微信绿。
const PALETTES = [
  ['green', '微信绿'],
  ['blue', '蓝'],
  ['violet', '紫'],
  ['amber', '橙'],
  ['cyan', '青'],
];
const PALETTE_KEY = 'wetalk.ui.palette.v1';
const paletteName = (key) => PALETTES.find(([k]) => k === key)?.[1] ?? PALETTES[0][1];

function readPalette() {
  const saved = localStorage.getItem(PALETTE_KEY);
  return PALETTES.some(([k]) => k === saved) ? saved : 'green';
}

function applyPalette(key) {
  document.documentElement.dataset.palette = key;
  const name = paletteName(key);
  if (els.paletteLabel) els.paletteLabel.textContent = `配色 · ${name}`;
  if (els.paletteBtn) els.paletteBtn.title = `切换配色（当前：${name}）`;
  // 手机浏览器地址栏的颜色跟着变
  const meta = document.querySelector('meta[name="theme-color"]');
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  if (meta && accent) meta.content = accent;
  // 标签页图标也换成同样的颜色
  updateFavicon(accent);
}

// 标签页图标跟着配色走：直接在浏览器里生成一张同样颜色的 SVG
function updateFavicon(accent) {
  if (!accent) return;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<rect width="64" height="64" rx="14" fill="${accent}"/>` +
    `<path d="M20 40c0-9 5-14 12-14s12 5 12 14" stroke="#ffffff" stroke-width="5" fill="none" stroke-linecap="round"/>` +
    `</svg>`;
  const href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  document.querySelectorAll('link[rel="icon"][type="image/svg+xml"]').forEach((el) => {
    el.href = href;
  });
}

function cyclePalette() {
  const now = readPalette();
  const next = PALETTES[(PALETTES.findIndex(([k]) => k === now) + 1) % PALETTES.length][0];
  localStorage.setItem(PALETTE_KEY, next);
  applyPalette(next);
  toast(`配色：${paletteName(next)}`);
}

function toast(message) {
  els.toast.textContent = message;
  els.toast.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => els.toast.classList.remove('show'), 3400);
}

async function api(method, path, body) {
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, opts);
  } catch {
    // fetch 只有在连不上/被中断时才会 reject；说清楚，别把浏览器的 "Load failed" 甩给人
    const onHttp = location.protocol === 'http:' && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost';
    throw new Error(
      onHttp
        ? '当前用的是 http 页面，请求被中断了。改用 https 地址打开再试。'
        : '连不上服务器，检查一下网络，然后刷新页面重试。',
    );
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* 空响应 */
  }
  // 登录接口自己的 401 是「验证码/密码不对」，别当成会话过期
  if (res.status === 401 && !path.startsWith('/api/auth/')) {
    showAuth();
    const err = new Error(data.error || '请先登录');
    if (data.retryAfter) err.retryAfter = data.retryAfter;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(data.error || `请求失败（${res.status}）`);
    if (data.retryAfter) err.retryAfter = data.retryAfter;
    throw err;
  }
  return data;
}

// KaTeX 的体积不小（gzip 后 ~77KB），只有真的出现公式时才去拉
let katexPromise = null;
function ensureKatex() {
  if (window.katex) return Promise.resolve(true);
  if (katexPromise) return katexPromise;
  katexPromise = new Promise((resolve) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/vendor/katex/katex.min.css';
    document.head.append(css);
    const s = document.createElement('script');
    s.src = '/vendor/katex/katex.min.js';
    s.onload = () => resolve(!!window.katex);
    s.onerror = () => resolve(false);
    document.head.append(s);
  });
  return katexPromise;
}

function hydrateMath(root) {
  if (!root.querySelector('.math-inline, .math-block')) return;
  if (!window.katex) {
    ensureKatex().then((ok) => {
      if (ok) hydrateMath(root);
    });
    return;
  }
  root.querySelectorAll('.math-inline, .math-block').forEach((el) => {
    const tex = el.dataset.tex;
    if (!tex) return;
    try {
      window.katex.render(tex, el, {
        displayMode: el.dataset.display === '1',
        throwOnError: false,
        strict: false,
        trust: false,
      });
    } catch {
      /* 保留原始 TeX 文本 */
    }
  });
}

// ------------------------------------------------------------ 登录

function showAuth(setupRequired = false) {
  applySiteInfo();
  if (state.site?.setupWizard) return showSetupWizard();
  if (state.es) {
    state.es.close();
    state.es = null;
  }
  els.app.classList.add('hidden');
  els.auth.classList.remove('hidden');
  document.getElementById('setup-fields')?.classList.add('hidden');
  els.authForm.querySelector('#email-fields')?.classList.remove('hidden');
  els.authSubmit.classList.remove('hidden');
  els.authAlt.classList.remove('hidden');
  $('#auth-hint').classList.toggle('hidden', !setupRequired);
  if (setupRequired) $('#auth-hint').textContent = '站点还没有成员：第一个用邮箱验证码登录的人会成为站长。';
  renderAuth();
  els.authForm.querySelector('[name=email]').focus();
}

// 首次部署：还没有 SMTP 时，在浏览器里把发信配置好，再收验证码登录
function setupFieldsEl() {
  let box = document.getElementById('setup-fields');
  if (box) return box;
  box = document.createElement('div');
  box.id = 'setup-fields';
  box.className = 'hidden';
  box.innerHTML = `
    <label class="field"><span>你的邮箱</span>
      <input name="su_email" type="email" autocomplete="off" placeholder="name@example.com"></label>
    <label class="field"><span>SMTP 服务器</span>
      <input name="su_host" placeholder="smtp.qq.com"></label>
    <label class="field"><span>端口（465 直连 TLS，587 用 STARTTLS）</span>
      <input name="su_port" type="number" value="465"></label>
    <label class="field"><span>登录名</span>
      <input name="su_user" placeholder="name@qq.com"></label>
    <label class="field"><span>密码 / 授权码</span>
      <input name="su_pass" type="password"></label>
    <button class="btn primary btn-wide" type="button" id="setup-submit">保存并发验证码</button>
    <p class="form-err" id="setup-err"></p>`;
  els.authForm.appendChild(box);
  box.querySelector('#setup-submit').addEventListener('click', async () => {
    const q = (n) => box.querySelector(`[name="${n}"]`).value.trim();
    const btn = box.querySelector('#setup-submit');
    const errBox = box.querySelector('#setup-err');
    btn.disabled = true;
    errBox.textContent = '';
    try {
      const email = q('su_email');
      await api('POST', '/api/auth/setup', {
        email,
        smtp: { host: q('su_host'), port: Number(q('su_port')) || 465, user: q('su_user'), pass: box.querySelector('[name="su_pass"]').value },
      });
      state.site.setupWizard = false;
      box.classList.add('hidden');
      els.authForm.querySelector('#email-fields').classList.remove('hidden');
      els.authSubmit.classList.remove('hidden');
      els.authAlt.classList.remove('hidden');
      toast('发信已配置，验证码已经寄出');
      showAuth(true);
      const emailInput = els.authForm.querySelector('[name=email]');
      if (emailInput) emailInput.value = email;
    } catch (err) {
      errBox.textContent = err.message;
      btn.disabled = false;
    }
  });
  return box;
}

function showSetupWizard() {
  els.app.classList.add('hidden');
  els.auth.classList.remove('hidden');
  $('#auth-hint').classList.add('hidden');
  els.authTitle.textContent = '第一次启动：先配好发信邮箱';
  els.authErr.textContent = '';
  els.authAlt.textContent = '配好之后，用邮箱验证码登录，你会成为这个站的站长。';
  els.authForm.querySelector('#email-fields').classList.add('hidden');
  els.authSubmit.classList.add('hidden');
  els.authAlt.classList.add('hidden');
  setupFieldsEl().classList.remove('hidden');
}

// 输错之后按钮锁住，按服务器给的秒数倒计时
function startCooldown(btn, seconds) {
  const label = btn.dataset.label ?? btn.textContent;
  btn.dataset.label = label;
  btn.disabled = true;
  let left = Math.max(1, Math.ceil(seconds));
  btn.textContent = `${left} 秒后可重试`;
  const timer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(timer);
      btn.disabled = false;
      btn.textContent = label;
    } else btn.textContent = `${left} 秒后可重试`;
  }, 1000);
}

function renderAuth() {
  els.authTitle.textContent = '用邮箱验证码登录';
  els.authSubmit.textContent = '登录 / 进入';
  els.authErr.textContent = '';
  els.authAlt.innerHTML =
    '还没被邀请？让管理员把你的邮箱加进白名单。';
}

els.authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(els.authForm);
  els.authSubmit.disabled = true;
  try {
    const email = String(f.get('email') ?? '').trim();
    const code = String(f.get('code') ?? '').trim();
    if (!email) throw new Error('请填邮箱');
    if (!code) throw new Error('请填验证码');
    await api('POST', '/api/auth/email/login', { email, code });
    const s = await api('GET', '/api/state');
    startApp(s);
    els.authSubmit.disabled = false;
  } catch (err) {
    els.authErr.textContent = err.message;
    if (err.retryAfter) startCooldown(els.authSubmit, err.retryAfter);
    else els.authSubmit.disabled = false;
  }
});

// 获取验证码：60 秒倒计时
$('#send-code').addEventListener('click', async () => {
  const email = els.authForm.querySelector('[name=email]').value.trim();
  if (!email) {
    els.authErr.textContent = '先填邮箱';
    return;
  }
  const btn = $('#send-code');
  btn.disabled = true;
  try {
    const data = await api('POST', '/api/auth/email/code', { email });
    els.authErr.textContent = data.dev
      ? '开发模式没配 SMTP：验证码打印在服务器控制台和 data/outbox.log'
      : '验证码已发到邮箱，10 分钟内有效';
    let left = 60;
    btn.textContent = `${left}s 后重发`;
    const timer = setInterval(() => {
      left -= 1;
      if (left <= 0) {
        clearInterval(timer);
        btn.disabled = false;
        btn.textContent = '获取验证码';
      } else {
        btn.textContent = `${left}s 后重发`;
      }
    }, 1000);
  } catch (err) {
    els.authErr.textContent = err.message;
    if (err.retryAfter) startCooldown(btn, err.retryAfter);
    else btn.disabled = false;
  }
});

// ------------------------------------------------------------ 启动

async function ensureTags() {
  if (!state.user?.isAdmin) return [];
  if (Array.isArray(state.tags) && state.tags.length) return state.tags;
  try {
    state.tags = (await api('GET', '/api/tags')).tags ?? [];
  } catch {
    state.tags = [];
  }
  return state.tags;
}

function startApp(s) {
  if (window.matchMedia('(max-width: 900px)').matches) {
    els.input.placeholder = '说点什么…';
  }
  state.user = s.user;
  state.channels = s.channels ?? [];
  state.members = s.members ?? [];
  state.site = s.site ?? state.site;
  state.maxUploadMb = s.maxUploadMb ?? 50;
  state.storage = s.storage ?? { files: 0, bytes: 0 };
  loadSeen();
  loadCollapsePrefs();
  loadComposerHeight();

  els.auth.classList.add('hidden');
  els.app.classList.remove('hidden');
  setPane('list');
  renderMe();
  renderDigestButton();
  applySiteInfo();
  renderRail();
  connectSSE();
  if (!location.hash) location.replace('#/c/' + (state.channels[0]?.id ?? ''));
  applyRoute();
}

function renderDigestButton() {
  if (!els.digestLabel) return;
  els.digestLabel.textContent = state.user?.digest ? '已订阅日报' : '订阅日报';
  els.openDigest.classList.toggle('on', !!state.user?.digest);
}

function renderMe() {
  els.meMini.innerHTML = `${avatarHtml(state.user)}<span class="me-name" data-user="${state.user.id}">${esc(state.user.displayName)}</span><button class="me-out" data-act="logout">退出</button>`;
}

els.openDigest.addEventListener('click', async () => {
  try {
    const next = !state.user?.digest;
    await api('POST', '/api/me/digest', { subscribed: next });
    state.user.digest = next;
    renderDigestButton();
    toast(next ? '已订阅，每晚 21:00 发今天的动态' : '已取消订阅日报');
  } catch (err) {
    toast(err.message);
  }
});

applyPalette(readPalette());
els.paletteBtn.addEventListener('click', cyclePalette);

els.meMini.addEventListener('click', async (e) => {
  if (e.target.closest('[data-act="logout"]')) {
    await api('POST', '/api/logout').catch(() => {});
    location.hash = '';
    location.reload();
    return;
  }
  if (state.user) openProfile(state.user.id);
});

// ------------------------------------------------------------ 已读状态

const seenKey = () => `wt.seen.${state.user?.id ?? 'anon'}`;

function loadSeen() {
  try {
    state.seen = JSON.parse(localStorage.getItem(seenKey()) || '{}');
  } catch {
    state.seen = {};
  }
}

function saveSeen() {
  try {
    localStorage.setItem(seenKey(), JSON.stringify(state.seen));
  } catch {
    /* 隐私模式写不进去就算了 */
  }
}

function markChannelSeen(channel, lastId) {
  const key = `c:${channel.id}`;
  const last = lastId ?? state.topics.reduce((m, t) => Math.max(m, t.lastMessageId || 0), 0);
  if ((state.seen[key] ?? 0) < last) {
    state.seen[key] = last;
    saveSeen();
    renderRail();
    updateTitle();
  }
}

function markTopicSeen() {
  if (!state.topicId) return;
  const last = state.messages[state.messages.length - 1]?.id ?? 0;
  const key = `t:${state.topicId}`;
  if (last && (state.seen[key] ?? 0) < last) {
    state.seen[key] = last;
    saveSeen();
    renderTopics();
  }
}

// ------------------------------------------------------------ 路由

function parseHash() {
  const m = location.hash.match(/^#\/c\/(\d+)(?:\/t\/(\d+))?(?:\?m=(\d+))?/);
  return m
    ? { channelId: Number(m[1]), topicId: m[2] ? Number(m[2]) : null, messageId: m[3] ? Number(m[3]) : null }
    : { channelId: null, topicId: null, messageId: null };
}

let routeToken = 0;

async function applyRoute() {
  if (!state.user) return;
  const { channelId, topicId } = parseHash();
  if (!state.channels.length) {
    state.channelId = null;
    state.channel = null;
    renderRail();
    renderListHead();
    els.topics.innerHTML = `<div class="empty">还没有频道。<br>点下面「新建频道」开始。</div>`;
    renderChatEmpty();
    return;
  }
  if (!channelId) {
    const first = state.channels.find((c) => !c.archivedAt) ?? state.channels[0];
    history.replaceState(null, '', `#/c/${first.id}`);
    return applyRoute();
  }
  const token = ++routeToken;
  try {
    await selectChannel(channelId, topicId, token);
  } catch (err) {
    if (token === routeToken) toast(err.message);
  }
}

async function selectChannel(channelId, topicId, token) {
  const channel = state.channels.find((c) => c.id === channelId);
  if (!channel) {
    const first = state.channels.find((c) => !c.archivedAt) ?? state.channels[0];
    history.replaceState(null, '', `#/c/${first.id}`);
    return applyRoute();
  }

  const channelChanged = state.channelId !== channelId;
  state.channelId = channelId;
  state.channel = channel;
  renderRail();
  if (channelChanged) {
    state.showArchivedTopics = false;
    state.topics = [];
    state.topicId = null;
    state.topic = null;
    state.messages = [];
    renderListHead();
    renderTopics();
    renderChatEmpty();
    showComposer(false);
  }

  await loadTopics(token);
  if (token !== routeToken) return;
  markChannelSeen(channel);
  setPane(topicId ? 'chat' : 'list');

  if (topicId) await openTopic(topicId, token);
  else closeTopic();
}

async function loadTopics(token) {
  const chId = state.channelId;
  if (!chId) return;
  const data = await api('GET', `/api/channels/${chId}/topics`);
  if (chId !== state.channelId) return;
  if (token !== undefined && token !== routeToken) return;
  state.channel = data.channel;
  state.topics = data.topics;
  state.movedOut = data.movedOut ?? [];
  renderListHead();
  renderTopics();
}

function setPane(pane) {
  document.body.dataset.pane = pane;
}

// ------------------------------------------------------------ 频道栏

// 置顶优先，其余按频道最近一条消息排
function sortChannels() {
  state.channels.sort((a, b) => {
    const aa = a.archivedAt ? 1 : 0;
    const ba = b.archivedAt ? 1 : 0;
    if (aa !== ba) return aa - ba;
    const ap = a.pinnedAt ? 1 : 0;
    const bp = b.pinnedAt ? 1 : 0;
    if (ap !== bp) return bp - ap;
    if (ap && bp && a.pinnedAt !== b.pinnedAt) return b.pinnedAt - a.pinnedAt;
    const al = a.lastPostAt ?? 0;
    const bl = b.lastPostAt ?? 0;
    if (al !== bl) return bl - al;
    return a.id - b.id;
  });
}

// 标签页标题上的未读数：有几个频道有新消息。切到别的标签页也看得见，
// 比侧栏那个小圆点更容易被注意到。
function unreadChannelCount() {
  return (state.channels ?? []).filter(
    (c) => !c.archivedAt && (c.lastMessageId ?? 0) > (state.seen[`c:${c.id}`] ?? 0),
  ).length;
}

function updateTitle() {
  const name = state.site?.name || 'WeTalk';
  const n = state.user ? unreadChannelCount() : 0;
  document.title = n ? `(${n}) ${name}` : name;
}

function applySiteInfo() {
  const site = state.site ?? {};
  document.querySelectorAll('.brand-name').forEach((el) => {
    el.textContent = site.name || 'WeTalk';
  });
  updateTitle();
  if (els.openSiteSettings) els.openSiteSettings.hidden = !state.user?.isOwner;
  // 侧栏底部的外链：地址在站点设置里填，留空就不显示
  const home = /^https?:\/\//i.test(site.homeUrl ?? '') ? site.homeUrl : '';
  if (els.railHome) {
    els.railHome.hidden = !home;
    if (home) {
      const label = site.homeName || home.replace(/^https?:\/\//i, '').replace(/\/$/, '');
      els.railHome.href = home;
      els.railHome.textContent = label;
      els.railHome.title = label;
    } else {
      els.railHome.removeAttribute('href');
      els.railHome.textContent = '';
    }
  }
}

function renderRail() {
  if (!state.channels.length) {
    els.channels.innerHTML = `<div class="empty" style="padding:18px 10px;font-size:12.5px">还没有频道</div>`;
    return;
  }
  const RECENT_ARCHIVE = 7 * 86400_000;
  const recent = (x) => !!x.archivedAt && Date.now() - x.archivedAt < RECENT_ARCHIVE;
  // 「已归档 N」只数那些已经灰满 7 天、平时藏起来的
  const archived = state.channels.filter((c) => c.archivedAt && !recent(c));
  const shown = state.channels.filter((c) => state.showArchivedChannels || !c.archivedAt || recent(c));
  const rows = shown
    .map((c) => {
      const unread = !c.archivedAt && (c.lastMessageId ?? 0) > (state.seen[`c:${c.id}`] ?? 0);
      const cls = ['ch', c.id === state.channelId ? 'active' : '', c.archivedAt ? 'archived' : ''].filter(Boolean).join(' ');
      return `<a class="${cls}" href="#/c/${c.id}" data-channel="${c.id}" title="${c.archivedAt ? '已归档' : esc(c.name)}">
        <span class="hash" style="--h:${hueOf(c.name)}">#${unread ? '<span class="undot"></span>' : ''}</span><span class="ch-name">${esc(c.name)}</span>${c.pinnedAt ? '<span class="ch-pin" title="已置顶">置顶</span>' : ''}${c.archivedAt ? '<span class="ch-archived">已归档</span>' : ''}
      </a>`;
    })
    .join('');
  const toggle = archived.length
    ? `<button class="rail-archived" data-act="toggle-archived-channels">${state.showArchivedChannels ? '隐藏已归档' : `已归档 ${archived.length}`}</button>`
    : '';
  els.channels.innerHTML = rows + toggle;
}

els.channels.addEventListener('click', (e) => {
  if (e.target.closest('[data-act="toggle-archived-channels"]')) {
    state.showArchivedChannels = !state.showArchivedChannels;
    renderRail();
    return;
  }
  closeRail();
});

function openRail() {
  document.body.classList.add('rail-open');
}
function closeRail() {
  document.body.classList.remove('rail-open');
}

els.railClose.addEventListener('click', closeRail);
els.backdrop.addEventListener('click', closeRail);

// ------------------------------------------------------------ 话题栏

function renderListHead() {
  if (!state.channel) {
    els.listHead.innerHTML = `<div class="list-top"><button class="icon-btn rail-toggle" data-act="open-rail" aria-label="频道">☰</button><div class="list-title">频道</div></div>`;
    return;
  }
  const ch = state.channel;
  const canManage = state.user.isAdmin || ch.createdBy === state.user.id;
  els.listHead.innerHTML = `
    <div class="list-top">
      <button class="icon-btn rail-toggle" data-act="open-rail" aria-label="频道列表">☰</button>
      <div class="list-title"># ${esc(ch.name)}</div>
      ${canManage ? `<button class="btn ghost small" data-act="rename-channel">设置</button>` : ''}
      ${ch.archivedAt ? '' : '<button class="btn primary small new-topic-btn" data-act="new-topic">新话题</button>'}
    </div>
    ${ch.archivedAt ? '<p class="list-desc archived-tag">已归档 · 只读</p>' : ''}
    ${ch.description ? `<p class="list-desc">${esc(ch.description)}</p>` : ''}`;
}

function renderTopics() {
  if (!state.channel) {
    els.topics.innerHTML = `<div class="empty">在左边选一个频道。</div>`;
    return;
  }
  if (!state.topics.length && !(state.movedOut ?? []).length) {
    els.topics.innerHTML = `<div class="empty">这个频道还没有话题。<br>点上面「新话题」开一个。</div>`;
    return;
  }
  const RECENT_ARCHIVE = 7 * 86400_000;
  const recent = (x) => !!x.archivedAt && Date.now() - x.archivedAt < RECENT_ARCHIVE;
  const archived = state.topics.filter((t) => t.archivedAt && !recent(t));
  const shown = state.topics.filter((t) => state.showArchivedTopics || !t.archivedAt || recent(t));
  const rows = shown
    .map((t) => {
      const unread = !t.archivedAt && (t.lastMessageId ?? 0) > (state.seen[`t:${t.id}`] ?? 0);
      const cls = ['topic', t.id === state.topicId ? 'active' : '', unread ? 'unread' : '', t.archivedAt ? 'archived' : '']
        .filter(Boolean)
        .join(' ');
      return `<a class="${cls}" href="#/c/${t.channelId}/t/${t.id}">
        <span class="topic-icon" style="--h:${hueOf(t.title)}">${esc(initial(dispTitle(t.title)))}${unread ? '<span class="undot"></span>' : ''}</span>
        <div class="topic-title"><span class="t">${esc(dispTitle(t.title))}</span>
          ${t.pinnedAt ? '<span class="tag tag-pin" title="已置顶">置顶</span>' : ''}
          ${t.archivedAt ? '<span class="tag">已归档</span>' : ''}
          ${t.movedAt && Date.now() - t.movedAt < 7 * 86400_000 && t.movedFromName ? `<span class="tag tag-move" title="7 天内从别的频道移过来">从 #${esc(t.movedFromName)} 移入</span>` : ''}</div>
        <div class="topic-prev">${esc(t.preview || '（没有正文）')}</div>
        <div class="topic-meta">
          <span>${esc(t.author)}</span><span>·</span><span>${t.postCount} 条</span>
          ${t.fileCount ? `<span>· ${t.fileCount} 个文件</span>` : ''}
          ${t.reads ? `<span class="reads" title="${t.reads} 人读过">${EYE_ICON}${t.reads}</span>` : ''}
          <span class="spacer"></span><time>${relTime(t.lastPostAt)}</time>
        </div>
      </a>`;
    })
    .join('');
  const toggle = archived.length
    ? `<button class="topics-archived" data-act="toggle-archived-topics">${state.showArchivedTopics ? '隐藏已归档' : `已归档 ${archived.length}`}</button>`
    : '';
  const movedRows = (state.movedOut ?? [])
    .map(
      (t) => `<a class="topic moved-out" href="#/c/${t.channelId}/t/${t.id}">
        <span class="topic-icon" style="--h:${hueOf(t.title)}">↗</span>
        <div class="topic-title"><span class="t">${esc(dispTitle(t.title))}</span></div>
        <div class="topic-prev">已移动到 #${esc(t.toName)} · ${relTime(t.movedAt)}</div>
      </a>`,
    )
    .join('');
  els.topics.innerHTML = rows + movedRows + toggle;
}

els.topics.addEventListener('click', (e) => {
  if (e.target.closest('[data-act="toggle-archived-topics"]')) {
    state.showArchivedTopics = !state.showArchivedTopics;
    renderTopics();
    return;
  }
  if (window.matchMedia('(max-width: 900px)').matches) closeRail();
});

els.listHead.addEventListener('click', async (e) => {
  if (e.target.closest('[data-act="open-rail"]')) return openRail();
  if (e.target.closest('[data-act="new-topic"]')) return openNewTopic();
  if (e.target.closest('[data-act="rename-channel"]')) return openRenameChannel();
  if (e.target.closest('[data-act="merge-channel"]')) return openMergeChannel();
  if (e.target.closest('[data-act="toggle-archive-channel"]')) {
    const next = !state.channel?.archivedAt;
    try {
      await api('PATCH', `/api/channels/${state.channelId}`, { archived: next });
      await refreshState();
      await loadTopics();
      renderListHead();
      renderRail();
      renderChat();
      toast(next ? '频道已归档' : '频道已取消归档');
    } catch (err) {
      toast(err.message);
    }
  }
});

// ------------------------------------------------------------ 聊天

function showComposer(show) {
  els.composerWrap.classList.toggle('hidden', !show);
}

function renderChatEmpty() {
  els.chatHead.innerHTML = '';
  els.readonlyNote.classList.add('hidden');
  if (!state.channels.length) {
    els.messages.innerHTML = `<div class="chat-empty"><div>
      <div class="big">还没有频道</div>
      <p>先建一个频道，比如「论文讨论」，再在里面开话题。</p>
      <button class="btn primary" data-act="new-channel">新建频道</button>
    </div></div>`;
    return;
  }
  const title = state.channel ? `# ${esc(state.channel.name)}` : 'WeTalk';
  const hint = state.channel ? '从左边选一个话题，或者新建一个。' : '在左边选一个频道。';
  els.messages.innerHTML = `<div class="chat-empty"><div><div class="big">${title}</div>${hint}</div></div>`;
}

async function openTopic(topicId, token = routeToken, force = false) {
  if (!force && state.topicId === topicId && state.messages.length) return;
  const data = await api('GET', `/api/topics/${topicId}`);
  if (token !== routeToken) return;
  state.topicId = topicId;
  state.topic = { ...data.topic, links: data.links };
  state.messages = data.messages;
  state.hasMore = data.hasMore;
  state.editing = null;
  state.composerRoot = null;
  state.composerDraft = '';
  state.inlineFiles = [];
  state.unreadFrom = state.seen[`t:${topicId}`] ?? 0;
  renderChat();
  state.unreadFrom = 0;
  renderTopics(); // 列表在这里重画，选中态才跟得上
  const draft = loadDraft(topicId);
  if (draft) {
    els.input.value = draft;
    resizeInput();
  }
  setPane('chat');
  closeRail();
  markTopicSeen();
  requestAnimationFrame(() => {
    scrollToBottom(true);
    const target = parseHash().messageId;
    if (target) setTimeout(() => flashMessage(target), 120);
  });
}

function closeTopic() {
  state.topicId = null;
  state.topic = null;
  state.messages = [];
  state.editing = null;
  state.composerRoot = null;
  state.composerDraft = '';
  state.inlineFiles = [];
  renderChatEmpty();
  renderTopics();
  showComposer(false);
  renderTopics();
}

function channelArchived() {
  return !!(state.channels.find((c) => c.id === state.channelId)?.archivedAt);
}

function isReadOnly() {
  return channelArchived() || !!state.topic?.archivedAt;
}

// via 现在就是一个 agent 名字；兼容早期存成 JSON 的老消息
function viaInfo(via) {
  if (!via) return null;
  if (!via.startsWith('{')) return { short: via, full: `通过 API token 发出：${via}` };
  try {
    const obj = JSON.parse(via);
    const name = obj?.name || 'agent';
    return { short: name, full: `通过 API token 发出：${name}` };
  } catch {
    return { short: via, full: via };
  }
}

// 把已渲染标题/正文里的 @username 包一层高亮（只认已注册的用户名）
function paintMentions(root) {
  const names = new Set(state.members.map((m) => m.username.toLowerCase()));
  // 机器人用中文名，允许 @ 后面直接跟中文
  const aliases = new Set(
    state.members.filter((m) => m.username === 'ai' && m.displayName).map((m) => m.displayName),
  );
  if (!names.size) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const targets = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.parentElement.closest('code, pre, a, .mention')) continue;
    if (!node.nodeValue.includes('@')) continue;
    targets.push(node);
  }
  for (const node of targets) {
    const text = node.nodeValue;
    const re = /@([a-zA-Z0-9_.-]{2,32}|[\u4e00-\u9fa5]{2,8})/g;
    let last = 0;
    let m;
    let html = '';
    while ((m = re.exec(text))) {
      if (!names.has(m[1].toLowerCase()) && !aliases.has(m[1])) continue;
      html += esc(text.slice(last, m.index));
      html += `<span class="mention">@${esc(m[1])}</span>`;
      last = m.index + m[0].length;
    }
    if (!html) continue;
    html += esc(text.slice(last));
    const span = document.createElement('span');
    span.innerHTML = html;
    node.replaceWith(span);
  }
}

function chatMetaText() {
  const t = state.topic;
  if (!t) return '';
  const ch = state.channel?.name ?? t.channelName;
  const moved =
    t.movedAt && Date.now() - t.movedAt < 7 * 86400_000 && t.movedFromName
      ? ` · ${relTime(t.movedAt)}从 #${t.movedFromName} 移入`
      : '';
  const reads = t.reads ? ` · ${EYE_ICON}${t.reads}` : '';
  return `# ${ch} · ${t.author} 发起于 ${relTime(t.createdAt)} · ${t.postCount} 条消息${reads}${moved}`;
}

function refreshChatMeta() {
  const el = els.chatHead.querySelector('.chat-title .m');
  if (el) el.innerHTML = chatMetaText();
}

function renderChat() {
  if (!state.topic) return renderChatEmpty();
  const t = state.topic;
  const canManage = state.user.isAdmin || t.createdBy === state.user.id;
  els.chatHead.innerHTML = `
    <button class="icon-btn back" data-act="back" aria-label="返回话题列表">←</button>
    <div class="chat-title">
      <div class="title-row">
        <span class="t">${esc(dispTitle(t.title))}</span>
        <div class="chat-actions">
          ${canManage ? '<button class="btn ghost small" data-act="topic-settings">设置</button>' : ''}
          <a class="btn ghost small" href="/api/topics/${t.id}/export.md" download>导出</a>
        </div>
      </div>
      <div class="m">${chatMetaText()}</div>
    </div>`;
  renderMessages(false);
  const ro = isReadOnly();
  els.readonlyNote.classList.toggle('hidden', !ro);
  if (ro) {
    els.readonlyNote.textContent = channelArchived()
      ? '这个频道已归档，只读。创建者或管理员可以取消归档。'
      : '这个话题已归档，只读。创建者或管理员可以取消归档。';
  }
  showComposer(!ro);
  requestAnimationFrame(() => {
    const fresh = els.messages.querySelector('.msg.fresh');
    if (fresh) fresh.scrollIntoView({ block: 'center' });
    else scrollToBottom(true);
  });
}

// ------------------------------------------------------------ 对话块
// 一条根消息 + 它下面的全部回复。规则：回复只有一层，一律挂根消息；
// 超过 2 条默认收起；手动折叠状态按消息块记在本机。

let collapsePrefs = {};

const collapseKey = () => `wetalk.ui.replies.v1.${state.user?.id ?? 'anon'}`;

function loadCollapsePrefs() {
  try {
    const raw = localStorage.getItem(collapseKey());
    collapsePrefs = raw ? JSON.parse(raw) || {} : {};
  } catch {
    collapsePrefs = {};
  }
}

function collapsedFor(rootId, count) {
  if (Object.prototype.hasOwnProperty.call(collapsePrefs, rootId)) return !!collapsePrefs[rootId];
  return count > 2;
}

function rememberCollapsed(rootId, collapsed) {
  collapsePrefs[rootId] = collapsed;
  try {
    localStorage.setItem(collapseKey(), JSON.stringify(collapsePrefs));
  } catch {
    /* 隐私模式写不进去就算了，本次会话仍然生效 */
  }
}

// 平铺的消息 → 根消息数组 + 每个根下面的回复数组
function splitBlocks(list) {
  const byId = new Map(list.map((m) => [m.id, m]));
  const roots = [];
  const replies = new Map();
  for (const m of list) {
    const pid = m.replyTo?.id;
    if (!pid || !byId.has(pid)) {
      roots.push(m);
      continue;
    }
    let root = byId.get(pid);
    let guard = 0;
    while (root.replyTo?.id && byId.has(root.replyTo.id) && guard++ < 50) root = byId.get(root.replyTo.id);
    if (root.id === m.id) {
      roots.push(m);
      continue;
    }
    if (!replies.has(root.id)) replies.set(root.id, []);
    replies.get(root.id).push(m);
  }
  return { roots, replies };
}

function topLevelOf(m) {
  const byId = new Map(state.messages.map((x) => [x.id, x]));
  if (!m.replyTo?.id || !byId.has(m.replyTo.id)) return m;
  let cur = m;
  let guard = 0;
  while (cur.replyTo?.id && byId.has(cur.replyTo.id) && guard++ < 50) cur = byId.get(cur.replyTo.id);
  return cur;
}

// 结构：卡片里依次是 回复列表 →（回复时）输入框 → 底部一行「N 条回复 / 回复」
function blockHtml(root, replies, { forceOpen = false } = {}) {
  const composing = state.composerRoot === root.id;
  const collapsed = forceOpen ? false : collapsedFor(root.id, replies.length);
  const last = replies[replies.length - 1]?.createdAt ?? null;
  return `<div class="block${collapsed ? ' collapsed' : ''}${replies.length ? '' : ' no-replies'}" data-block="${root.id}">
    <div class="block-body">${replies.map((r) => replyHtml(r, { fresh: state.unreadFrom > 0 && r.id > state.unreadFrom })).join('')}</div>
    ${composing ? composerHtml(root) : ''}
    <div class="block-foot">
      ${replies.length ? `<button type="button" class="block-toggle" data-act="toggle-replies" data-root="${root.id}" aria-expanded="${!collapsed}">
        <svg class="chev" viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5"/></svg>
        <span class="cnt">${replies.length} 条回复</span>
      </button>` : ''}
      <button type="button" class="block-reply" data-act="reply-root" data-id="${root.id}">回复</button>
      ${last ? `<span class="when">最近 ${relTime(last)}</span>` : ''}
    </div>
  </div>`;
}

// 块内回复输入框：就地写，不用跑到页面最下面
function composerHtml(root) {
  return `<div class="block-composer" data-composer="${root.id}">
    <textarea rows="1" data-composer-input placeholder="回复 ${esc(root.user?.displayName ?? '')}…">${esc(state.composerDraft)}</textarea>
    <div class="block-composer-bar">
      <label class="attach-btn" title="添加文件 / 图片">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9"/></svg>
        <input type="file" multiple hidden data-composer-files>
      </label>
      <span class="hint">Enter 发送 · 可粘贴或拖入文件</span>
      <button type="button" class="btn ghost small" data-act="composer-cancel">取消</button>
      <button type="button" class="btn primary small" data-act="composer-send">发送</button>
    </div>
    <div class="composer-files">${fileChips(state.inlineFiles, 'del-inline')}</div>
  </div>`;
}

function fileChips(files, attr) {
  return files
    .map(
      (f, i) => `<span class="chip">
        <span>${esc(f.name)}</span><span class="muted">${fmtSize(f.size)}</span>
        <button type="button" data-${attr}="${i}" aria-label="移除">×</button>
      </span>`,
    )
    .join('');
}

function updateBlockFoot(block, lastMsg) {
  const items = block.querySelectorAll('.block-body > .msg');
  const cnt = block.querySelector('.cnt');
  if (!cnt && items.length) {
    // 第一条回复：底部那行要从「只有回复」变成「N 条回复 / 回复」
    renderMessages(true);
    return;
  }
  if (cnt) cnt.textContent = `${items.length} 条回复`;
  const when = block.querySelector('.when');
  if (when) when.textContent = `最近 ${relTime(lastMsg.createdAt)}`;
}

function expandBlock(block, rootId) {
  block.classList.remove('collapsed');
  const toggle = block.querySelector('.block-toggle');
  if (toggle) toggle.setAttribute('aria-expanded', 'true');
  if (rootId) rememberCollapsed(rootId, false);
}

function listHtml(list) {
  const { roots, replies } = splitBlocks(list);
  let out = '';
  let lastDay = '';
  for (const m of roots) {
    const day = dayLabel(m.createdAt);
    if (day !== lastDay) {
      out += `<div class="day"><span>${day}</span></div>`;
      lastDay = day;
    }
    const under = replies.get(m.id) ?? [];
    const openHere = state.composerRoot === m.id;
    const hasFresh = state.unreadFrom > 0 && under.some((r) => r.id > state.unreadFrom);
    out += msgHtml(m) + (under.length || openHere ? blockHtml(m, under, { forceOpen: hasFresh }) : '');
  }
  return out;
}

function replyHtml(m, { fresh = false } = {}) {
  const deleted = !!m.deletedAt;
  const who = m.user?.displayName ?? '（已注销）';
  const own = m.user?.id === state.user?.id;
  const editing = state.editing === m.id;

  const lines = bodyLines(m.body);
  const quiet = !deleted && !editing && !m.replyCount && Date.now() - m.createdAt > (state.site?.quietHours ?? 24) * 3600_000 && lines > QUIET_LINES;
  const folded = quiet && !state.expanded.has(m.id);
  let body;
  if (deleted) body = `<div class="msg-body deleted">这条消息已删除</div>`;
  else if (editing) body = editorHtml(m);
  else body = `<div class="msg-body${folded ? ' is-quiet' : ''}">${m.html || ''}</div>`;

  const canEdit = own && !deleted;
  return `<article class="msg sub${fresh ? ' fresh' : ''}" data-msg="${m.id}">
    ${avatarHtml(m.user ?? who)}
    <div class="msg-main">
      <div class="msg-head">
        <span class="who" data-user="${m.user?.id ?? ''}">${esc(who)}</span>
        <time class="time" datetime="${new Date(m.createdAt).toISOString()}">${shortTime(m.createdAt)}</time>
        ${m.editedAt ? '<span class="edited">已编辑</span>' : ''}
        ${m.via && !deleted ? `<span class="tag via-tag" title="${esc(viaInfo(m.via)?.full ?? '')}">${esc(viaInfo(m.via)?.short ?? 'agent')}</span>` : ''}
        ${m.reads ? `<span class="reads" title="${m.reads} 人读过">${EYE_ICON}${m.reads}</span>` : ''}
        ${canEdit ? `<span class="msg-tools">
          <button type="button" data-act="edit" data-id="${m.id}">编辑</button>
          <button type="button" data-act="del" data-id="${m.id}" class="danger">删除</button>
        </span>` : ''}
      </div>
      ${body}
      ${folded ? quietToggle(m.id, lines) : ''}
      ${deleted ? '' : attsHtml(m)}
    </div>
  </article>`;
}

function renderMessages(keepScroll = true) {
  if (!state.topic) return;
  const scroller = els.messages;
  const top = scroller.scrollTop;
  const more = state.hasMore ? `<button class="load-more" type="button" data-act="more">载入更早的消息</button>` : '';
  scroller.innerHTML =
    more +
    (state.messages.length
      ? listHtml(state.messages)
      : `<div class="chat-empty"><div>这个话题还没有消息。<br>在下面写第一句。</div></div>`);
  hydrateMath(scroller);
  paintMentions(scroller);
  autogrowAllEditors(scroller);
  renderTopicLinks();
  if (keepScroll) scroller.scrollTop = top;
}

// 安静的帖子：没人回复、超过 24 小时、正文超过 3 行，就折起来
const QUIET_LINES = 3;

function bodyLines(text) {
  let n = 0;
  for (const raw of String(text ?? '').split('\n')) n += Math.max(1, Math.ceil([...raw].length / 60));
  return n;
}

function quietRest(lines) {
  return Math.min(99, Math.max(1, Math.round((1 - QUIET_LINES / Math.max(lines, QUIET_LINES + 1)) * 100)));
}

function quietToggle(id, lines) {
  return `<button type="button" class="quiet-expand" data-act="expand" data-id="${id}">展开 · 还有 ${quietRest(lines)}%</button>`;
}

// 话题底部的「引用 / 被引用」
function renderTopicLinks() {
  const links = state.topic?.links;
  const box = els.messages.querySelector('.topic-links');
  if (!links || (!links.outbound?.length && !links.backlinks?.length)) {
    box?.remove();
    return;
  }
  const row = (x) => `<a class="tl-item" href="#/c/${x.channel_id ?? x.channelId}/t/${x.id}">
      <span class="tl-title">${esc(x.title)}</span>
      <span class="tl-ch">#${esc(x.channel_name ?? x.channelName ?? '')}</span>
    </a>`;
  const html = `<section class="topic-links">
    ${links.outbound?.length ? `<div class="tl-group"><div class="tl-head">本话题引用了</div>${links.outbound.map(row).join('')}</div>` : ''}
    ${links.backlinks?.length ? `<div class="tl-group"><div class="tl-head">被引用</div>${links.backlinks.map(row).join('')}</div>` : ''}
  </section>`;
  if (box) box.outerHTML = html;
  else els.messages.insertAdjacentHTML('beforeend', html);
}

function msgHtml(m) {
  const deleted = !!m.deletedAt;
  const who = m.user?.displayName ?? '（已注销）';
  const own = m.user?.id === state.user?.id;
  const editing = state.editing === m.id;

  const lines = bodyLines(m.body);
  const quiet = !deleted && !editing && !m.replyCount && Date.now() - m.createdAt > (state.site?.quietHours ?? 24) * 3600_000 && lines > QUIET_LINES;
  const folded = quiet && !state.expanded.has(m.id);
  let body;
  if (deleted) body = `<div class="msg-body deleted">这条消息已删除</div>`;
  else if (editing) body = editorHtml(m);
  else body = `<div class="msg-body${folded ? ' is-quiet' : ''}">${m.html || ''}</div>`;

  // 操作放在名字/时间后面，就在正文起始处，不用跑到行尾
  const tools = deleted
    ? ''
    : `<span class="msg-tools">
         <button type="button" data-act="reply" data-id="${m.id}">回复</button>
         ${own ? `<button type="button" data-act="edit" data-id="${m.id}">编辑</button>
                  <button type="button" data-act="del" data-id="${m.id}" class="danger">删除</button>` : ''}
       </span>`;

  return `<article class="msg" data-msg="${m.id}">
    ${avatarHtml(m.user ?? who)}
    <div class="msg-main">
      <div class="msg-head">
        <span class="who" data-user="${m.user?.id ?? ''}">${esc(who)}</span>
        <time class="time" datetime="${new Date(m.createdAt).toISOString()}">${shortTime(m.createdAt)}</time>
        ${m.editedAt ? '<span class="edited">已编辑</span>' : ''}
        ${m.via && !deleted ? `<span class="tag via-tag" title="${esc(viaInfo(m.via)?.full ?? '')}">${esc(viaInfo(m.via)?.short ?? 'agent')}</span>` : ''}
        ${m.reads ? `<span class="reads" title="${m.reads} 人读过">${EYE_ICON}${m.reads}</span>` : ''}
        ${tools}
      </div>
      ${m.replyTo && !deleted ? quoteHtml(m.replyTo) : ''}
      ${body}
      ${folded ? quietToggle(m.id, lines) : ''}
      ${deleted ? '' : attsHtml(m)}
    </div>
  </article>`;
}

function quoteHtml(replyTo) {
  return `<div class="quote" data-goto="${replyTo.id}" role="button" tabindex="0">
    <span class="quote-who">${esc(replyTo.displayName)}</span>
    <span class="quote-text">${esc(replyTo.excerpt || '…')}</span>
  </div>`;
}

function attsHtml(m) {
  const files = m.files ?? [];
  if (!files.length) return '';
  const imgs = files.filter((f) => isImage(f.mime));
  const rest = files.filter((f) => !isImage(f.mime));
  const chip = (f) => {
    const inlinePdf = f.mime === 'application/pdf';
    const href = `/api/files/${f.id}${inlinePdf ? '?inline=1' : ''}`;
    const extra = inlinePdf ? ' target="_blank" rel="noopener"' : ` download="${esc(f.name)}"`;
    return `<a class="att" href="${href}"${extra} title="${esc(f.name)}">
      <span class="att-icon">${esc(extOf(f.name))}</span>
      <span class="att-meta">
        <span class="att-name">${esc(f.name)}</span>
        <span class="att-size">${fmtSize(f.size)}</span>
      </span></a>`;
  };
  return `<div class="atts">
    ${imgs
      .map(
        (f) => `<a class="att-img" href="/api/files/${f.id}?inline=1" target="_blank" rel="noopener">
          <img src="/api/files/${f.id}?inline=1" alt="${esc(f.name)}" loading="lazy"></a>`,
      )
      .join('')}
    ${rest.map(chip).join('')}
  </div>`;
}

function editorHtml(m) {
  return `<form class="editor" data-edit-form="${m.id}">
    <textarea name="body" rows="3">${esc(m.body)}</textarea>
    <div class="editor-actions">
      <button type="button" class="btn ghost small" data-act="cancel-edit">取消</button>
      <button type="submit" class="btn primary small">保存</button>
    </div>
  </form>`;
}

function appendMessage(m) {
  const nearBottom = isNearBottom();
  // 空话题的「还没有消息」占位要先撤掉，否则第一条消息会挂在它下面
  els.messages.querySelector('.chat-empty')?.remove();
  state.messages.push(m);
  const mine = m.user?.id === state.user?.id;
  const parentId = m.replyTo?.id;

  if (parentId) {
    const root = topLevelOf(m);
    if (root.id !== m.id) {
      const rootEl = els.messages.querySelector(`[data-msg="${root.id}"]`);
      const block = els.messages.querySelector(`[data-block="${root.id}"]`);

      if (block) {
        if (!block.querySelector(`[data-msg="${m.id}"]`)) {
          const body = block.querySelector('.block-body');
          const composer = body.querySelector('.block-composer');
          if (composer) composer.insertAdjacentHTML('beforebegin', replyHtml(m));
          else body.insertAdjacentHTML('beforeend', replyHtml(m));
          hydrateMath(block.querySelector(`[data-msg="${m.id}"]`));
          if (mine) {
            expandBlock(block, root.id);
          } else if (block.classList.contains('collapsed')) {
            // 收起的块里来了新回复：头部留个点，展开时清掉
            block.classList.add('has-new');
          }
          updateBlockFoot(block, m);
        }
        if (nearBottom) scrollToBottom(false);
        return;
      }

      if (rootEl) {
        rootEl.insertAdjacentHTML('afterend', blockHtml(root, [m], { forceOpen: mine }));
        const created = rootEl.nextElementSibling;
        hydrateMath(created);
        if (mine) rememberCollapsed(root.id, false);
        if (nearBottom) scrollToBottom(false);
        return;
      }
    }
  }
  appendTop(m, nearBottom);
  paintMentions(els.messages);
}

function previousTop(m) {
  let prev = null;
  for (const x of state.messages) {
    if (x.id === m.id) break;
    if (!x.replyTo?.id) prev = x;
  }
  return prev;
}

function appendTop(m, nearBottom) {
  const prev = previousTop(m);
  let html = msgHtml(m);
  if (!prev || dayLabel(prev.createdAt) !== dayLabel(m.createdAt)) {
    html = `<div class="day"><span>${dayLabel(m.createdAt)}</span></div>` + html;
  }
  els.messages.insertAdjacentHTML('beforeend', html);
  const node = els.messages.querySelector(`[data-msg="${m.id}"]`);
  if (node) hydrateMath(node);
  if (nearBottom) scrollToBottom(false);
}

function replaceMessage(m) {
  const i = state.messages.findIndex((x) => x.id === m.id);
  if (i < 0) return;
  state.messages[i] = m;
  const el = els.messages.querySelector(`[data-msg="${m.id}"]`);
  if (!el) return;
  if (el.classList.contains('sub')) {
    el.outerHTML = replyHtml(m);
  } else {
    el.outerHTML = msgHtml(m);
  }
  const node = els.messages.querySelector(`[data-msg="${m.id}"]`);
  if (node) hydrateMath(node);
}

async function refreshMessage(id) {
  try {
    const data = await api('GET', `/api/messages/${id}`);
    replaceMessage(data.message);
  } catch {
    /* 消息可能刚被删掉 */
  }
}

function isNearBottom() {
  const el = els.messages;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
}

function scrollToBottom(force) {
  const el = els.messages;
  if (force || isNearBottom()) el.scrollTop = el.scrollHeight;
}

function flashMessage(id) {
  const el = els.messages.querySelector(`[data-msg="${id}"]`);
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
}

// ------------------------------------------------------------ 消息操作

els.messages.addEventListener('click', (e) => {
  if (e.target.closest('[data-act="new-channel"]')) return openNewChannel();

  const loadMoreBtn = e.target.closest('[data-act="more"]');
  if (loadMoreBtn) return loadMore();

  const quote = e.target.closest('.quote');
  if (quote) return flashMessage(Number(quote.dataset.goto));

  const who = e.target.closest('[data-user]');
  if (who && who.dataset.user) {
    e.preventDefault();
    return openProfile(Number(who.dataset.user));
  }

  const pic = e.target.closest('.att-img');
  if (pic && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
    e.preventDefault();
    return openLightbox(pic.getAttribute('href'), pic.querySelector('img')?.alt);
  }

  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const id = Number(btn.dataset.id);
  switch (btn.dataset.act) {
    case 'reply':
    case 'reply-root':
      return openComposer(id);
    case 'composer-cancel':
      return closeComposer();
    case 'composer-send':
      return sendFromComposer();
    case 'toggle-replies': {
      const block = btn.closest('.block');
      if (!block) return;
      const rootId = Number(btn.dataset.root);
      const nowCollapsed = block.classList.toggle('collapsed');
      btn.setAttribute('aria-expanded', String(!nowCollapsed));
      rememberCollapsed(rootId, nowCollapsed);
      if (!nowCollapsed) block.classList.remove('has-new');
      return;
    }
    case 'edit':
      if (isReadOnly()) return toast('已归档，只读');
      state.editing = id;
      return renderMessages();
    case 'expand':
      state.expanded.add(id);
      return renderMessages();
    case 'cancel-edit':
      state.editing = null;
      return renderMessages();
    case 'del':
      return deleteMessage(id);
  }
});

els.messages.addEventListener('input', (e) => {
  const ed = e.target.closest('.editor textarea');
  if (ed) return autogrowEditor(ed);
  const ta = e.target.closest('[data-composer-input]');
  if (!ta) return;
  state.composerDraft = ta.value;
  autogrowBox(ta);
  refreshMentionMenu(ta);
  refreshLinkMenu(ta).catch(() => {});
});

els.messages.addEventListener('keydown', (e) => {
  const ta = e.target.closest('[data-composer-input]');
  if (!ta) return;
  if (linkKeydown(e)) return;
  if (mentionKeydown(e)) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeComposer();
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    sendFromComposer();
  }
});

function addInlineFiles(list) {
  const max = state.maxUploadMb * 1024 * 1024;
  for (const f of list) {
    if (f.size > max) {
      toast(`「${f.name}」超过 ${state.maxUploadMb} MB`);
      continue;
    }
    if (!f.size) {
      toast(`「${f.name}」是空文件`);
      continue;
    }
    if (state.inlineFiles.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified)) continue;
    state.inlineFiles.push(f);
  }
  const box = els.messages.querySelector('.block-composer');
  if (box) box.querySelector('.composer-files').innerHTML = fileChips(state.inlineFiles, 'del-inline');
}

els.messages.addEventListener('change', (e) => {
  const input = e.target.closest('[data-composer-files]');
  if (!input || !input.files?.length) return;
  addInlineFiles(input.files);
  input.value = '';
});

// 回复框：粘贴截图 / 文件
els.messages.addEventListener('paste', (e) => {
  const ta = e.target.closest('[data-composer-input]');
  if (!ta) return;
  const items = [...(e.clipboardData?.items ?? [])];
  const files = items.filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  if (!files.length) return;
  e.preventDefault();
  addInlineFiles(files);
});

// 回复框：拖入文件
els.messages.addEventListener('dragover', (e) => {
  const box = e.target.closest('.block-composer');
  if (!box) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  box.classList.add('dragging');
});
els.messages.addEventListener('dragleave', (e) => {
  const box = e.target.closest('.block-composer');
  if (box && !box.contains(e.relatedTarget)) box.classList.remove('dragging');
});
els.messages.addEventListener('drop', (e) => {
  const box = e.target.closest('.block-composer');
  if (!box) return;
  e.preventDefault();
  box.classList.remove('dragging');
  addInlineFiles(e.dataTransfer?.files ?? []);
});

els.messages.addEventListener('click', (e) => {
  const del = e.target.closest('[data-del-inline]');
  if (!del) return;
  state.inlineFiles.splice(Number(del.dataset.delInline), 1);
  const box = del.closest('.block-composer');
  if (box) box.querySelector('.composer-files').innerHTML = fileChips(state.inlineFiles, 'del-inline');
});

els.messages.addEventListener('submit', async (e) => {
  const form = e.target.closest('[data-edit-form]');
  if (!form) return;
  e.preventDefault();
  if (isReadOnly()) return toast('已归档，只读');
  const id = Number(form.dataset.editForm);
  const body = form.querySelector('textarea').value.trim();
  if (!body) return toast('消息不能为空');
  try {
    const data = await api('PATCH', `/api/messages/${id}`, { body });
    state.editing = null;
    replaceMessage(data.message);
  } catch (err) {
    toast(err.message);
  }
});

async function deleteMessage(id) {
  if (isReadOnly()) return toast('已归档，只读');
  if (!confirm('删除这条消息？')) return;
  try {
    await api('DELETE', `/api/messages/${id}`);
    await refreshMessage(id);
  } catch (err) {
    toast(err.message);
  }
}

// 在某个对话块里就地回复：输入框长在块里，不用跑到页面最下面
function openComposer(rootId) {
  if (isReadOnly()) return toast('已归档，只读');
  const root = state.messages.find((m) => m.id === rootId);
  if (!root) return;
  if (state.composerRoot === rootId) {
    els.messages.querySelector('[data-composer-input]')?.focus();
    return;
  }
  state.composerRoot = rootId;
  state.composerDraft = '';
  state.inlineFiles = [];
  state.editing = null;
  renderMessages(true);
  requestAnimationFrame(() => {
    const box = els.messages.querySelector(`[data-composer="${rootId}"]`);
    if (!box) return;
    box.scrollIntoView({ block: 'nearest' });
    box.querySelector('textarea')?.focus();
  });
}

function closeComposer() {
  state.composerRoot = null;
  state.composerDraft = '';
  state.inlineFiles = [];
  renderMessages(true);
}

function autogrowBox(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, Math.round(window.innerHeight * 0.4)) + 'px';
}

// 消息编辑框：进来就能看到全文，最多占屏幕 60%
function autogrowEditor(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight + 2, Math.round(window.innerHeight * 0.6)) + 'px';
}

function autogrowAllEditors(root = els.messages) {
  root.querySelectorAll('.editor textarea').forEach(autogrowEditor);
}

els.chatHead.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  if (btn.dataset.act === 'back') {
    location.hash = `#/c/${state.channelId}`;
    return;
  }
  if (btn.dataset.act === 'topic-settings') return openTopicSettings();
});

async function loadMore() {
  if (!state.hasMore || !state.messages.length) return;
  const first = state.messages[0].id;
  try {
    const data = await api('GET', `/api/topics/${state.topicId}?before=${first}`);
    const scroller = els.messages;
    const prevHeight = scroller.scrollHeight;
    const prevTop = scroller.scrollTop;
    state.messages = [...data.messages, ...state.messages];
    state.hasMore = data.hasMore;
    renderMessages(false);
    scroller.scrollTop = scroller.scrollHeight - prevHeight + prevTop;
  } catch (err) {
    toast(err.message);
  }
}

// ------------------------------------------------------------ 发送

els.input.addEventListener('keydown', (e) => {
  if (linkKeydown(e)) return;
  if (mentionKeydown(e)) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    sendMessage();
  }
  if (e.key === 'Escape' && state.composerRoot) closeComposer();
});

// 输入框高度：默认三行，可以拖把手放大，拖过的高度记在本机
const COMPOSER_MIN = 76;
const composerKey = () => 'wetalk.composer.h';

// 输入框草稿：按 用户 + 话题 存在本机，切话题或刷新后还在
const draftKey = (topicId) => `wetalk.draft.${state.user?.id ?? 'anon'}.${topicId}`;
let draftTimer = 0;

function saveDraftSoon() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    if (!state.topicId) return;
    const value = els.input.value;
    try {
      if (value.trim()) localStorage.setItem(draftKey(state.topicId), value);
      else localStorage.removeItem(draftKey(state.topicId));
    } catch {
      /* 存不下就算了 */
    }
  }, 400);
}

function loadDraft(topicId) {
  try {
    return localStorage.getItem(draftKey(topicId)) ?? '';
  } catch {
    return '';
  }
}

function clearDraft(topicId) {
  try {
    localStorage.removeItem(draftKey(topicId));
  } catch {
    /* ignore */
  }
}

function loadComposerHeight() {
  const saved = Number(localStorage.getItem(composerKey()));
  state.composerHeight = Number.isFinite(saved) && saved >= COMPOSER_MIN ? saved : COMPOSER_MIN;
  applyComposerHeight();
}

function applyComposerHeight() {
  els.input.style.height = state.composerHeight + 'px';
}

function resizeInput() {
  // 内容多就自动长高，但不会低于用户拖出来的高度。
  // 先把高度归零再读 scrollHeight，否则清空内容时它永远等于当前高度、缩不回去。
  const max = Math.round(window.innerHeight * 0.6);
  els.input.style.height = '0px';
  const need = els.input.scrollHeight;
  els.input.style.height = Math.max(state.composerHeight, Math.min(need, max)) + 'px';
}

els.composerResize.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  const startY = e.clientY;
  const startH = state.composerHeight;
  els.composerResize.setPointerCapture(e.pointerId);
  els.composerResize.classList.add('active');

  const move = (ev) => {
    const max = Math.round(window.innerHeight * 0.6);
    state.composerHeight = Math.min(Math.max(startH - (ev.clientY - startY), COMPOSER_MIN), max);
    els.input.style.height = state.composerHeight + 'px';
  };
  const up = () => {
    els.composerResize.classList.remove('active');
    els.composerResize.removeEventListener('pointermove', move);
    els.composerResize.removeEventListener('pointerup', up);
    try {
      localStorage.setItem(composerKey(), String(state.composerHeight));
    } catch {
      /* 隐私模式写不进去就算了 */
    }
  };
  els.composerResize.addEventListener('pointermove', move);
  els.composerResize.addEventListener('pointerup', up);
});

els.composer.addEventListener('submit', (e) => {
  e.preventDefault();
  sendMessage();
});

els.input.addEventListener('input', resizeInput);
els.input.addEventListener('input', saveDraftSoon);
els.input.addEventListener('input', () => refreshMentionMenu(els.input));
els.input.addEventListener('input', () => refreshLinkMenu(els.input).catch(() => {}));
els.input.addEventListener('blur', () => setTimeout(closeMentionMenu, 120));
els.input.setAttribute('rows', '1');

// 粘贴截图 / 拖入文件
els.input.addEventListener('paste', (e) => {
  const items = [...(e.clipboardData?.items ?? [])];
  const files = items.filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  if (files.length) {
    e.preventDefault();
    addFiles(files);
  }
});

const dropZone = els.composerWrap;
for (const type of ['dragenter', 'dragover']) {
  dropZone.addEventListener(type, (e) => {
    e.preventDefault();
    els.composer.classList.add('dragging');
  });
}
dropZone.addEventListener('dragleave', (e) => {
  if (!dropZone.contains(e.relatedTarget)) els.composer.classList.remove('dragging');
});
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  els.composer.classList.remove('dragging');
  addFiles(e.dataTransfer?.files ?? []);
});

els.fileInput.addEventListener('change', () => {
  addFiles(els.fileInput.files);
  els.fileInput.value = '';
});

function addFiles(list) {
  const max = state.maxUploadMb * 1024 * 1024;
  for (const f of list) {
    if (f.size > max) {
      toast(`「${f.name}」超过 ${state.maxUploadMb} MB`);
      continue;
    }
    if (!f.size) {
      toast(`「${f.name}」是空文件`);
      continue;
    }
    state.pending.push(f);
  }
  renderPending();
}

function renderPending() {
  els.pending.classList.toggle('hidden', !state.pending.length);
  els.pending.innerHTML = state.pending
    .map(
      (f, i) => `<span class="chip">
        <span>${esc(f.name)}</span><span class="muted">${fmtSize(f.size)}</span>
        <button type="button" data-del-pending="${i}" aria-label="移除">×</button>
      </span>`,
    )
    .join('');
}

els.pending.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-del-pending]');
  if (!btn) return;
  state.pending.splice(Number(btn.dataset.delPending), 1);
  renderPending();
});

async function sendMessage() {
  if (state.sending || !state.topicId) return;
  const body = els.input.value.trim();
  const files = state.pending.slice();
  if (!body && !files.length) return;

  state.sending = true;
  els.send.disabled = true;
  try {
    const data = await api('POST', `/api/topics/${state.topicId}/messages`, { body });
    els.input.value = '';
    clearDraft(state.topicId);
    resizeInput();
    state.pending = [];
    renderPending();
    // SSE 可能比这个响应先到；只在真的新增时追加并计数，避免重复
    if (!state.messages.some((m) => m.id === data.message.id)) {
      appendMessage(data.message);
      bumpTopic(data.message);
    }
    markTopicSeen();
    scrollToBottom(true);
    await uploadFiles(data.message.id, files);
  } catch (err) {
    toast(err.message);
  } finally {
    state.sending = false;
    els.send.disabled = false;
    els.input.focus();
  }
}

async function uploadFiles(messageId, files) {
  for (const f of files) {
    try {
      const res = await fetch(`/api/messages/${messageId}/files?name=${encodeURIComponent(f.name)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': f.type || 'application/octet-stream' },
        body: f,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || '上传失败');
      }
    } catch (err) {
      toast(`「${f.name}」上传失败：${err.message}`);
    }
  }
  if (files.length) await refreshMessage(messageId);
}

// 块内输入框发出去：关掉输入框 → 新回复进块 → 滚到它
async function sendFromComposer() {
  const rootId = state.composerRoot;
  if (!rootId || state.sending || !state.topicId) return;
  const body = state.composerDraft.trim();
  const files = state.inlineFiles.slice();
  if (!body && !files.length) return;

  state.sending = true;
  try {
    const data = await api('POST', `/api/topics/${state.topicId}/messages`, { body, reply_to: rootId });
    const message = data.message;
    state.composerRoot = null;
    state.composerDraft = '';
    state.inlineFiles = [];

    const box = els.messages.querySelector(`[data-composer="${rootId}"]`);
    if (box) {
      const block = box.closest('.block');
      box.remove();
      if (block && !block.querySelector('.msg.sub')) block.remove();
    }
    if (!state.messages.some((m) => m.id === message.id)) {
      appendMessage(message);
      bumpTopic(message);
    }
    markTopicSeen();
    requestAnimationFrame(() => flashMessage(message.id));
    await uploadFiles(message.id, files);
  } catch (err) {
    toast(err.message);
  } finally {
    state.sending = false;
  }
}

function bumpTopic(message) {
  if (state.topic && state.topic.id === message.topicId) {
    state.topic.postCount += 1;
    refreshChatMeta();
  }
  const t = state.topics.find((x) => x.id === message.topicId);
  if (!t) return;
  t.lastPostAt = message.createdAt;
  t.lastMessageId = message.id;
  t.postCount += 1;
  t.preview = plainPreview(message.body);
  state.topics.sort((a, b) => b.lastPostAt - a.lastPostAt || b.id - a.id);
  renderTopics();
}

// ------------------------------------------------------------ 实时

function connectSSE() {
  if (state.es) state.es.close();
  const es = new EventSource('/api/events');
  state.es = es;
  es.onopen = () => {
    if (state.wasDown) syncNow();
    state.wasDown = false;
  };
  es.onerror = () => {
    state.wasDown = true;
  };
  es.onmessage = (ev) => {
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleEvent(data);
  };
}

async function syncNow() {
  try {
    await loadTopics();
    if (state.topicId) await openTopic(state.topicId, routeToken, true);
  } catch {
    /* 网络仍不稳，下次再说 */
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.user) syncNow();
});

// ------------------------------------------------------------ [[ 话题选择器
const linkUi = { el: null, st: null, items: [], index: 0, box: null, timer: null, seq: 0 };

function linkToken(el) {
  const pos = el.selectionStart ?? 0;
  const before = el.value.slice(0, pos);
  const m = /\[\[([^\[\]]{0,60})$/.exec(before);
  if (!m) return null;
  return { query: m[1].trim(), start: pos - m[0].length, end: pos };
}

function closeLinkMenu() {
  clearTimeout(linkUi.timer);
  linkUi.box?.remove();
  linkUi.box = null;
  linkUi.el = null;
  linkUi.st = null;
  linkUi.items = [];
  linkUi.index = 0;
}

async function refreshLinkMenu(el) {
  const st = linkToken(el);
  if (!st) return closeLinkMenu();
  closeMentionMenu();
  const seq = ++linkUi.seq;

  // 本频道的话题立刻显示，跨频道的等服务器返回
  const local = (state.topics ?? [])
    .filter((t) => t.id !== state.topicId)
    .filter((t) => !st.query || t.title.toLowerCase().includes(st.query.toLowerCase()))
    .slice(0, 10)
    .map((t) => ({ id: t.id, title: t.title, channel_name: state.channel?.name ?? '' }));
  // 本地没有匹配时先给个占位，别让列表瞬间消失
  renderLinkMenu(el, st, local, st.query ? '搜索中…' : '输入标题搜索别的话题');

  clearTimeout(linkUi.timer);
  linkUi.timer = setTimeout(async () => {
    try {
      const data = await api('GET', `/api/topics?limit=20&q=${encodeURIComponent(st.query)}`);
      if (seq !== linkUi.seq) return;
      const seen = new Set();
      const merged = [...(data.topics ?? []).filter((t) => t.id !== state.topicId), ...local].filter((t) =>
        seen.has(t.id) ? false : (seen.add(t.id), true),
      );
      renderLinkMenu(el, st, merged.slice(0, 12), st.query ? '没有匹配的话题' : '');
    } catch {
      /* 搜索失败就只留本频道的 */
    }
  }, 150);
}

function renderLinkMenu(el, st, items, note = '') {
  linkUi.el = el;
  linkUi.st = st;
  linkUi.items = items;
  if (linkUi.index >= items.length) linkUi.index = 0;
  if (!items.length && !note) return closeLinkMenu();

  if (!linkUi.box) {
    const box = document.createElement('div');
    box.className = 'mention-menu';
    document.body.appendChild(box);
    linkUi.box = box;
  }
  const box = linkUi.box;
  box.innerHTML = items.length
    ? items
        .map(
          (t, i) => `<button type="button" class="mention-item${i === linkUi.index ? ' on' : ''}" data-i="${i}">
            <span>${esc(t.title)}</span><span class="un">#${esc(t.channel_name ?? '')}</span></button>`,
        )
        .join('')
    : `<div class="mention-empty">${esc(note)}</div>`;
  const r = el.getBoundingClientRect();
  box.style.left = `${Math.max(12, r.left)}px`;
  box.style.bottom = `${Math.max(12, window.innerHeight - r.top + 6)}px`;
  box.style.minWidth = `${Math.min(Math.max(260, r.width * 0.55), 420)}px`;
  box.querySelectorAll('.mention-item').forEach((b) => {
    b.addEventListener('mousedown', (e) => {
      e.preventDefault();
      applyLink(Number(b.dataset.i));
    });
  });
}

function applyLink(i) {
  const { el, st, items } = linkUi;
  const t = items[i];
  if (!el || !st || !t) return;
  const value = el.value;
  const title = String(t.title ?? '').replace(/[\]|:]/g, '').trim();
  const shown = [...title].length > 24 ? [...title].slice(0, 24).join('') + '…' : title;
  const insert = `[[#${t.id} : ${shown}]] `;
  el.value = value.slice(0, st.start) + insert + value.slice(st.end);
  const caret = st.start + insert.length;
  el.setSelectionRange(caret, caret);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  closeLinkMenu();
  el.focus();
}

function linkKeydown(e) {
  if (!linkUi.box || !linkUi.items.length) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const n = linkUi.items.length;
    linkUi.index = (linkUi.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
    linkUi.box.querySelectorAll('.mention-item').forEach((b, i) => b.classList.toggle('on', i === linkUi.index));
    linkUi.box.querySelectorAll('.mention-item')[linkUi.index]?.scrollIntoView({ block: 'nearest' });
    return true;
  }
  if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    applyLink(linkUi.index);
    return true;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    closeLinkMenu();
    return true;
  }
  return false;
}

// ------------------------------------------------------------ @ 补全
const mentionUi = { el: null, st: null, items: [], index: 0, box: null };

function mentionToken(el) {
  const pos = el.selectionStart ?? 0;
  const before = el.value.slice(0, pos);
  const m = /@([a-zA-Z0-9_.-]{0,32})$/.exec(before);
  if (!m) return null;
  const start = pos - m[0].length;
  if (start > 0 && !/\s/.test(before[start - 1])) return null;
  return { query: m[1].toLowerCase(), start, end: pos };
}

function closeMentionMenu() {
  mentionUi.box?.remove();
  mentionUi.box = null;
  mentionUi.el = null;
  mentionUi.st = null;
  mentionUi.items = [];
  mentionUi.index = 0;
}

function refreshMentionMenu(el) {
  const st = mentionToken(el);
  if (!st) return closeMentionMenu();
  const items = state.members
    .filter((u) => u.id !== state.user?.id)
    .filter(
      (u) =>
        !st.query ||
        u.username.toLowerCase().startsWith(st.query) ||
        (u.displayName ?? '').toLowerCase().includes(st.query),
    )
    .slice(0, 60);
  if (!items.length) return closeMentionMenu();

  mentionUi.el = el;
  mentionUi.st = st;
  mentionUi.items = items;
  mentionUi.index = 0;

  if (!mentionUi.box) {
    const box = document.createElement('div');
    box.className = 'mention-menu';
    document.body.appendChild(box);
    mentionUi.box = box;
  }
  const box = mentionUi.box;
  box.innerHTML = items
    .map(
      (u, i) => `<button type="button" class="mention-item${i === 0 ? ' on' : ''}" data-i="${i}">
        <span>${esc(u.displayName)}</span><span class="un">@${esc(u.username)}</span></button>`,
    )
    .join('');
  const r = el.getBoundingClientRect();
  box.style.left = `${Math.max(12, r.left)}px`;
  box.style.bottom = `${Math.max(12, window.innerHeight - r.top + 6)}px`;
  box.style.minWidth = `${Math.min(Math.max(220, r.width * 0.5), 340)}px`;
  box.querySelectorAll('.mention-item').forEach((b) => {
    b.addEventListener('mousedown', (e) => {
      e.preventDefault();
      applyMention(Number(b.dataset.i));
    });
  });
}

function applyMention(i) {
  const { el, st, items } = mentionUi;
  const user = items[i];
  if (!el || !st || !user) return;
  const value = el.value;
  const insert = `@${user.username === 'ai' ? user.displayName : user.username} `;
  el.value = value.slice(0, st.start) + insert + value.slice(st.end);
  const caret = st.start + insert.length;
  el.setSelectionRange(caret, caret);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  closeMentionMenu();
  el.focus();
}

// 返回 true 表示这次按键被补全菜单吃掉了
function mentionKeydown(e) {
  if (!mentionUi.box || !mentionUi.items.length) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const n = mentionUi.items.length;
    mentionUi.index = (mentionUi.index + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
    mentionUi.box.querySelectorAll('.mention-item').forEach((b, i) => b.classList.toggle('on', i === mentionUi.index));
    mentionUi.box.querySelectorAll('.mention-item')[mentionUi.index]?.scrollIntoView({ block: 'nearest' });
    return true;
  }
  if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault();
    applyMention(mentionUi.index);
    return true;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    closeMentionMenu();
    return true;
  }
  return false;
}

// 有人 @ 我：右下角弹一张小卡片，点「去看看」跳到那条消息
function showMentionPopup(d) {
  const m = d.message;
  const who = m.user?.displayName ?? '有人';
  const ch = state.channels.find((c) => c.id === d.channelId);
  const chName = ch ? `#${ch.name}` : '';
  const excerpt = (m.body ?? '').replace(/\s+/g, ' ').slice(0, 80);
  const box = document.createElement('div');
  box.className = 'mention-pop';
  box.innerHTML = `<div class="mention-pop-head"><span class="mention-dot"></span>${esc(who)} 在 ${esc(chName)} 里 @ 了你</div>
    <p class="mention-pop-body">${esc(excerpt)}</p>
    <div class="mention-pop-actions">
      <button type="button" class="btn primary small" data-act="goto">去看看</button>
      <button type="button" class="btn ghost small" data-act="close">知道了</button>
    </div>`;
  const close = () => box.remove();
  box.querySelector('[data-act="close"]').addEventListener('click', close);
  box.querySelector('[data-act="goto"]').addEventListener('click', () => {
    close();
    location.hash = `#/c/${d.channelId}/t/${d.topicId}`;
    setTimeout(() => flashMessage(m.id), 400);
  });
  document.body.appendChild(box);
  setTimeout(close, 12000);
}

function handleEvent(d) {
  switch (d.type) {
    case 'message': {
      const ch = state.channels.find((c) => c.id === d.channelId);
      if (ch) {
        ch.lastMessageId = Math.max(ch.lastMessageId ?? 0, d.message.id);
        ch.lastPostAt = Math.max(ch.lastPostAt ?? 0, d.message.createdAt ?? 0);
        sortChannels();
      }
      if (d.topicId === state.topicId) {
        if (!state.messages.some((m) => m.id === d.message.id)) {
          appendMessage(d.message);
          bumpTopic(d.message);
          if (document.visibilityState === 'visible') markTopicSeen();
        }
      } else {
        bumpTopic(d.message);
        if (document.visibilityState === 'visible' && d.channelId === state.channelId) {
          // 正在看这个频道的话题列表，也算看见了
        }
      }
      if (d.channelId === state.channelId && ch) {
        state.seen[`c:${ch.id}`] = Math.max(state.seen[`c:${ch.id}`] ?? 0, ch.lastMessageId);
        saveSeen();
      }
      if (d.message.mentions?.some((x) => x.id === state.user?.id) && d.message.user?.id !== state.user?.id) {
        showMentionPopup(d);
      }
      renderRail();
      updateTitle();
      break;
    }
    case 'message-update':
      if (d.topicId === state.topicId) replaceMessage(d.message);
      break;
    case 'message-delete':
      if (d.topicId === state.topicId) {
        refreshMessage(d.messageId);
        if (state.topic) state.topic.postCount = Math.max(0, state.topic.postCount - 1);
        refreshChatMeta();
      }
      break;
    case 'files':
      if (d.topicId === state.topicId) refreshMessage(d.messageId);
      break;
    case 'topics':
      if (d.channelId === state.channelId) loadTopics().catch(() => {});
      break;
    case 'channels':
      refreshState().catch(() => {});
      break;
  }
}

async function refreshState() {
  const s = await api('GET', '/api/state');
  // 站点信息在登录页也要生效（标题、品牌名）
  state.site = s.site ?? state.site;
  applySiteInfo();
  if (!s.user) return showAuth();
  state.user = s.user;
  state.channels = s.channels ?? [];
  state.members = s.members ?? [];
  if (state.user?.isAdmin) {
    try {
      const t = await api('GET', '/api/tags');
      state.tags = t.tags ?? [];
    } catch {
      state.tags = [];
    }
  }
  state.storage = s.storage ?? { files: 0, bytes: 0 };
  if (!state.channels.some((c) => c.id === state.channelId)) {
    const first = state.channels.find((c) => !c.archivedAt) ?? state.channels[0];
    location.hash = `#/c/${first?.id ?? ''}`;
  }
  renderRail();
  renderMe();
}

// ------------------------------------------------------------ 弹窗

function openModal(html) {
  els.modal.innerHTML = `<div class="modal-card">${html}</div>`;
  els.modal.classList.remove('hidden');
}

function closeModal() {
  els.modal.classList.add('hidden');
  els.modal.innerHTML = '';
}

// 图片点开是站内预览，不再跳一个新标签页
function openLightbox(href, alt) {
  const img = els.lightbox.querySelector('img');
  img.src = href;
  img.alt = alt || '';
  els.lightbox.classList.remove('hidden');
}

function closeLightbox() {
  els.lightbox.classList.add('hidden');
  els.lightbox.querySelector('img').src = '';
}

// 浏览器全屏时 Esc 会被浏览器吃掉（用来退出全屏），页面收不到 keydown；
// 这里兜个底：全屏一退出就把预览收起来
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && !els.lightbox.classList.contains('hidden')) closeLightbox();
});

els.lightbox.addEventListener('click', (e) => {
  if (e.target.closest('#lightbox-close') || e.target.tagName === 'IMG' || e.target === els.lightbox || e.target.classList.contains('lightbox-hint')) {
    closeLightbox();
  }
});

els.modal.addEventListener('click', (e) => {
  const who = e.target.closest('[data-user]');
  if (who && who.dataset.user) {
    e.preventDefault();
    openProfile(Number(who.dataset.user));
    return;
  }
  if (e.target === els.modal || e.target.closest('[data-close]')) closeModal();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !els.lightbox.classList.contains('hidden')) {
    e.preventDefault();
    closeLightbox();
    return;
  }
  if (e.key === 'Escape' && !els.modal.classList.contains('hidden')) closeModal();
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (!els.app.classList.contains('hidden')) openSearch();
  }
});

els.addChannel.addEventListener('click', openNewChannel);
els.openSearch.addEventListener('click', openSearch);
els.openMembers.addEventListener('click', openMembers);
els.openSiteSettings?.addEventListener('click', openSiteSettings);

function openNewChannel() {
  closeRail();
  openModal(`<form class="mform">
    <h2>新建频道</h2>
    <label class="field"><span>名称</span><input name="name" maxlength="60" required placeholder="例如：论文讨论"></label>
    <label class="field"><span>说明（可选）</span><input name="description" maxlength="200" placeholder="这个频道聊什么"></label>
    <p class="form-err"></p>
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-close>取消</button>
      <button type="submit" class="btn primary">创建</button>
    </div>
  </form>`);
  const form = els.modal.querySelector('form');
  form.querySelector('input').focus();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    try {
      const { id } = await api('POST', '/api/channels', {
        name: String(f.get('name') ?? '').trim(),
        description: String(f.get('description') ?? '').trim(),
      });
      await refreshState();
      closeModal();
      location.hash = `#/c/${id}`;
    } catch (err) {
      form.querySelector('.form-err').textContent = err.message;
    }
  });
}

// 一页搞定：取名 + 选权限 → 创建 → 拿到配置段；下面列出现有的 token 可撤销
async function openTokenPanel() {
  openModal(`<div class="token-mgr">
    <h2>给 agent 用的配置</h2>
    <p class="muted" style="margin:-6px 0 12px">给 agent 或脚本用的钥匙，权限和你的账号一样。token 只在创建时显示一次，复制走之后网页上就看不到了。</p>
    <div id="token-create">
      <div class="token-add">
        <input id="token-label" maxlength="40" placeholder="名字（可不填，比如 claude-code）" autocomplete="off">
        <label class="token-write"><input type="checkbox" id="token-write"> 允许发消息</label>
        <button type="button" class="btn primary small" data-act="create-token">创建</button>
      </div>
      <p class="form-err" id="token-err"></p>
    </div>
    <div class="token-new hidden" id="token-new"></div>
    <p class="token-list-title">已有的 token</p>
    <ul class="token-list" id="token-list"><li class="muted">载入中…</li></ul>
    <div class="modal-actions"><button type="button" class="btn ghost" data-close>关闭</button></div>
  </div>`);

  const err = els.modal.querySelector('#token-err');
  const list = els.modal.querySelector('#token-list');
  let lastCreatedId = null;

  const load = async () => {
    try {
      const data = await api('GET', '/api/me/tokens');
      if (!list.isConnected) return;
      list.innerHTML = data.tokens.length
        ? data.tokens
            .map(
              (t) => `<li>
                <span class="token-label">${esc(t.label || '未命名')}</span>
                <span class="tag ${t.canWrite ? '' : 'tag-wait'}" title="${t.canWrite ? '可写：能发消息、回帖' : '只读：只能看，不能发'}">${t.canWrite ? '可写' : '只读'}</span>
                <span class="muted">建于 ${fmtWhen(t.createdAt)} · ${t.lastUsedAt ? `用过 ${fmtWhen(t.lastUsedAt)}` : '还没用过'}</span>
                <button type="button" class="link-btn" data-act="del-token" data-id="${t.id}" title="删掉后立刻失效，不能恢复">撤销</button>
              </li>`,
            )
            .join('')
        : '<li class="muted">还没有 token</li>';
    } catch (e) {
      if (list.isConnected) list.innerHTML = `<li class="muted">${esc(e.message)}</li>`;
    }
  };

  els.modal.querySelector('[data-act="create-token"]').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    const label = els.modal.querySelector('#token-label').value.trim();
    const canWrite = els.modal.querySelector('#token-write').checked;
    try {
      const data = await api('POST', '/api/me/tokens', { label, canWrite });
      lastCreatedId = data.id;
      els.modal.querySelector('#token-label').value = '';
      els.modal.querySelector('#token-write').checked = false;
      err.textContent = '';
      renderSnippet(data);
      load();
    } catch (e2) {
      err.textContent = e2.message;
    } finally {
      btn.disabled = false;
    }
  });

  const formBox = els.modal.querySelector('#token-create');
  const newBox = els.modal.querySelector('#token-new');

  const showForm = () => {
    newBox.classList.add('hidden');
    newBox.innerHTML = '';
    lastCreatedId = null;
    formBox.classList.remove('hidden');
    els.modal.querySelector('#token-label').focus();
  };

  const renderSnippet = (data) => {
    const box = newBox;
    formBox.classList.add('hidden');
    box.classList.remove('hidden');
    const origin = location.origin;
    const scope = data.canWrite ? '可写（能发消息）' : '只读（只能看，不能发）';
    const who = data.label ? `「${esc(data.label)}」` : '';
    const snippet = [
      '请帮我配置 WeTalk（我们组的讨论论坛）的 MCP 服务，配好后你就能读写里面的频道和话题。',
      '',
      '1) 下载客户端脚本',
      'mkdir -p ~/.local/bin',
      `curl -fsSL ${origin}/mcp.mjs -o ~/.local/bin/wetalk-mcp.mjs`,
      '',
      '2) 在 MCP 配置里加一个 stdio 服务',
      'command: node',
      'args: ["$HOME/.local/bin/wetalk-mcp.mjs"]（要展开成绝对路径）',
      'env:',
      `  WETALK_URL=${origin}`,
      `  WETALK_TOKEN=${data.token}`,
      `  WETALK_AGENT=${esc(data.label || 'agent')}`,
      '',
      '3) 重启客户端，然后告诉我你看到了哪些 wetalk 工具',
      '应该有：list_channels、list_topics、read_topic、search、post_message、get_file。',
      '',
      `注意：这个 token 权限和我的账号一样（${data.canWrite ? '能读能发' : '只能读，不能发'}），不要外传。`,
    ].join('\n');

    box.innerHTML = `<p class="muted">刚建好${who}：<strong>${scope}</strong>。整段复制给你的 agent：</p>
      <textarea class="token-snippet" readonly rows="14">${esc(snippet)}</textarea>
      <div class="token-copy">
        <button type="button" class="btn primary small" data-act="copy-token" title="连下载命令和配置一起复制">复制整段</button>
        <button type="button" class="btn ghost small" data-act="copy-token-only" title="如果你已经有 mcp.mjs，只想要这串值">只复制 token 值</button>
      </div>
      <p class="token-hint">关掉这个提示就看不到了——它已经在下面的列表里。<button type="button" class="link-btn" data-act="new-token">再建一个</button></p>
      <p class="token-hint">能跑命令的 agent（Claude Code、Codex、DSH、GLM、Kimi…）都适用这段。网页版对话装不了 MCP：可以把话题「导出」成 Markdown 贴给它，再把写好的内容粘回来发。</p>`;
    box.querySelector('[data-act="copy-token"]').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(snippet);
        toast('已复制，去粘给 agent 吧');
      } catch {
        toast('复制失败，手动选中这段文本吧');
      }
    });
    box.querySelector('[data-act="new-token"]').addEventListener('click', showForm);
    box.querySelector('[data-act="copy-token-only"]').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(data.token);
        toast('已复制 token');
      } catch {
        toast('复制失败，手动选中吧');
      }
    });
  };

  list.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act="del-token"]');
    if (!btn) return;
    try {
      await api('DELETE', `/api/me/tokens/${btn.dataset.id}`);
      if (Number(btn.dataset.id) === lastCreatedId) showForm();
      toast('已撤销，用它配好的 agent 会立刻连不上');
      load();
    } catch (e2) {
      err.textContent = e2.message;
    }
  });

  load();
}

function fmtWhen(ts) {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function openBindEmail() {
  openModal(`<form class="mform">
    <h2>绑定登录邮箱</h2>
    <p class="muted" style="margin:-6px 0 14px">绑定后可以用这个邮箱加验证码登录，换设备也不用记用户名。</p>
    <label class="field"><span>邮箱</span><input name="email" type="email" placeholder="name@example.com"></label>
    <div class="field code-row">
      <label class="code-input"><span>验证码</span><input name="code" maxlength="6" inputmode="numeric"></label>
      <button type="button" class="btn ghost" data-act="send-bind">获取验证码</button>
    </div>
    <p class="form-err"></p>
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-close>取消</button>
      <button type="submit" class="btn primary">绑定</button>
    </div>
  </form>`);

  const form = els.modal.querySelector('form');
  const err = form.querySelector('.form-err');
  const sendBtn = form.querySelector('[data-act="send-bind"]');

  sendBtn.addEventListener('click', async () => {
    const email = form.querySelector('[name=email]').value.trim();
    if (!email) {
      err.textContent = '先填邮箱';
      return;
    }
    sendBtn.disabled = true;
    try {
      await api('POST', '/api/me/email/code', { email });
      err.textContent = '验证码已发出，10 分钟内有效';
      let left = 60;
      sendBtn.textContent = `${left}s`;
      const timer = setInterval(() => {
        left -= 1;
        if (left <= 0) {
          clearInterval(timer);
          sendBtn.disabled = false;
          sendBtn.textContent = '获取验证码';
        } else sendBtn.textContent = `${left}s`;
      }, 1000);
    } catch (e2) {
      err.textContent = e2.message;
      sendBtn.disabled = false;
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = form.querySelector('[name=email]').value.trim();
    const code = form.querySelector('[name=code]').value.trim();
    if (!email || !code) {
      err.textContent = '邮箱和验证码都要填';
      return;
    }
    try {
      await api('POST', '/api/me/email', { email, code });
      await refreshState();
      closeModal();
      toast('邮箱已绑定');
      openProfile(state.user.id);
    } catch (e2) {
      err.textContent = e2.message;
    }
  });
}

function openMergeChannel() {
  const ch = state.channel;
  if (!ch) return;
  const options = state.channels
    .filter((c) => c.id !== ch.id && !c.archivedAt)
    .map((c) => `<button type="button" class="move-target" data-channel="${c.id}">#${esc(c.name)}</button>`)
    .join('');
  const count = state.topics.length;
  openModal(`<div class="mform">
    <h2>把 #${esc(ch.name)} 合并到别的频道</h2>
    <p class="muted" style="margin:-6px 0 12px">这个频道的 ${count} 个话题会全部搬过去，话题里 7 天内会标出「从 #${esc(ch.name)} 移入」；合并后 #${esc(ch.name)} 自动归档，不再出现在频道栏。</p>
    ${options || '<p class="muted">没有别的频道可以合并。</p>'}
    <div class="modal-actions"><button type="button" class="btn ghost" data-close>取消</button></div>
  </div>`);

  els.modal.querySelectorAll('.move-target').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        const data = await api('POST', `/api/channels/${ch.id}/merge`, { into: Number(b.dataset.channel) });
        closeModal();
        toast(`已把 ${data.moved} 个话题并到 #${data.intoName}`);
        await refreshState();
        location.hash = `#/c/${data.into}`;
      } catch (err) {
        toast(err.message);
      }
    });
  });
}

async function openRenameChannel() {
  await ensureTags();
  if (!state.channel) return;
  openModal(`<form class="mform">
    <h2>频道设置</h2>
    <label class="field"><span>名称</span><input name="name" maxlength="60" value="${esc(state.channel.name)}"></label>
    <label class="field"><span>说明</span><input name="description" maxlength="200" value="${esc(state.channel.description ?? '')}" placeholder="一句话说明这个频道用来干什么"></label>
    ${state.user.isAdmin ? `<label class="field check-field"><input type="checkbox" name="pinned" ${state.channel.pinnedAt ? 'checked' : ''}> <span>置顶（排在频道栏最前面）</span></label>` : ''}
    ${state.user.isAdmin ? `<div class="field"><span>可见范围（不勾 = 只有站长和管理员可见）</span>
      <div class="tag-picker">${(state.tags ?? [])
        .map(
          (t) => `<label class="tag-opt"><input type="checkbox" name="chtag" value="${t.id}" ${(state.channel.tagIds ?? []).includes(t.id) ? 'checked' : ''}> ${esc(t.name)}</label>`,
        )
        .join('') || '<span class="muted">还没有标签，去「成员」里建一个</span>'}</div>
    </div>` : ''}
    <div class="settings-actions">
      ${state.user.isAdmin && !state.channel.archivedAt ? '<button type="button" class="btn ghost small" data-act="settings-merge">合并到别的频道…</button>' : ''}
      <button type="button" class="btn ghost small" data-act="settings-archive">${state.channel.archivedAt ? '取消归档' : '归档'}</button>
    </div>
    <p class="form-err"></p>
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-close>取消</button>
      <button type="submit" class="btn primary">保存</button>
    </div>
  </form>`);
  const form = els.modal.querySelector('form');
  const input = form.querySelector('[name=name]');
  input.focus();
  input.select();

  form.querySelector('[data-act="settings-merge"]')?.addEventListener('click', () => openMergeChannel());
  form.querySelector('[data-act="settings-archive"]')?.addEventListener('click', async () => {
    try {
      await api('PATCH', `/api/channels/${state.channel.id}`, { archived: !state.channel.archivedAt });
      closeModal();
      toast(state.channel.archivedAt ? '已取消归档' : '已归档，7 天内还会灰着显示');
      await refreshState();
      await loadTopics();
    } catch (err) {
      toast(err.message);
    }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    const description = form.querySelector('[name=description]').value.trim();
    if (!name) {
      form.querySelector('.form-err').textContent = '名称不能为空';
      return;
    }
    const pinnedBox = form.querySelector('[name=pinned]');
    try {
      await api('PATCH', `/api/channels/${state.channel.id}`, { name, description });
      if (pinnedBox && state.user.isAdmin) {
        const want = pinnedBox.checked;
        if (!!state.channel.pinnedAt !== want) {
          await api('PATCH', `/api/channels/${state.channel.id}/pin`, { pinned: want });
        }
      }
      const tagBoxes = [...form.querySelectorAll('input[name=chtag]')];
      if (tagBoxes.length && state.user.isAdmin) {
        const ids = tagBoxes.filter((b) => b.checked).map((b) => Number(b.value));
        await api('PATCH', `/api/channels/${state.channel.id}/tags`, { tagIds: ids });
      }
      await refreshState();
      await loadTopics();
      renderListHead();
      toast('频道设置已保存');
      closeModal();
    } catch (err) {
      form.querySelector('.form-err').textContent = err.message;
    }
  });
}

function openMoveTopic() {
  if (!state.topic) return;
  const current = state.channelId;
  const options = state.channels
    .filter((c) => c.id !== current && !c.archivedAt)
    .map((c) => `<button type="button" class="move-target" data-channel="${c.id}">#${esc(c.name)}</button>`)
    .join('');
  openModal(`<div class="mform">
    <h2>移动话题</h2>
    <p class="muted" style="margin:-6px 0 12px">移到哪个频道？移过去之后 7 天内，两个频道里都会标出这次移动。</p>
    ${options || '<p class="muted">没有别的频道可移。</p>'}
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-close>取消</button>
    </div>
  </div>`);

  els.modal.querySelectorAll('.move-target').forEach((b) => {
    b.addEventListener('click', async () => {
      try {
        const data = await api('POST', `/api/topics/${state.topic.id}/move`, { channelId: Number(b.dataset.channel) });
        closeModal();
        toast(`已移动到 #${data.channelName}`);
        location.hash = `#/c/${data.channelId}/t/${state.topic.id}`;
        await refreshState();
        await loadTopics();
      } catch (err) {
        toast(err.message);
      }
    });
  });
}

function openTopicSettings() {
  const t = state.topic;
  if (!t) return;
  const canManage = state.user.isAdmin || t.createdBy === state.user.id;
  if (!canManage) return;
  openModal(`<form class="mform">
    <h2>话题设置</h2>
    <label class="field"><span>标题</span><input name="title" maxlength="200" value="${esc(t.title)}"></label>
    ${state.user.isAdmin ? `<label class="field check-field"><input type="checkbox" name="pinned" ${t.pinnedAt ? 'checked' : ''}> <span>置顶（排在本频道最前面）</span></label>` : ''}
    <div class="settings-actions">
      <button type="button" class="btn ghost small" data-act="settings-move">移动到别的频道…</button>
      <button type="button" class="btn ghost small" data-act="settings-archive">${t.archivedAt ? '取消归档' : '归档'}</button>
    </div>
    <p class="form-err"></p>
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-close>取消</button>
      <button type="submit" class="btn primary">保存</button>
    </div>
  </form>`);
  const form = els.modal.querySelector('form');
  const input = form.querySelector('[name=title]');
  input.focus();
  input.select();

  form.querySelector('[data-act="settings-move"]')?.addEventListener('click', () => openMoveTopic());
  form.querySelector('[data-act="settings-archive"]')?.addEventListener('click', async () => {
    try {
      const data = await api('PATCH', `/api/topics/${t.id}`, { archived: !t.archivedAt });
      state.topic.archivedAt = data.archivedAt ?? null;
      closeModal();
      await loadTopics();
      renderChat();
      toast(t.archivedAt ? '话题已归档，只读' : '话题已取消归档');
    } catch (err) {
      toast(err.message);
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = input.value.trim();
    if (!title) {
      form.querySelector('.form-err').textContent = '标题不能为空';
      return;
    }
    const pinnedBox = form.querySelector('[name=pinned]');
    try {
      const data = await api('PATCH', `/api/topics/${t.id}`, { title });
      if (pinnedBox) {
        const want = pinnedBox.checked;
        if (!!t.pinnedAt !== want) {
          const r = await api('PATCH', `/api/topics/${t.id}/pin`, { pinned: want });
          t.pinnedAt = r.pinnedAt;
        }
      }
      t.title = data.title ?? title;
      closeModal();
      renderChat();
      await loadTopics();
      toast('话题设置已保存');
    } catch (err) {
      form.querySelector('.form-err').textContent = err.message;
    }
  });
}

function openNewTopic() {
  if (!state.channel) return;
  openModal(`<form class="mform">
    <h2>在 #${esc(state.channel.name)} 建新话题</h2>
    <label class="field"><span>标题</span><input name="title" maxlength="200" required placeholder="一句话说清要讨论什么"></label>
    <label class="field"><span>开场消息（可选，支持 Markdown 与 $…$ 公式）</span>
      <textarea name="body" rows="5" placeholder="想讨论的问题、背景、链接…"></textarea></label>
    <p class="form-err"></p>
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-close>取消</button>
      <button type="submit" class="btn primary">创建</button>
    </div>
  </form>`);
  const form = els.modal.querySelector('form');
  const title = form.querySelector('[name=title]');
  title.focus();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    try {
      const { id } = await api('POST', `/api/channels/${state.channel.id}/topics`, {
        title: String(f.get('title') ?? '').trim(),
        body: String(f.get('body') ?? ''),
      });
      closeModal();
      await loadTopics();
      location.hash = `#/c/${state.channel.id}/t/${id}`;
    } catch (err) {
      form.querySelector('.form-err').textContent = err.message;
    }
  });
}

async function openSiteSettings() {
  let data;
  try {
    data = await api('GET', '/api/admin/settings');
  } catch (err) {
    return toast(err.message);
  }
  const g = data.settings;
  const field = (label, name, value, opts = {}) => `<label class="field"><span>${label}</span>
    <input name="${name}" value="${esc(value ?? '')}" ${opts.type ? `type="${opts.type}"` : ''} ${opts.ph ? `placeholder="${esc(opts.ph)}"` : ''}></label>`;

  openModal(`<form class="mform site-settings">
    <h2>站点设置</h2>

    <div class="ss-group"><div class="ss-head">站点</div>
      ${field('站点名', 'site.name', g['site.name'])}
      ${field('对外地址（邮件里的链接用它）', 'site.baseUrl', g['site.baseUrl'], { ph: 'https://chat.example.com' })}
      ${field('侧栏外链名称（留空不显示）', 'site.homeName', g['site.homeName'], { ph: '实验室主页' })}
      ${field('侧栏外链地址', 'site.homeUrl', g['site.homeUrl'], { ph: 'https://example.org/' })}
    </div>

    <div class="ss-group"><div class="ss-head">邮件 ${data.mailReady ? '<span class="ss-ok">已配置</span>' : '<span class="ss-bad">未配置</span>'}</div>
      ${field('SMTP 服务器', 'mail.host', g['mail.host'], { ph: 'smtp.qq.com' })}
      ${field('端口', 'mail.port', g['mail.port'], { type: 'number' })}
      ${field('登录名', 'mail.user', g['mail.user'])}
      ${field('密码 / 授权码', 'mail.pass', '', { type: 'password', ph: g['mail.passSet'] ? `已保存 ${g['mail.passMasked']}，留空不改` : '没设过' })}
      ${field('发件人', 'mail.from', g['mail.from'], { ph: '默认同登录名' })}
      <label class="field check-field"><input type="checkbox" name="mail.secure" ${g['mail.secure'] ? 'checked' : ''}> <span>465 端口直连 TLS</span></label>
    </div>

    <div class="ss-group"><div class="ss-head">AI（@大开门）${data.aiReady ? '<span class="ss-ok">已配置</span>' : '<span class="ss-bad">未配置</span>'}</div>
      ${field('接口地址', 'ai.url', g['ai.url'], { ph: 'https://api.deepseek.com/chat/completions' })}
      ${field('模型名', 'ai.model', g['ai.model'])}
      ${field('API Key', 'ai.key', '', { type: 'password', ph: g['ai.keySet'] ? `已保存 ${g['ai.keyMasked']}，留空不改` : '没设过' })}
      ${field('每人每天提问上限', 'ai.quota', g['ai.quota'], { type: 'number' })}
    </div>

    <div class="ss-group"><div class="ss-head">行为</div>
      ${field('多久没动静自动归档（天）', 'maintenance.archiveDays', g['maintenance.archiveDays'], { type: 'number' })}
      ${field('日报几点发（0–23）', 'digest.hour', g['digest.hour'], { type: 'number' })}
      ${field('帖子安静多久折叠（小时）', 'ui.quietHours', g['ui.quietHours'], { type: 'number' })}
      ${field('单文件上传上限（MB）', 'limits.maxUploadMb', g['limits.maxUploadMb'], { type: 'number' })}
    </div>

    <div class="ss-actions">
      <button type="button" class="btn ghost small" data-act="ss-test-mail">发测试邮件</button>
      <button type="button" class="btn ghost small" data-act="ss-test-ai">测试模型</button>
      <a class="btn ghost small" href="/api/admin/backup.db">下载数据库备份</a>
    </div>

    <p class="form-err"></p>
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-close>取消</button>
      <button type="submit" class="btn primary">保存</button>
    </div>
  </form>`);

  const form = els.modal.querySelector('form');
  form.querySelector('[data-act="ss-test-mail"]').addEventListener('click', async () => {
    try {
      const r = await api('POST', '/api/admin/test-mail', {});
      toast(`测试邮件已发往 ${r.to}`);
    } catch (err) {
      toast(err.message);
    }
  });
  form.querySelector('[data-act="ss-test-ai"]').addEventListener('click', async () => {
    try {
      const r = await api('POST', '/api/admin/test-ai', {});
      toast(`模型返回 ${r.status}，用时 ${r.ms}ms`);
    } catch (err) {
      toast(err.message);
    }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const patch = {};
    for (const el of form.querySelectorAll('input[name]')) {
      const key = el.name;
      if (el.type === 'checkbox') {
        // 不勾选 = 不写入，交给端口自动判断（465 直连 TLS、587 用 STARTTLS）
        if (el.checked) patch[key] = true;
      }
      else if (el.type === 'number') patch[key] = Number(el.value);
      else if (el.value !== '') patch[key] = el.value.trim();
    }
    try {
      await api('PUT', '/api/admin/settings', { settings: patch });
      closeModal();
      await refreshState();
      applySiteInfo();
      toast('设置已保存');
    } catch (err) {
      form.querySelector('.form-err').textContent = err.message;
    }
  });
}

async function openMembers() {
  await ensureTags();
  closeRail();
  const iAmAdmin = !!state.user?.isAdmin;
  const rows = state.members
    .map((u) => {
      let tags;
      if (u.username === 'ai') {
        tags = '<span class="tag tag-wait">助手</span>';
      } else if (u.isOwner) {
        tags = '<span class="tag owner-chip">站长</span>';
      } else if (iAmAdmin) {
        tags = `<button type="button" class="role-chip${u.isAdmin ? ' on' : ''}" data-role="admin" data-id="${u.id}">管理员</button>
           <button type="button" class="role-chip${u.canInvite ? ' on' : ''}${u.isAdmin ? ' locked' : ''}" data-role="invite" data-id="${u.id}" title="${u.isAdmin ? '管理员默认可以邀请' : ''}">可邀请</button>`;
      } else {
        tags = `${u.isAdmin ? '<span class="tag">管理员</span>' : ''}${u.canInvite ? '<span class="tag tag-wait">可邀请</span>' : ''}`;
      }
      const tagChips =
        iAmAdmin && u.username !== 'ai' && (state.tags ?? []).length
          ? `<span class="tag-set">${state.tags
              .filter((t) => !t.is_public)
              .map((t) => {
                const on = (u.tagIds ?? []).includes(t.id);
                const locked = u.isOwner || u.isAdmin;
                return `<button type="button" class="role-chip thin${on ? ' on' : ''}${locked ? ' locked' : ''}" data-tag="${t.id}" data-id="${u.id}" title="${locked ? '管理员始终可见，标签对它无效' : ''}">${esc(t.name)}</button>`;
              })
              .join('')}</span>`
          : '';
      return `<li><button type="button" class="member-open" data-user="${u.id}">${avatarHtml(u, '', false)}
        <div><div class="u">${esc(u.displayName)}</div><div class="un">@${esc(u.username)}</div></div></button>
        <span class="role-tags">${tags}${tagChips}</span></li>`;
    })
    .join('');
  const canInvite = iAmAdmin || !!state.user?.canInvite;
  const invite = canInvite
    ? `<div class="invite-block">
         <p class="muted" style="margin:18px 0 8px">邀请成员：只有白名单里的邮箱才能登录</p>
         <div class="invite-add">
           <input id="invite-email" type="email" placeholder="name@example.com" autocomplete="off" spellcheck="false">
           <button type="button" class="btn primary small" data-act="add-invite">加入</button>
         </div>
         <p class="form-err" id="invite-err"></p>
         <ul class="invite-list" id="invite-list"><li class="muted">载入中…</li></ul>
         <p class="muted" id="storage-line"></p>
       </div>`
    : '';
  const tagAdmin = iAmAdmin
    ? `<div class="tag-admin">
         <p class="muted" style="margin:18px 0 8px">标签：给成员打上标签后，频道可以只让这些标签的人看到</p>
         <div class="tag-row" id="tag-row">
           ${(state.tags ?? [])
             .map(
               (t) => `<span class="tag-pill${t.is_public ? ' pub' : ''}">${esc(t.name)}${t.is_public ? '（所有人）' : ''}<button type="button" class="tag-del" data-del-tag="${t.id}" title="删掉这个标签">×</button></span>`,
             )
             .join('') || '<span class="muted">还没有标签</span>'}
         </div>
         <div class="invite-add" style="margin-top:8px">
           <input id="tag-name" placeholder="新标签名，比如 审批组" maxlength="40">
           <button type="button" class="btn primary small" data-act="add-tag">新建标签</button>
         </div>
         <label class="check-field" style="margin-top:6px"><input type="checkbox" id="tag-public"> <span>所有人自动拥有（用于公开频道，不用逐个勾人）</span></label>
         <p class="form-err" id="tag-err"></p>
       </div>`
    : '';
  openModal(`<h2>成员（${state.members.length}）</h2>
    <ul class="member-list">${rows}</ul>
    ${tagAdmin}
    ${invite}
    <div class="modal-actions">
      <button type="button" class="btn ghost" data-act="my-profile">我的名片</button>
      <button type="button" class="btn" data-close>关闭</button>
    </div>`);

  if (canInvite) {
    loadInvites();
    const line = els.modal.querySelector('#storage-line');
    if (line && state.storage && state.user.isAdmin) line.textContent = `附件 ${state.storage.files} 个 · ${fmtBytes(state.storage.bytes)}`;
  }

  els.modal.addEventListener('click', async (e) => {
    const chip = e.target.closest('[data-role]');
    const tagChip = e.target.closest('.role-chip[data-tag]');
    if (tagChip) {
      const id = Number(tagChip.dataset.id);
      const tagId = Number(tagChip.dataset.tag);
      const member = state.members.find((m) => m.id === id);
      if (!member) return;
      if (member.isAdmin || member.isOwner) {
        toast('管理员和站长始终可见，不需要标签；先取消管理员再打标签');
        return;
      }
      const next = new Set(member.tagIds ?? []);
      if (next.has(tagId)) next.delete(tagId);
      else next.add(tagId);
      try {
        await api('PATCH', `/api/users/${id}/tags`, { tagIds: [...next] });
        member.tagIds = [...next];
        tagChip.classList.toggle('on');
      } catch (e2) {
        toast(e2.message);
      }
      return;
    }
    if (chip) {
      const id = Number(chip.dataset.id);
      const member = state.members.find((m) => m.id === id);
      if (!member) return;
      if (chip.dataset.role === 'invite' && member.isAdmin) {
        toast('管理员默认就可以邀请，不需要单独勾');
        return;
      }
      const body = chip.dataset.role === 'admin'
        ? { admin: !member.isAdmin }
        : { invite: !member.canInvite };
      try {
        await api('PATCH', `/api/users/${id}/role`, body);
        await refreshState();
        closeModal();
        openMembers();
        toast('已更新角色');
      } catch (e2) {
        toast(e2.message);
      }
      return;
    }
    if (e.target.closest('[data-act="add-tag"]')) {
      const input = els.modal.querySelector('#tag-name');
      const err = els.modal.querySelector('#tag-err');
      const name = (input?.value ?? '').trim();
      if (!name) {
        if (err) err.textContent = '先填标签名';
        return;
      }
      try {
        const isPublic = !!els.modal.querySelector('#tag-public')?.checked;
        await api('POST', '/api/tags', { name, public: isPublic });
        state.tags = null;
        closeModal();
        openMembers();
        toast('标签已创建');
      } catch (e2) {
        if (err) err.textContent = e2.message;
      }
      return;
    }
    const delTag = e.target.closest('[data-del-tag]');
    if (delTag) {
      try {
        await api('DELETE', `/api/tags/${delTag.dataset.delTag}`);
        state.tags = null;
        closeModal();
        openMembers();
        toast('标签已删除');
      } catch (e2) {
        toast(e2.message);
      }
      return;
    }
    if (e.target.closest('[data-act="add-invite"]')) {
      const input = els.modal.querySelector('#invite-email');
      const err = els.modal.querySelector('#invite-err');
      const email = input.value.trim();
      if (!email) return;
      try {
        await api('POST', '/api/invites', { email });
        input.value = '';
        err.textContent = '';
        toast('已加入白名单');
        loadInvites();
      } catch (e2) {
        err.textContent = e2.message;
      }
    }
    if (e.target.closest('[data-act="del-invite"]')) {
      const email = e.target.closest('[data-act="del-invite"]').dataset.email;
      try {
        await api('DELETE', `/api/invites/${encodeURIComponent(email)}`);
        toast('已从白名单移除');
        loadInvites();
      } catch (e2) {
        toast(e2.message);
      }
    }
    if (e.target.closest('[data-act="my-profile"]')) {
      closeModal();
      openProfile(state.user.id);
    }
  });
}

// ---------------------------------------------------------- 名片

async function openProfile(userId) {
  let data;
  try {
    data = await api('GET', `/api/users/${userId}`);
  } catch (err) {
    return toast(err.message);
  }
  const u = data.user;
  const mine = u.id === state.user.id;

  openModal(`
    <div class="profile">
      <div class="profile-top">
        ${avatarHtml(u, 'xbig', false)}
        <div>
          <div class="profile-name">${esc(u.displayName)}${u.isAdmin ? '<span class="tag">管理员</span>' : ''}</div>
          <div class="profile-sub">@${esc(u.username)} · 加入于 ${fullDate(u.joinedAt)}</div>
        </div>
      </div>
      <p class="profile-bio${u.bio ? '' : ' muted'}">${u.bio ? esc(u.bio) : '还没有签名'}</p>
      <div class="profile-stats">
        <span><b>${data.stats.messages}</b> 条消息</span>
        <span><b>${data.stats.topics}</b> 个话题</span>
      </div>
      <div class="profile-heat">
        <div class="heat-head"><span>近 26 周发言</span><span class="muted" id="heat-total"></span></div>
        <div class="heatmap" id="heatmap"><span class="muted">载入中…</span></div>
      </div>
      <div class="modal-actions">
        ${mine ? '<button type="button" class="btn ghost" data-act="edit-profile">编辑资料</button>' : ''}
        <button type="button" class="btn" data-close>关闭</button>
      </div>
    </div>`);

  els.modal.querySelector('[data-act="edit-profile"]')?.addEventListener('click', () => openProfileEditor(u));
  loadHeatmap(u.id);
}

async function loadHeatmap(userId) {
  const box = els.modal.querySelector('#heatmap');
  if (!box) return;
  try {
    const data = await api('GET', `/api/users/${userId}/activity?weeks=26`);
    if (!box.isConnected) return;
    const total = document.querySelector('#heat-total');
    if (total) total.textContent = `共 ${data.total} 条`;
    box.innerHTML = data.days
      .map((d) => {
        const lv = d.count === 0 ? 0 : d.count <= 2 ? 1 : d.count <= 5 ? 2 : d.count <= 9 ? 3 : 4;
        return `<span class="hm l${lv}" title="${d.date} · ${d.count} 条"></span>`;
      })
      .join('');
  } catch {
    if (box.isConnected) box.textContent = '载入失败';
  }
}

// 居中裁成正方形、缩到 256，输出 JPEG
function squareAvatar(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const side = Math.min(img.width, img.height);
      const sx = (img.width - side) / 2;
      const sy = (img.height - side) / 2;
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      canvas.getContext('2d').drawImage(img, sx, sy, side, side, 0, 0, 256, 256);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('图片处理失败'))), 'image/jpeg', 0.9);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('这个文件不是图片'));
    };
    img.src = url;
  });
}

function openProfileEditor(u) {
  let pending = null;

  openModal(`
    <form class="profile-edit" novalidate>
      <h2>编辑资料</h2>
      <div class="avatar-edit">
        <span id="avatar-preview">${avatarHtml(u, 'xbig', false)}</span>
        <div class="avatar-edit-actions">
          <label class="btn ghost small" for="avatar-file">上传头像</label>
          <input type="file" id="avatar-file" accept="image/*" hidden>
          ${u.avatar ? '<button type="button" class="btn ghost small" data-act="remove-avatar">移除头像</button>' : ''}
          <p class="muted">按正方形居中裁切，缩到 256×256</p>
        </div>
      </div>
      <label class="field"><span>昵称</span><input name="display_name" maxlength="40" value="${esc(u.displayName)}"></label>
      <div class="field">
        <span>API token（给 agent / 脚本用）</span>
        <div class="email-bind">
          <span class="email-value">给 agent 或脚本用，可以取名、控权限</span>
          <button type="button" class="btn ghost small" data-act="manage-tokens">管理</button>
        </div>
      </div>
      <div class="field">
        <span>登录状态</span>
        <div class="email-bind">
          <span class="email-value">当前设备已登录</span>
          <button type="button" class="btn ghost small" data-act="logout-all">退出所有设备</button>
        </div>
      </div>
      <div class="field">
        <span>登录邮箱</span>
        <div class="email-bind">
          <span class="email-value">${state.user.email ? esc(state.user.email) : '未绑定（现在只能用用户名密码登录）'}</span>
          <button type="button" class="btn ghost small" data-act="bind-email">${state.user.email ? '更换' : '绑定'}</button>
        </div>
      </div>
      <label class="field"><span>个性签名</span><input name="bio" maxlength="200" value="${esc(u.bio)}" placeholder="一句话介绍自己"></label>
      <p class="form-err"></p>
      <div class="modal-actions">
        <button type="button" class="btn ghost" data-close>取消</button>
        <button type="submit" class="btn primary">保存</button>
      </div>
    </form>`);

  const form = els.modal.querySelector('form');
  const preview = els.modal.querySelector('#avatar-preview');
  const err = form.querySelector('.form-err');
  const afterSave = async () => {
    await refreshState();
    if (state.topicId) await openTopic(state.topicId, routeToken, true);
    closeModal();
    openProfile(u.id);
  };

  form.querySelector('[data-act="bind-email"]').addEventListener('click', openBindEmail);
  form.querySelector('[data-act="manage-tokens"]').addEventListener('click', openTokenPanel);
  form.querySelector('[data-act="logout-all"]').addEventListener('click', async () => {
    try {
      await api('POST', '/api/me/logout-all');
      closeModal();
      toast('已退出所有设备');
      showAuth();
    } catch (err) {
      toast(err.message);
    }
  });

  form.querySelector('#avatar-file').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      pending = await squareAvatar(file);
      preview.innerHTML = `<img class="avatar avatar-img xbig" src="${URL.createObjectURL(pending)}" alt="">`;
      err.textContent = '';
    } catch (e2) {
      err.textContent = e2.message;
    }
  });

  form.querySelector('[data-act="remove-avatar"]')?.addEventListener('click', async () => {
    try {
      await api('DELETE', '/api/me/avatar');
      pending = null;
      const fresh = await api('GET', `/api/users/${u.id}`);
      u.avatar = fresh.user.avatar;
      preview.innerHTML = avatarHtml(fresh.user, 'xbig', false);
      await refreshState();
      if (state.topicId) await openTopic(state.topicId, routeToken, true);
      toast('头像已移除');
    } catch (e2) {
      err.textContent = e2.message;
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const displayName = form.querySelector('[name=display_name]').value.trim();
    const bio = form.querySelector('[name=bio]').value.trim();
    if (!displayName) {
      err.textContent = '昵称不能为空';
      return;
    }
    try {
      if (pending) {
        const res = await fetch('/api/me/avatar', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'image/jpeg' },
          body: pending,
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || '头像上传失败');
        }
      }
      await api('PATCH', '/api/me', { display_name: displayName, bio });
      await afterSave();
      toast('资料已更新');
    } catch (e2) {
      err.textContent = e2.message;
    }
  });
}

function fmtBytes(n) {
  if (n >= 1073741824) return `${(n / 1073741824).toFixed(1)} GB`;
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  return `${Math.max(0, Math.round(n / 1024))} KB`;
}

async function loadInvites() {
  const list = els.modal.querySelector('#invite-list');
  if (!list) return;
  try {
    const data = await api('GET', '/api/invites');
    if (!list.isConnected) return;
    list.innerHTML = data.invites.length
      ? data.invites
          .map(
            (i) => `<li>
              <span class="invite-mail">${esc(i.email)}</span>
              ${i.registered || i.usedAt ? '<span class="tag">已注册</span>' : '<span class="tag tag-wait">待加入</span>'}
              ${state.user?.isAdmin ? `<button type="button" class="link-btn" data-act="del-invite" data-email="${esc(i.email)}">移除</button>` : ''}
            </li>`,
          )
          .join('')
      : '<li class="muted">还没有邀请任何人</li>';
  } catch (err) {
    if (list.isConnected) list.innerHTML = `<li class="muted">${esc(err.message)}</li>`;
  }
}

function openSearch() {
  closeRail();
  openModal(`<h2>搜索</h2>
    <input class="search-input" id="search-q" type="search" placeholder="搜消息和话题…" autocomplete="off" spellcheck="false">
    <div class="search-results" id="search-results"></div>`);
  const input = $('#search-q');
  const box = $('#search-results');
  input.focus();
  let timer;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => runSearch(input.value, box), 180);
  });
  box.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-topic]');
    if (!btn) return;
    closeModal();
    location.hash = `#/c/${btn.dataset.channel}/t/${btn.dataset.topic}`;
  });
}

async function runSearch(q, box) {
  const text = q.trim();
  if (!text) {
    box.innerHTML = '';
    return;
  }
  try {
    const data = await api('GET', `/api/search?q=${encodeURIComponent(text)}`);
    const topics = data.topics
      .map(
        (t) => `<button type="button" class="sr" data-topic="${t.id}" data-channel="${t.channelId}">
          <div class="sr-top"><span class="sr-ch">#${esc(t.channelName)}</span><span class="sr-topic">${esc(dispTitle(t.title))}</span></div>
          <div class="sr-title">${esc(dispTitle(t.title))}</div></button>`,
      )
      .join('');
    const messages = data.messages
      .map(
        (m) => `<button type="button" class="sr" data-topic="${m.topicId}" data-channel="${m.channelId}">
          <div class="sr-top"><span class="sr-ch">#${esc(m.channelName)}</span><span class="sr-topic">${esc(dispTitle(m.topicTitle))}</span><span class="sr-who">${esc(m.displayName)}</span></div>
          <div class="sr-text">${esc(m.excerpt)}</div></button>`,
      )
      .join('');
    box.innerHTML =
      (topics ? `<div class="search-group">话题</div>${topics}` : '') +
      (messages ? `<div class="search-group">消息</div>${messages}` : '') ||
      `<div class="empty" style="padding:24px 0">没有找到「${esc(text)}」</div>`;
  } catch (err) {
    box.innerHTML = `<div class="empty" style="padding:24px 0">${esc(err.message)}</div>`;
  }
}

// ------------------------------------------------------------ 启动入口

async function boot() {
  try {
    const s = await api('GET', '/api/state');
    state.site = s.site ?? state.site;
    applySiteInfo();
    if (!s.user) return showAuth(!!s.setupRequired);
    startApp(s);
  } catch (err) {
    showAuth();
    els.authErr.textContent = err.message;
  }
}

window.addEventListener('hashchange', applyRoute);
boot();
