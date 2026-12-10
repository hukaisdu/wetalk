# wetalk

一个极简的学术讨论区：频道套话题，话题就是一个聊天界面，能放文件。像 Slack、Mattermost，但只保留两件事——**聊天**和**传文件**。

单进程、零依赖：后端 `node:http` + `node:sqlite`（Node 22 起自带），前端原生 JS，公式用本地 KaTeX。没有 npm 包、没有构建步骤、没有独立的数据库服务，`node src/server.mjs` 就是全部。

## 三个概念

```
频道 channel ──┬── 话题 topic ──┬── 根消息 root ──┬── 回复 reply（只有一层）
               │                │                 └── 附件 attachment
               │                └── …
               └── …
```

- **频道**：左栏一列，例如「论文讨论」「组会」「课程」。所有成员都能看所有频道。
- **话题**：频道里的一条讨论串，有标题，按最近回复时间倒序。
- **对话块**：一条根消息 + 它下面的全部回复，界面上一张可折叠的卡片。回复只有一层——再深就该另起话题了。
- **附件**：挂在消息上的文件，按内容 sha256 存盘，同一个文件只存一份。

## 能做什么

- **讨论**：频道 → 话题 → 对话块；就地回复；`@成员` 提及；`[[话题标题]]` 直接链到另一个话题。
- **内容**：Markdown、代码块、`$…$` 与 `$$…$$` 公式、拖拽或粘贴上传、图片内嵌、PDF 在新标签页打开、整个话题导出成 `.md`。
- **找人**：全文搜索（`Cmd/Ctrl+K`）；名片显示发言数、加入时间和近 26 周发帖热力图。
- **秩序**：邮箱白名单邀请，站长 / 管理员 / 可邀请 三档权限；置顶、归档、合并频道、跨频道移动话题；太久没动静的自动归档。
- **实时**：SSE 推送，别人发消息不用刷新。
- **邮件**：验证码登录、邀请通知、每晚日报（自愿订阅）。
- **助手**：话题里 `@大开门` 让模型回答，用你自己的 API key 和额度。
- **给 agent 用**：网页上建 API token，配一个 MCP 服务，6 个工具读写站内内容。

刻意没做：私有频道、通知与提醒、表情回应、已读回执、编辑历史、富文本编辑器、机器人框架。

## 为什么这么设计

- **三层，没有第四层**。回复只有一层，不再往下嵌套——再深就该另起话题了。
- **零依赖**。`node:http` + `node:sqlite` + 原生 JS 前端，没有 npm 包、没有构建步骤、没有框架，也就没有 `npm install` 和依赖升级要管。
- **配色**：浅灰画布 + 白面板 + 微信绿强调色，头像和频道标记用饱和色块；只有浅色一套，不跟随系统深色模式。
- **数学公式**：`$x^2$`、`$$\Delta \to \Gamma$$` 由本地 KaTeX 渲染，离线可用，消息正文不发给第三方。
- **学术场景的小事**：代码块、引用回复、PDF 直接看、中文搜索、话题导出成 Markdown。

## 快速开始

需要 Node.js ≥ 22.5（`node:sqlite` 从这里开始自带）。

```bash
npm start            # 等价于 node src/server.mjs
```

打开 <http://127.0.0.1:8770>，用**邮箱 + 验证码**登录。**第一个登录的人成为站长**；之后只有白名单里的邮箱能登录。

没配 SMTP 时是开发模式：验证码不发邮件，直接打印在服务器控制台，也写进 `data/outbox.log`。

换端口或让局域网访问：

```bash
PORT=9000 HOST=0.0.0.0 node src/server.mjs
```

### 先看看效果

服务开着，另开一个终端：

```bash
node test/seed.mjs
```

会灌入示例频道、话题、带公式和附件的消息。作者是 `zhangsan` / `lisi` / `wangwu` / `zhaoliu` 四个历史账号——它们不能登录，只用来显示作者；你第一次邮箱登录会另建一个站长账号。想从零开始就 `rm -rf data`。

