// 消息渲染的单元测试：公式识别规则、转义、代码块、链接。
// 运行：node test/md.test.mjs
import assert from 'node:assert/strict';
import { renderMarkdown } from '../src/md.mjs';

let passed = 0;
function check(label, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${label}`);
}

console.log('消息渲染\n');

check('行内公式，紧凑写法', () => {
  const html = renderMarkdown('$a\\le b$');
  assert.match(html, /class="math-inline" data-tex="a\\le b"/);
});

check('行内公式，收尾带空格', () => {
  const html = renderMarkdown('若 $a \\le b $ 则');
  assert.match(html, /class="math-inline" data-tex="a \\le b"/);
  assert.match(html, /若 /);
});

check('行内公式，两边都带空格', () => {
  const html = renderMarkdown('$ x^2 $');
  assert.match(html, /class="math-inline" data-tex="x\^2"/);
});

check('多个行内公式', () => {
  const html = renderMarkdown('$r_b = r_f$ 与 $\\Delta$');
  assert.equal((html.match(/math-inline/g) ?? []).length, 2);
});

check('独立公式，两边带空格', () => {
  const html = renderMarkdown('$$ \\sum_{i=1}^n a_i $$');
  assert.match(html, /class="math-block" data-tex="\\sum_\{i=1\}\^n a_i"/);
});

check('\\(…\\) 写法', () => {
  const html = renderMarkdown('\\(x \\le y\\)');
  assert.match(html, /class="math-inline"/);
});

check('两个美元符号不要被当成公式', () => {
  const html = renderMarkdown('costs $5 and $10 total');
  assert.doesNotMatch(html, /math-inline/);
});

check('中文短语不当公式', () => {
  const html = renderMarkdown('$中文 不是 公式$');
  assert.doesNotMatch(html, /math-inline/);
});

check('公式里允许 \\text{中文}', () => {
  const html = renderMarkdown('$\\text{若 } a \\le b$');
  assert.match(html, /class="math-inline"/);
});

check('代码里的美元符号不动', () => {
  const html = renderMarkdown('用 `$x$` 表示变量');
  assert.match(html, /<code>\$x\$<\/code>/);
  assert.doesNotMatch(html, /math-inline/);
});

check('落单的美元符号原样保留', () => {
  const html = renderMarkdown('花了 $5 买书');
  assert.doesNotMatch(html, /math-inline/);
  assert.match(html, /\$5/);
});

check('HTML 被转义', () => {
  const html = renderMarkdown('<script>alert(1)</script>');
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

check('粗体、代码、链接、裸链接', () => {
  const html = renderMarkdown('**粗** `code` [文字](https://a.com/?x=1&y=2) https://b.com/p');
  assert.match(html, /<strong>粗<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /href="https:\/\/a\.com\/\?x=1&amp;y=2"/);
  assert.match(html, /href="https:\/\/b\.com\/p"/);
});

check('javascript: 链接不放行', () => {
  const html = renderMarkdown('[x](javascript:alert(1))');
  assert.doesNotMatch(html, /href="javascript/);
});

check('围栏代码块独占块', () => {
  const html = renderMarkdown('前\n\n```python\nprint(1)\n```\n\n后');
  assert.match(html, /<pre class="code"><code class="language-python">print\(1\)<\/code><\/pre>/);
});

console.log(`\n全部通过：${passed} 项`);
