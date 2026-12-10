# Croli 插件实现与验证

## 架构

```text
DSH / 其他 OpenAI 客户端
  → magpie
  → CroliAuthPlugin
  → https://ds.croli.net/v1
  → Croli 上游路由
```

插件由 `MYCF711/magpie-plugin-scaffold` 的 `create.mjs` 生成，保留九项钩子、通用模块、检查器与测试结构。

- `index.mjs`：只负责装配 config/auth/models/usage/checkin/chat.headers。
- `src/croli.mjs`：网关目录、一次性导入、额度读取和请求转发。
- `src/croli-account.mjs`：Clerk 续期、每日任务、真实对话完成上报与邀请缓存。
- `scripts/verify-live.mjs`：只接受环境变量中的 Key，独立验证各模型的流式请求。
- `scripts/verify-account.mjs`：真实签到状态、每日任务和公开邀请链接验收。

## 凭证边界

### 纯 API Key

宿主直接保存 `{ type: "api", key }`。这是推荐路径：没有 `authorize()`、没有网络、没有 OAuth 刷新。

### 一次性导入

`auth.methods[0]` 使用脚手架的本机客户端导入形态：

1. `authorize()` 立即返回 `opened: true`，不等待网络。
2. `callback()` 读取一次 Croli `auth.json` 的 Clerk access token。
3. 用 `GET https://api.croli.net/relay/api/relay/search` 换取至少覆盖一个已知可用模型的 `sk`（不再绑定具体模型名）。
4. 宿主保存 `{ type: "oauth", access: <sk>, refresh: <Clerk refresh token>, expires: <ms> }`。
5. 聊天只使用 `sk`；账户 JWT 用于积分、签到、每日任务和邀请。

`refresh()` 通过 `https://clerk.croli.net/oauth/token` 的公共客户端表单续期，只发送 `grant_type`、`client_id`、`refresh_token` 三项。新 refresh token 非空就替换，否则保留旧值；同账号 single-flight。遇到 `invalid_grant` 时，仅在本机登录文件提供了不同 token 的情况下重试一次，用于兼容官方客户端已经轮换 token 的场景。刷新成功后会先把新 access/refresh token 原子写回本机 Croli `auth.json`，再换网关 Key；relay 临时失败时保留旧 `csk_` Key，避免一次性 refresh token 因宿主没来得及落盘而永久失效。网络错误不会误删账号。

纯 API Key 不进入刷新链，聊天始终不依赖官方客户端进程。网关目录没有返回 `sk` 的 TTL；Key 被吊销或轮换时，重新导入即可。

### 浏览器登录

`auth.methods[3]` 走官方桌面同款 OAuth + PKCE：本机 `127.0.0.1:<随机端口>/callback` 收一次性回调，`opened: false` 交给 magpie 用系统默认浏览器（Edge / Chrome）打开授权页。回调由 `src/oauth-pkce.mjs` 的 `startLoopback` 处理（Host / state / CSP / 超时校验），不使用 CDP 拦截，也不另起临时浏览器 profile。

`auth.methods[1]` 在同一个 loopback 前面加一个本机引导页 `http://127.0.0.1:<随机端口>/`（10 分钟有效）：页面只给两个链接——官方邀请页 `https://www.croli.net/invite/?code=<码>` 与 Clerk 授权 URL，无脚本、CSP `default-src 'none'`。`beginCroliInviteOAuth` 只接受官方邀请地址，外部 origin / 非 https / 空码 / 凭据形状一律拒绝；令牌与网关 Key 的换取与 `auth.methods[3]` 共用一条路径，登录方式记为 `browser-oauth-invite`。

## 提示词与请求原样性

`forwardRequest()` 只做这些事情：

- 设置网关 Bearer Key 和官方客户端的 Firefox 140 User-Agent。
- 把 `croli/<model>` 还原成上游 `<model>`。
- 流式请求默认补 `stream_options.include_usage: true`。
- 校验目标 URL，拒绝把 Key 发往非 Croli 地址。
- 按网关要求计算设备签名（实现见 `src/device-sign.mjs`），补齐
  `x-croli-device-id / x-croli-timestamp / x-croli-nonce / x-croli-signature` 四个头；
  外部传来的旧设备头一律丢弃后重签。

它**不会做**这些事情：

- 不添加 system/developer/instructions/prompt。
- 不删除调用方的 system prompt。
- 不改 messages、tools、tool schema、additionalProperties。
- 不启动 DeepSeek ACP、Croli Agent 或任何子进程。
- `forwardRequest()` 不读取流式响应体；只有开启每日任务时，外层才附加终止标记检测并逐块透明转发。

