# wetalk 术语与数据模型

本文件固定全项目（界面文案、API、数据库、文档）使用的名词。改名前先改这里。

## 层级

```
频道 channel  ─┬─ 话题 topic ─┬─ 消息 message ─── 附件 attachment
               │              │    ├─ 根消息 root
               │              │    └─ 回复 reply（只有一层，挂在根消息下）
               └─ 话题 topic ─┘
成员 member = 注册用户 user
```

- **频道 channel**：左侧栏的一栏，例如「论文讨论」「课程」。所有成员都能看全部频道，没有私有频道。
- **话题 topic**：频道内的一条讨论串，有标题，是消息的容器。话题按最近回复时间倒序。
- **消息 message**：话题内的一行聊天。属于某位成员，可以被作者编辑或删除。
- **根消息 root**：话题里的一条独立发言，`reply_to` 为空。
- **回复 reply**：挂在某条根消息下的消息，`reply_to` 指向根消息。**只有一层**，回复不再被回复。
- **对话块 block**：一条根消息 + 它下面的全部回复，界面上是一张可折叠的卡片：回复列表 →（回复时）块内输入框 → 块尾一行「N 条回复 / 回复」。仅视图概念，不入库。
- **附件 attachment**：挂在某条消息上的文件。内容按 sha256 存盘（同一文件只存一份），文件名与 MIME 记在库里。
- **成员 member**：有账号的人。`username` 是登录名（ASCII），`displayName` 是显示名（可用中文），`bio` 是签名，头像按 sha256 存在 `data/avatars/`。
- **名片 profile**：点任意头像或名字打开，显示头像、名字、@登录名、加入时间、签名、发言数 / 话题数与近 26 周发言热力图（按天统计，周一为一列起点）。自己可以从名片进「编辑资料」改昵称、签名、头像。

界面上的「话题」绝不叫 thread / channel / post。代码里 `topic` 只指话题，`message` 只指聊天消息。

对话块的规矩（实现见 `public/app.js` 的 `splitBlocks`）：

- 回复只允许一层。服务端收到 `reply_to` 时一律向上归到根消息再入库，客户端也只提供「回复根消息」的入口。
- 回复数超过 2 条默认收起；用户手动开合按根消息 id 记在本机 `localStorage['wetalk.ui.replies.v1.<userId>']`。
- 收起的块里来了新回复，头部显示一个小圆点，展开即清除；自己的回复会自动展开该块。

频道与话题的存废：

- **不删除，只归档**。`archived_at` 非空即归档：归档后话题（或整个频道）只读，服务端拒绝一切写操作。
- 归档的频道默认不出现在频道栏，归档的话题默认不出现在话题列表；各自有「已归档 N」入口展开。
- 归档和取消归档都只有创建者或管理员能做；改话题标题、频道改名 / 改说明同理。
- 回复就在块里写：块尾的「回复」在最后一条回复之后长出块内输入框（页面底部输入框只发新消息）。少一个概念：不存在「回复中的状态」。

## 数据库表

| 表 | 主键 | 关键列 | 含义 |
|---|---|---|---|
| `users` | `id` | `username`(唯一,小写), `display_name`, `bio`, `email`(唯一,可空), `avatar_sha`, `avatar_mime`, `pw_salt`, `pw_hash`, `is_admin` | 成员 |
| `email_codes` | `id` | `email`, `purpose`(login/bind), `code_hash`, `expires_at`, `attempts`, `consumed_at` | 邮箱验证码 |
| `api_tokens` | `id` | `user_id`, `label`, `token_hash`, `can_write`, `last_used_at` | 给 agent 用的 token |
| `sessions` | `token` | `user_id`, `expires_at` | 登录会话（cookie `wt`） |
| `channels` | `id` | `name`(唯一), `description`, `archived_at` | 频道 |
| `topics` | `id` | `channel_id`, `title`, `last_post_at`, `post_count`, `archived_at` | 话题 |
| `messages` | `id` | `topic_id`, `user_id`, `body`, `reply_to`(指向根消息), `deleted_at` | 消息 |
| `files` | `id` | `message_id`, `name`, `mime`, `size`, `sha256` | 附件 |
| `invites` | `email` | `created_by`, `created_at`, `used_at` | 邮箱白名单（只有名单里的邮箱能登录） |
| `settings` | `key` | `value` | 站点设置（目前没用上） |

所有时间列都是 Unix 毫秒（INTEGER），字段名带 `_at`。

## 登录

