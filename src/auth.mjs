// 会话令牌。登录走邮箱验证码，不存密码。
import crypto from 'node:crypto';

export const newToken = () => crypto.randomBytes(32).toString('base64url');
