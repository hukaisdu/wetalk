// 消息正文渲染：极简 Markdown + LaTeX。
//
// 安全策略：先把整段输入做 HTML 转义，之后只插入自己生成的标签。任何用户输入的
// 尖括号都已经是 &lt; / &gt;，所以不存在注入。
// 数学公式不在这里排版，只输出带 data-tex 的空壳，由前端 KaTeX 渲染；
// 壳里保留原始 TeX 文本，KaTeX 没加载出来时至少还看得见源码。

const MARK = '\u0001';
const MATH_INLINE = 'math-inline';
const MATH_BLOCK = 'math-block';

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ENTITIES[c]);

function safeHref(url) {
  const u = url.trim();
  if (/^(https?:\/\/|mailto:)/i.test(u)) return u;
  if (u.startsWith('/') || u.startsWith('#')) return u;
  return null;
}

// tex 来自已转义过的字符串，这里不再转义第二次，否则会 &amp;lt; 双重转义。
function mathSpan(tex, display) {
  const body = (display ? '$$' : '$') + tex + (display ? '$$' : '$');
  const tag = display ? 'div' : 'span';
  const cls = display ? MATH_BLOCK : MATH_INLINE;
  return `<${tag} class="${cls}" data-tex="${tex}"${display ? ' data-display="1"' : ''}>${body}</${tag}>`;
}

// 判断 $…$ 里的东西是不是公式：
// 有数学符号就收；没有符号时，含中文或带空格的普通词句就不当公式。
function looksLikeMath(tex) {
  const t = tex.trim();
  if (!t) return false;
  if (/[\\^_=<>+*/{}()\[\]|~]/.test(t)) return true;
  if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(t)) return false;
  if (/\s/.test(t)) return false;
  return true;
}

export function renderMarkdown(input) {
  const held = [];        // 占位符 → 已生成的 HTML
  const blocky = new Set(); // 占位符是块级元素
  const hold = (html, isBlock = false) => {
    held.push(html);
    const i = held.length - 1;
    if (isBlock) blocky.add(i);
    return `${MARK}${i}${MARK}`;
  };

  let s = String(input ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ''); // 去掉控制字符，MARK 本身也在内
  s = esc(s);

  // 1. 围栏代码块
  s = s.replace(/```([^\n`]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
    const cls = lang.trim() ? ` class="language-${lang.trim()}"` : '';
    return hold(`<pre class="code"><code${cls}>${code.replace(/\n+$/, '')}</code></pre>`, true);
  });

  // 2. 独立公式 $$…$$ 与 \[…\]
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => hold(mathSpan(tex.trim(), true), true));
  s = s.replace(/\\\[([\s\S]+?)\\\]/g, (_, tex) => hold(mathSpan(tex.trim(), true), true));

  // 3. 行内代码
  s = s.replace(/`([^`\n]+)`/g, (_, code) => hold(`<code>${code}</code>`));

  // 4. 链接 [文字](地址)
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (whole, text, href) => {
    const safe = safeHref(href);
    if (!safe) return whole;
    // 站内跳转（#/c/1/t/2）留在当前标签页，外链才另开
    const ext = safe.startsWith('#') ? '' : ' target="_blank" rel="noopener noreferrer"';
    return hold(`<a href="${safe}"${ext}>${text}</a>`);
  });

  // 5. 行内公式 $…$ 与 \(…\)
  // 两边带空格也认（$a \le b $ 是很常见的写法），靠 looksLikeMath 挡住 $5 and $10 这种。
  s = s.replace(/\$([^$\n\u0001]{1,500})\$/g, (whole, tex) => {
    if (!looksLikeMath(tex)) return whole;
    return hold(mathSpan(tex.trim(), false));
  });
  s = s.replace(/\\\(([\s\S]{1,500}?)\\\)/g, (_, tex) => hold(mathSpan(tex, false)));

  // 6. 强调
  s = s.replace(/\*\*([^\n*]+?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^\w*])__([^\n_]+?)__(?=[^\w_]|$)/g, '$1<strong>$2</strong>');
  s = s.replace(/(^|[^\w*])\*([^\n*]+?)\*(?=[^\w*]|$)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^\w_])_([^\n_]+?)_(?=[^\w_]|$)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^\n~]+?)~~/g, '<del>$1</del>');

  // 7. 裸链接（占位符里含 MARK，不会被吞）
  s = s.replace(/(^|[\s>])(https?:\/\/[^\s\u0001<>"']+)/g, (whole, lead, url) => {
    const trail = url.match(/[.,;:!?)\]]+$/);
    const cut = trail ? trail[0] : '';
    const clean = cut ? url.slice(0, -cut.length) : url;
    return `${lead}<a href="${clean}" target="_blank" rel="noopener noreferrer">${clean}</a>${cut}`;
  });

  // 块级占位符独占一段
  s = s.replace(/\n*(\u0001\d+\u0001)\n*/g, (whole, token) => {
    const i = Number(token.slice(1, -1));
    return blocky.has(i) ? `\n\n${token}\n\n` : whole;
  });

  const html = s
    .split(/\n{2,}/)
    .map((chunk) => {
      const t = chunk.trim();
      if (!t) return '';
      if (/^\u0001\d+\u0001$/.test(t)) return t;
      const table = renderTable(t);
      if (table) return table;
      return `<p>${t.replace(/\n/g, '<br>')}</p>`;
    })
    .join('\n');

  return html.replace(/\u0001(\d+)\u0001/g, (_, i) => held[Number(i)] ?? '');
}

// 简单表格：第二行必须是 |---|---| 形式的分隔行
function renderTable(text) {
  const lines = text.split('\n').map((l) => l.trim());
  if (lines.length < 2) return '';
  if (!lines[0].includes('|') || !/^\|?[\s:-]*(\|[\s:-]*)+\|?$/.test(lines[1])) return '';
  const cells = (line) => {
    const t = line.replace(/^\|/, '').replace(/\|$/, '');
    return t.split('|').map((c) => c.trim());
  };
  const head = cells(lines[0]);
  const rows = lines.slice(2).filter((l) => l.includes('|')).map(cells);
  const th = head.map((c) => `<th>${c}</th>`).join('');
  const body = rows
    .map((r) => `<tr>${head.map((_, i) => `<td>${r[i] ?? ''}</td>`).join('')}</tr>`)
    .join('');
  return `<div class="md-table"><table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`;
}

// 纯文本摘要：给通知、预览、引用用。
export function plainText(body, max = 90) {
  const t = String(body ?? '')
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' [公式] ')
    .replace(/\$[^$\n]{1,200}\$/g, ' [公式] ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~#>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}
