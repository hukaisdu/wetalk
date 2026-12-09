// 测一下 SMTP 配置能不能发信。
//
// 用法：
//   WETALK_SMTP_HOST=smtp.example.com WETALK_SMTP_PORT=465 \
//   WETALK_SMTP_USER=you@example.com WETALK_SMTP_PASS=授权码 \
//   node scripts/test-mail.mjs you@example.com
//
// 没配 WETALK_SMTP_HOST 时会走开发模式：只打印、不真发。

import { sendMail, smtpConfig } from '../src/mail.mjs';

const to = process.argv[2];
if (!to) {
  console.error('用法: node scripts/test-mail.mjs 收件邮箱');
  process.exit(1);
}

const cfg = smtpConfig();
console.log('SMTP 配置:', {
  host: cfg.host || '(未配置，开发模式)',
  port: cfg.port,
  secure: cfg.secure,
  user: cfg.user || '(无)',
  from: cfg.from || '(无)',
  pass: cfg.pass ? '***' : '(无)',
});

try {
  const res = await sendMail({
    to,
    subject: 'WeTalk 测试邮件',
    text: `这是一封测试邮件，收到说明 SMTP 配置可用。\n发送时间：${new Date().toLocaleString('zh-CN')}\n`,
  });
  console.log(res.dev ? '开发模式：没有真发，去控制台或 data/outbox.log 看内容。' : `已发送到 ${to}，去收件箱确认一下。`);
} catch (err) {
  console.error('发送失败:', err.message);
  process.exit(1);
}