- 主路径是**邮箱验证码**：6 位数字，10 分钟有效，最多试 5 次，一次性；用来登录和首次建号。第一个登录的人自动成为管理员；之后只有 `invites` 表里的邮箱才能拿验证码、登录。
- 管理员在「成员」弹窗里邀请（写 `invites`），移除即收回登录权限；管理员自己的邮箱不能被移除。
- 输错验证码按 5、10、20……秒递增锁定，最多 5 分钟；接口在错误响应里带 `retryAfter`（秒），前端据此倒计时。
- 没有密码登录：`/api/login`、`/api/register` 都已移除。白名单为空时第一个登录的邮箱成为管理员并自动进白名单。
- 程序（agent / 脚本）用 `Authorization: Bearer wt_…`，token 存在 `api_tokens`，只认 sha256；只读 token 只能 GET。走 token 写入的消息 `via = 'agent'`，网页上带标记。
- 会话是 cookie（`wt`，HttpOnly，SameSite=Lax，90 天）。同一设备不清 cookie 就一直有效；换设备或清 cookie 需要重新收验证码。
- 验证码只存 `scrypt` 哈希；同一邮箱 60 秒一次、每小时 5 封，同一 IP 每小时 20 封。

## HTTP 接口

页面：`/`（单页应用，前端用 hash 路由 `#/c/<channelId>/t/<topicId>`）。

| 方法与路径 | 作用 |
|---|---|
| `GET /api/health` | 健康检查（不需要登录） |
| `POST /api/auth/email/code` | 发登录验证码（不需要登录） |
| `POST /api/auth/email/login` | 邮箱 + 验证码登录；邮箱必须在白名单里 |
| `GET` / `POST /api/invites`、`DELETE /api/invites/:email` | 白名单管理（仅管理员） |
| `POST /api/logout` | 退出 |
| `POST /api/me/logout-all` | 退出所有设备（清空自己的全部会话） |
| `GET /api/topics/:id/export.md` | 把话题连同回复、附件导成 Markdown |
| `GET` / `POST /api/me/tokens`、`DELETE /api/me/tokens/:id` | API token 管理（明文只在创建时返回一次） |
| `PATCH /api/me` | 改自己的昵称与个性签名 |
| `POST` / `DELETE /api/me/avatar` | 换 / 删自己的头像（客户端裁成 256 方形 JPEG） |
| `GET /api/avatars/:id` | 取成员头像 |
| `GET /api/users/:id` | 名片：资料 + 消息数 / 话题数 |
| `GET /api/users/:id/activity?weeks=26` | 近 N 周每天发言数，供热力图 |
| `POST /api/me/email/code` / `POST /api/me/email` | 给已有账号绑登录邮箱 |
| `GET /api/state` | 当前用户、全部频道、成员列表、是否还需初始化 |
| `POST /api/channels`、`PATCH /api/channels/:id` | 新建 / 改名频道 |
| `GET /api/channels/:id/topics` | 频道内话题 |
| `POST /api/channels/:id/topics` | 新建话题（可带开场消息） |
| `GET /api/topics/:id?before=<messageId>` | 话题头部与一页消息（倒序取 150 条） |
| `POST /api/topics/:id/messages` | 发消息；带 `reply_to` 时服务端归到根消息，返回的 `replyTo` 是根 |
| `GET /api/messages/:id` | 单条消息（附件上传后局部刷新用） |
| `PATCH /api/messages/:id`、`DELETE /api/messages/:id` | 编辑 / 删除自己的消息 |
| `PATCH /api/topics/:id` | 改话题标题、归档 / 取消归档（创建者或管理员） |
| `POST /api/messages/:id/files?name=<名字>` | 上传附件（请求体是文件原始字节，不用 multipart） |
| `GET /api/files/:id?inline=1` | 下载 / 内联显示附件 |
| `GET /api/events` | SSE，推送新消息、消息编辑、附件、话题变更 |
| `GET /api/search?q=` | 搜索消息与话题（LIKE，够用即可） |

## 文本格式

消息正文是「极简 Markdown + LaTeX」：

- 行内公式 `$…$` 与 `\(…\)`，独立公式 `$$…$$` 与 `\[…\]`，由本地 KaTeX 渲染。
- `$` 与公式之间可以有空格（`$a \le b $` 也认）。为了避免把 `$5 and $10` 这类文字当成公式，含中文或带空格的普通词句不算公式；判断规则在 `src/md.mjs` 的 `looksLikeMath`。
- 代码 `` `…` `` 与 ``` 围栏代码块 ```。
- `**粗体**`、`*斜体*`、`~~删除线~~`、`[文字](链接)`、裸 URL 自动成链。
- 不做表格、不做嵌套列表、不做图片外链——图片请直接上传附件。

## 存储布局

```
data/wetalk.db            SQLite（WAL）
data/files/<sha 前两位>/<sha256>   附件内容，按内容寻址
```