`tests/croli.test.mjs` 用捕获的上游请求逐项锁定这些边界。

开启自动签到后，`trackConversation()` 只在两种情况下上报任务：非流式在 clone 中确认 choices，或 SSE 字节流完整 flush 且出现 `[DONE]` / `finish_reason` / `stop_reason` / `message_stop`。截断流不算完成。SSE 包装只逐块透传，不修改内容、不缓冲整段内容；关闭开关或纯 API Key 时返回原 Response。

## 每日任务与邀请

- `GET /credits/v1/ops/home` 读取 `daily-checkin`、`daily-first-chat` 和一次性任务。
- `POST /credits/v1/ops/checkin` 只带真实 `taskId`，按 `alreadyCheckedIn / creditsAwarded / streak` 映射结果。
- `POST /credits/v1/ops/events` 使用账号指纹与周期组成幂等 eventId，metadata 只有 `source` 和 `model`，没有 token。
- `POST /credits/v1/invite/code` 固定 `{rotate:false}`；官方稳定分享地址为 `https://www.croli.net/invite/?code=<code>`。
- 邀请缓存位于 `~/.cache/magpie/croli-invite-<账号指纹>.json`，只保存 code、URL、奖励与完成统计。账号索引只保存稳定 uid 的散列文件名与首次/最近见到时间，不保存显示名或 token。
- 默认 `invite_preferred=true`：`inviteSource` 下拉把 Magpie 首选 uid 排在第一项，也可选 `latest`、其他稳定 uid 或 `manual`。选择写入独立 `croli-invite-source.json`，不保存 token；关闭开关时直接使用最新账号。
- 「使用邀请链接注册并导入」在 `ask()` 中按所选 uid 调 `ensureInvite()` 取该账号自己的码并记住选择，`authorize(undefined)` 复用同一快照，零出站。手动分支才显示邀请码输入，预留码与账号选择分文件保存。`authorize()` 返回本机引导页（`opened: false`，magpie 用默认浏览器打开）：先开官方邀请页登录 / 注册，再点「继续」走 OAuth 授权导入。邀请关系只在用户于官方邀请页登录成功时由页面自己 `POST /api/invite/claim` 建立；插件不代发 claim，也不调绑定端点。仅新注册账号有效，已有账号用「用浏览器登录」。

### 多账号时的本机登录文件归属

官方客户端的 `auth.json` 全机只有一份。登录第二个账号后，这份文件属于**新账号**；
老账号在它身上既不能读也不能写。`desktopSessionOwnedBy()` 回答的就是这个问题
（读文件里的 `access_token` 的 `sub` 与账号 `metadata.userId` 比对）。

- 属于本账号，才允许花掉一次性 `refresh_token`、才允许把轮换后的会话写回；
  否则写入会把别人的登录态改掉，而新 token 也未必落在自己的文件里。
- 没有可用续期材料时 `refreshAccount` 返回 `undefined`（保持原样、不续期），
  **不抛错**：模型调用走的是该账号自己的网关 Key，仍然可用；
  抛错会让宿主每 30 秒重试一次，把老账号反复打成失败。

「首选账号作为邀请源」与签到、Token 用量都显示完整说明，暂位于模型下方，三个开关在调用点实时读取。关闭邀请后自动使用最近账号，关闭签到后不执行签到或任务事件上报。Magpie 当前 `.plugin-options.top` 会撞上页头 `.top { height:46px }`，完整多行置顶需等待上游 #7353 修复。

## 模型元数据

| 模型 | 实际上游标识 | 上下文 | 输出 |
|---|---|---:|---:|
| `DeepSeek-V4.1-Flash` | `deepseek/deepseek-v4.1-flash-1017` | 1,048,576 | 384,000 |
| `gpt-6.1-sol` | `gpt-6.1-sol` | 1,050,000 | 128,000 |
| `gpt-5.6-sol` | `gpt-5.6-sol` | 1,000,000 | 128,000 |
| `gpt-5.6-luna` | `gpt-5.6-luna` | 1,000,000 | 128,000 |
| `claude-opus-5.5` | `group/auto-claude-opus-5-5`，响应头另标 OpenRouter Claude Opus 5.5 | 1,000,000 | 128,000 |
| `claude-sonnet-5` | `claude-sonnet-5` | 1,000,000 | 128,000 |
| `grok-4.6` | `x-ai/grok-4.6` | 500,000 | 450,000 |
| `gemini-4-argon` | `windsurf/gemini-4-argon-high` | 1,048,576 | 65,536 |