## 登录与成员

- **邮箱验证码**：填邮箱 → 「获取验证码」→ 6 位数字（10 分钟有效，可试 5 次）→ 登录；首次登录即建号。
- **只支持邮箱验证码**，没有用户名密码登录。
- **会话**：cookie 有效期 90 天。同一台设备、没清 cookie 就直接进；换设备或清了 cookie 就要重新收验证码。丢了设备，在「编辑资料 → 退出所有设备」。
- **白名单**：只有名单里的邮箱能拿验证码、登录，不在名单里一律拒绝。移出名单会**立刻**吊销那个人已登录的会话，不只是挡住下次登录。
- **邀请**：管理员或拥有「可邀请」权限的成员，在「成员」弹窗里把邮箱加进白名单，对方会收到一封通知邮件。
- **三档权限**：
  - **站长**：第一个用邮箱登录的真人。`node test/seed.mjs` 建的演示账号不会占这个位置；能改站点设置、下载数据库备份；不能被降级。
  - **管理员**：置顶、合并频道、改别人的话题和内容、邀请成员。
  - **可邀请**：只能拉白名单，看不到站点设置。
- **白名单还是空的时候**：下一个用邮箱登录的人直接成为站长，并把自己的邮箱写进白名单，从此名单生效。
- **输错要等**：验证码连错会锁一会儿（5 秒、10 秒、20 秒……最多 5 分钟），按钮上倒计时。
- **限流**：同一邮箱 60 秒才能再发一次、一小时最多 5 封；同一 IP 一小时最多 20 封。
- 想验证 SMTP 配置：`node scripts/test-mail.mjs 你的邮箱@example.com`。

## 日常用法

### 组织内容

- **建频道**：左栏底部「新建频道」。
- **建话题**：频道右上「新话题」，可以顺手写第一段正文。
- **改名**：频道名、频道说明、话题标题后面都有「改名」（创建者或管理员）。
- **置顶**：管理员可以把频道或话题置顶，排在列表最前面。
- **合并频道**：管理员在频道设置里把 A 合并到 B——A 里的话题全部搬过去，A 自动归档、不再出现在频道栏；7 天内这些话题标着「从 #A 移入」。
- **移动话题**：创建者或管理员把话题挪到另一个频道，两个频道 7 天内都标出这次移动。
- **归档**：频道和话题都**不能删除，只能归档**。归档后只读，默认折叠在「已归档 N」里，点开可见；创建者和管理员可以取消归档。
- **自动归档**：超过 `maintenance.archiveDays`（默认 7）天没有新消息的话题、以及一直没有活话题的频道，每天凌晨自动归档一次。取消归档随时可以。

### 聊天

- **发送**：Enter 发送，Shift+Enter 换行。悬停消息可以「回复 / 编辑 / 删除」，删除是软删除，原消息变成占位。
- **对话块**：一条根消息 + 它的回复合成一个块，块尾一行「N 条回复 / 回复」。超过 2 条自动收起，点「N 条回复」展开；开合状态记在本机。别人往收起的块里回复时，计数前会冒出一个小圆点。
- **就地回复**：点块尾的「回复」，输入框长在最后一条回复之后，Enter 发出；页面底部的输入框只负责发新消息。
- **长消息折叠**：超过 3 行、又没人回复的消息，安静 `ui.quietHours`（默认 24）小时后折成前几行，点「展开」看全文。
- **提及**：`@登录名` 会记进这条消息的提及列表；`@ai` / `@大开门` 会叫出模型助手。
- **引用话题**：正文里写 `[[话题标题]]`，发出来就是指向那个话题的链接。
- **草稿**：底部输入框的内容按话题存在本机，切话题、刷新都还在，发送成功后清掉。
- **未读**：频道和话题上有小圆点；标签页标题会显示有几个频道有新消息，例如 `(3) WeTalk`，切到别的标签页也看得见。