上下文与输出上限来自上游实时目录和官方文档，不是脚手架占位值。已实测的模型都识别了测试图中的 `MAGPIE`，因此显式声明 `capabilities.input.image: true`；`gpt-6.1-sol` / `gpt-5.6-sol` / `gpt-5.6-luna` / `claude-sonnet-5` 只实测了文本，上游标识按同 ID 透传、未单独抓包核对。静态表里仍保留 `gpt-6-luna` 和 `grok-4.6` 用于排序，但上游目录已下架，`fetchLiveModels` 会把它们过滤掉，不会出现在模型列表里。

`gemini-4-argon`（0.1.17，来自 PR #4）是唯一标了 `vision: false` 的条目：作者实测文本 200、带图请求网关连续 502，所以 `staticModels()` 只声明文本输入。这个字段只影响**声明**，不影响转发 —— 真要发图仍然会发出去，只是宿主不会再主动派图给它。

## 错误分类

- 纯网关 401：Key 失效，允许重新导入。
- 本机设备凭据缺失：400「未找到 Croli 设备凭据」，去装/登录客户端。
- 本机设备凭据损坏（凭据管理器里有，但解不成 PKCS#8）：400 可读文案，插件侧 `code: device_key_corrupt`，
  原始 OpenSSL 错误（`ERR_OSSL_*`）只在 `cause` 里；同样不标账号失效。
- 模型 400 且明确模型不可用：改 404，只搁置模型。
- 上游**明确停用这个账号**（`403/401` + `User has been banned` 一类）：改 **400 + `code: account_banned`**，
  原状态码留在 `x-magpie-vendor-status`。不落 401（会触发续期 / 换号）、不透传 403
  （不在宿主分流表里，会当普通错误继续重试）；只有「停用账号」这一条路，见 `ERROR-CODES.md` §3。
- 网络错误：503；超时：504。
- 额度 JWT 失效：只影响额度卡片，不把网关 Key 标记失效。
- 账户接口 `401 unauthenticated`（JWT 的 `exp` 还没到也可能出现）：**先按账号
  single-flight 续期一次、只重试一次**；仍失败才把结论交给上层，且文案说明
  「模型调用与网关 Key 不受影响」。这是一种受控自愈，不是静默重试 ——
  网络错误 / 5xx / 其它形状的 401 不触发它（不把抖动标成登录失效）。
- 400/422 的余额、渠道、模型、限流错误使用脚手架 `rewriteRefusal()`；其他响应和 SSE 原样返回。
- 上游 530 / Cloudflare error 1033 是 Croli 的 Cloudflare Tunnel 暂时不可达，属于上游网络故障，不是 Key、设备签名或插件错误；恢复后自动正常。

## 验证

```bash
npm test
node scripts/check.mjs
npm pack --dry-run
```

真实验证只给插件 `CROLI_GATEWAY_KEY`，同时把 `CROLI_AUTH_FILE` 指向不存在的路径：

```bash
CROLI_GATEWAY_KEY=<GATEWAY_KEY> CROLI_AUTH_FILE=<MISSING_FILE> node scripts/verify-live.mjs
```

验证结果保存在 `verification/live-results.json`（本机证据，不进仓库）：

- 各模型目录全部存在。
- 各模型流式请求均为 HTTP 200。
- 各答案都包含各自随机标识。
- 各响应都有 `[DONE]` 和 usage。
- 各实际上游模型标识与逆向结果一致。

图片证据见上级分析目录 `analysis/vision-probes.json`。

真实 Magpie 宿主复验使用 `node scripts/verify-host.mjs`，结果在 `verification/magpie-host-results.json`。`0.1.0` 初次装配时四个宿主流式请求全部成功；`0.1.1` 当前回归中 DeepSeek 恢复 200，GPT/Claude/Grok 分别遇到 OpenCode Go 的 5 小时额度 429，属于上游账户额度状态，不是插件装配失败。

新版登录记录为 `access=csk_...`、`hasRefresh=true`、`expires=<TIMESTAMP>`。今日签到与每日首聊均为 `claimed`，奖励正常入账；邀请 URL 作为独立 `aside` 窗口展示。积分接口偶发 429 时只影响额度读数，邀请窗口仍保留，聊天继续。

Clerk 刷新协议由 OIDC 配置、二进制证据和 mock 测试共同验证；没有为了测试而主动轮换当前真实 refresh token，避免与仍在使用官方客户端的会话发生不必要的竞争。

## 回滚

卸载插件不会修改 Croli 客户端：

```bash
magpie plugin logout croli
magpie plugin rm magpie-croli
```

如需撤销 API Key，在 Croli 侧重新生成/轮换网关 Key；本地删除账号只删除保存的副本。