### 文件

- **上传**：点「＋」选文件、直接拖进输入框、或粘贴截图——回复框和底部输入框一样。
- **上限**：单文件默认 60 MB，站长可在站点设置里改。
- **预览**：PDF 点开直接看；图片内嵌显示，点一下在站内放大（不跳新标签页）；其它类型下载。
- **导出**：话题右上角「导出」，把整个话题（含回复、附件链接）存成 `.md`，可以直接放进 Obsidian 之类的笔记里。

### 找东西

- **搜索**：左栏「搜索」或 `Cmd/Ctrl+K`，搜消息正文和话题标题。
- **名片**：点任意头像或名字打开——头像、昵称、@登录名、加入时间、个性签名、发言数与近 26 周活跃热力图。点自己的名片进「编辑资料」可以改昵称、写签名、上传头像（浏览器里按正方形居中裁切，缩到 256×256 再上传），也能建 API token。

### 配色

左栏底部「配色」按钮，点一下换一套强调色：微信绿（默认）→ 蓝 → 紫 → 橙 → 青。选择记在这台设备上，而且 `localStorage` 按域名隔离——同一个浏览器开几个站点，各自一套颜色，一眼分得清是哪个站。

只换强调色（按钮、链接、选中态、未读点、logo 方块），画布和文字保持中性灰，所以每套都还是原来那个对比度。

## 站点设置（站长）

左栏「站点设置」只有站长看得到。值存在库里，改完立刻生效，不用重启。

| 分组 | 项目 |
|---|---|
| 站点 | 站点名；对外地址（邮件里的链接用它，不填就用请求的 Host）；侧栏外链名称与地址（留空则不显示） |
| 邮件 | SMTP 服务器、端口、登录名、密码/授权码、发件人、是否 465 直连 TLS；带「已配置 / 未配置」标记和「发测试邮件」 |
| AI | 接口地址、模型名、API Key、每人每天提问上限；带「测试模型」 |
| 行为 | 多久没动静自动归档（天，默认 7）、日报几点发（0–23，默认 21）、长消息安静多久折叠（小时，默认 24）、单文件上传上限（MB，默认 60） |

底部还有「下载数据库备份」，只给站长。

## AI 助手 @大开门

论坛本身不接模型。接口要 OpenAI 兼容的 `chat/completions`，默认模型名 `deepseek-chat`，额度算你自己的。

- 在话题里 `@ai` 或 `@大开门` 提问，它读这个话题最近 30 条消息作答，400 字以内，以 `ai` 账号（显示名「大开门」）发在话题里。
- 每人每天 30 次，上限在站点设置里改；超了就不回答。
- 回答是模型生成的，可能出错——它的签名里写着这句话。
- **启用条件是启动时的 `SUMMARY_API_URL`**。在站点设置里填 `ai.url`、`ai.key` 可以让设置页显示「已配置」，「测试模型」也会通过，但 `@ai` 目前不会真的作答——这条判断只认环境变量，见「已知边界」。

## 每日摘要

- 左栏「订阅日报」按人开关，需要账号绑了邮箱。
- 每天 `digest.hour`（默认 21:00）发一封：这段时间的新消息，按话题分组，最多 30 条，每条带直达链接。时间点按上次发送算，重启会重算。
- 管理员可以调 `POST /api/digest/run` 立刻发一次，响应里带预览。

## 配置

环境变量只是默认值；站点设置里存进库的值优先。

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8770` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；要让局域网访问设为 `0.0.0.0` |
| `WETALK_DATA_DIR` | `./data` | 数据目录（SQLite + 附件） |
| `WETALK_MAX_UPLOAD_MB` | `60` | 单个附件上限 |
| `WETALK_BASE_URL` | 空 | 站点地址，用在邀请邮件和导出的附件链接里；不填就用请求的 Host |
| `WETALK_SMTP_HOST` | 空 | SMTP 服务器；不填就是开发模式（验证码只打印） |
| `WETALK_SMTP_PORT` | `465` | 端口；465 走隐式 TLS，587 走 STARTTLS |
| `WETALK_SMTP_USER` | 空 | SMTP 登录名 |
| `WETALK_SMTP_PASS` | 空 | SMTP 密码 / 授权码 |
| `WETALK_SMTP_FROM` | 同 USER | 发件人 |
| `WETALK_SMTP_SECURE` | 按端口 | `1` 强制隐式 TLS，`0` 强制明文 + STARTTLS |
| `SUMMARY_API_URL` | 空 | `@大开门` 用的模型接口；不填就不启用 |
| `SUMMARY_API_KEY` | 空 | 上面那个接口的 key |
| `SUMMARY_MODEL` | `deepseek-chat` | 模型名 |

## 数据与备份

```
data/wetalk.db               SQLite 数据库（WAL 模式）
data/files/<两位>/<sha256>    附件内容，按内容寻址，同名文件只存一份
data/avatars/<两位>/<sha256>  头像
data/outbox.log              开发模式下的验证码与邮件
```

备份用现成的脚本（数据库取 `VACUUM INTO` 快照，不用停服务）：

```bash
npm run backup                  # → backups/wetalk-YYYYMMDD-HHMMSS.tar.gz，默认留最近 7 份
WETALK_BACKUP_DIR=/mnt/bk npm run backup
```

恢复：停服务，`tar -xzf backups/wetalk-xxxx.tar.gz -C ./data`，再启动。

附件在删消息时会一起清掉；历史上留下的孤儿可以用：

```bash
npm run gc                      # 清掉没人引用的文件行和磁盘 blob
node scripts/gc.mjs --dry       # 只看会删什么
```

站长也可以在网页上「站点设置 → 下载数据库备份」直接拿一份 `.db`。

cron 例子（每天 3 点备份，每月 1 号清理）：

```cron
0 3 * * *   cd /opt/wetalk && npm run backup
0 4 1 * *   cd /opt/wetalk && npm run gc
```

## 给 agent 用（MCP）

论坛本身不接模型：agent 通过 MCP 读写这里，模型和额度算各人自己的。

1. 网页「编辑资料 → API token」建一个 token。只读用于检索和总结；要发消息才勾「允许发消息」。建完会给你一段**可以直接粘给 agent 的话**（含下载脚本、配置、验证三步），复制过去就行。
2. 在客户端里加一个 stdio MCP 服务：

**Claude Code**

```bash
claude mcp add wetalk --scope user -e WETALK_TOKEN=wt_… \
  -- node /path/to/wetalk/scripts/mcp.mjs
```

**Codex**（`~/.codex/config.toml`）

```toml
[mcp_servers.wetalk]
command = "node"
args = ["/path/to/wetalk/scripts/mcp.mjs"]
env = { WETALK_TOKEN = "wt_…" }
```

**GLM / Kimi**：同样是 `command` + `args` + `env` 三件套，填进各自的 MCP 配置。
**DSH**：在它的 MCP 设置里加一个 stdio 服务，命令同上。

脚本不用自己拷：站点上就能下。

```bash
mkdir -p ~/.local/bin
curl -fsSL https://talk.example.com/mcp.mjs -o ~/.local/bin/wetalk-mcp.mjs
```

服务在别的机器上时，`WETALK_URL` 改成那个地址（默认 `http://127.0.0.1:8770`）。

工具一共六个：`list_channels`、`list_topics`、`read_topic`、`search`、`post_message`、`get_file`。

- 走 token 发的消息，网页上会带一个 `agent` 标签。
- token 只继承成员权限：不能归档、不能邀请、不能改别人的东西。
- 只读 token 发消息会直接 403；每个 token 每分钟最多 120 次读、20 次写。
- 撤销 token（或者把邮箱移出白名单）立刻失效。

一句能直接用的提示词：

> 用 wetalk 的 search 找组里讨论过 boomerang 的消息，读相关话题，总结成三条结论并标出是哪条消息说的。

## 部署

单进程，建议放在 nginx 后面。注意 SSE 需要关掉代理缓冲，否则新消息不会实时到达。

```nginx
server {
  listen 443 ssl http2;
  server_name talk.example.com;
  client_max_body_size 60m;          # 比上传上限大一点

  location / {
    proxy_pass http://127.0.0.1:8770;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;             # SSE
    proxy_read_timeout 3600s;
  }
}
```

发信要注意：不少云厂商封了 25 端口，465/587 一般可用；如果发不出信，先用 `scripts/test-mail.mjs` 确认是本机网络问题还是账号问题。

systemd：

```ini
[Unit]
Description=wetalk
After=network.target

[Service]
WorkingDirectory=/srv/wetalk
ExecStart=/usr/bin/node src/server.mjs
Environment=HOST=127.0.0.1 PORT=8770
Restart=always
User=wetalk

[Install]
WantedBy=multi-user.target
```

### 升级

把部署目录放成仓库的检出，升级就是拉代码加重启。数据目录（`data/` 或 `WETALK_DATA_DIR`）不在仓库里，不会被覆盖：

```bash
cd /srv/wetalk
git pull --ff-only
sudo systemctl restart wetalk
```

新加的字段会在启动时自动补列（`src/db.mjs` 的 `ensureColumn`）；改列名、删列、回填数据这类要自己写迁移。升级前跑一次 `npm run backup` 更稳。

## 代码结构

```
src/server.mjs   HTTP 路由、会话、上传、SSE、定时任务（一个文件看完整个后端）
src/db.mjs       建表、查询封装
src/mail.mjs     手写的 SMTP 客户端（零依赖），没配 SMTP 时打印验证码
src/auth.mjs     会话令牌
src/md.mjs       消息渲染：先转义再插入自己生成的标签，公式留给前端 KaTeX
public/          前端单页：index.html / app.js / style.css / vendor/katex
scripts/mcp.mjs  给 agent 用的 stdio MCP 服务
test/smoke.mjs   端到端测试（自己起服务、走完整流程）
test/seed.mjs    演示数据
NOTATION.md      名词表：channel / topic / message / attachment 与接口约定
```

## 测试

```bash
npm test
```

会起一个临时服务、用完即删，覆盖注册登录、白名单与角色、频道话题消息、Markdown 与公式、引用、编辑、上传下载、SVG 不内联、SSE 推送、搜索、日报、`@ai`、站点设置、权限与路径穿越。当前 155 项全过。

## 已知边界

- 所有成员都能看所有频道，没有私有频道；成员管理靠邮箱白名单。
- 搜索是 `LIKE` 子串匹配，够一个课题组用，不适合几万条以上的语料。
- 频道和话题没有删除功能，只能归档；归档是只读，不回收磁盘上的附件内容（内容寻址，可能被其它消息共用）。
- 会话 90 天有效，没有「记住我」以外的选项。
- `@大开门` 是否启用只看启动时的 `SUMMARY_API_URL`，不看站点设置里的 `ai.url`——两者不一致时，设置页显示已配置但不作答。
- `@大开门` 依赖外部 HTTP 接口，接口不可用时它只会回一句调用失败；它没有工具调用能力，不能替你建话题或改文件。
- 日报是纯文本邮件，只有最近这段时间的标题和摘要，翻历史还是去站里。

## 许可

MIT，全文见 [LICENSE](LICENSE)。

`public/vendor/katex/` 是 KaTeX 0.16.11，同为 MIT，版权与许可全文见
[public/vendor/katex/LICENSE](public/vendor/katex/LICENSE)。
