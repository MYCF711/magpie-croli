# 更新记录

## 未发布（本分支）

### 3. 采纳 Issue #19 的两条零成本建议（文档 / 注释）

来自 [Issue #19](https://github.com/MYCF711/magpie-croli/issues/19)（@hawkz3d）。
那条 issue 是经验贴，其中可执行的部分里，这两条**没有任何人为它付代价**，直接做：

- **`src/http.mjs` 的 `OFFICIAL_UA` 注释与值不符**：注释原文写「完整合法的 **Chrome** UA」，
  值却是 `… rv:140.0) Gecko/20100101 Firefox/140.0`（历史上确实是 Chrome/131，
  0.1.11 吸收二改维护版时换成了 Firefox，注释没跟着改）。改成如实描述，
  并把 Issue #19 附录 F.2 的实测一并写进注释：Node 的 fetch 会强制补
  `accept-language: *` 与孤立的 `sec-fetch-mode: cors`，头序是 Node 顺序 ——
  也就是说「声明 Firefox 却发星号 accept-language」这组不一致**能被静态检查区分出来**。
  同时写明取舍：目前没有上游据此判定的证据，所以不为「更像真的」去自写 `node:http`
  请求（要重做 keep-alive / 超时 / 流式 / abort，代价大于收益）；拿到证据再改。

- **README 补「设备私钥不要跨机拷贝」**：`device_id = sha256(未压缩公钥点)`，
  私钥决定设备身份。原文只说了「换机器重新登录即可」，没说「**不要**把私钥拷过去」——
  而跨机拷贝等于让同一台「设备」同时出现在两个地方，免费池的限额维度正是设备
  （上游原文 `Too many accounts have used the free model service on this computer`）。
  已补一节，并说明插件本身不做磁盘缓存、不落明文，请不要手动导出/导入这份凭据。

**未采纳的**（说明理由，不静默跳过）：

- **按 `process.platform` 派生 UA**：作者自己在 PR #18 里撤回了 ——
  `signInUserAgent()` 只被 2 处调用且被 `isSignInHost()` 门控（只对 Google 登录页），
  与业务 API 无关。判据不成立，不做。
- **给 `check-ua.mjs` 加平台一致性判据**：同上，前提已被证伪；加了等于把错误判据固化成门禁。
- **`check-ua.mjs` 把「查不到的」写进自述**：现状第 18–19 行已经写了
  「查不到的：UA 在运行期才拼出来、或从配置读的，静态扫描看不见」，作者附录 F 的建议
  已被覆盖，不需要再改。
- **把 Issue #19 的逆向结论整篇收进仓库**：`CONTRIBUTING.md` §三明确「不收经验之谈」，
  且 §二要求每条结论能追到官方锚点或标「补充」+ 带判据。issue 留着比搬进仓库好维护。



**两处改动：停止谎报每日首聊；把「账号封禁」从「登录失效」里分出来**

> 来自 [PR #18](https://github.com/MYCF711/magpie-croli/pull/18)，作者
> [@hawkz3d](https://github.com/hawkz3d)（Co-authored-by 已记入提交）。
> 背景与实测数据见 [Issue #19](https://github.com/MYCF711/magpie-croli/issues/19)。
> 两处都先在本地复现再合入；第 2 处作者只交了函数本体、**没有接入调用点**，接入与测试由维护者补。

### 1. 签到不再顺手上报「已完成对话」

`checkin()` 成功后会额外调用 `recordDailyConversation(auth, "croli-checkin", {})`，
向 `/v1/ops/events` 发一条 `agent_turn_completed`。原注释写明了动机：
「上游给模型接口加了设备签名门槛后，真实对话可能拿不到，签到后顺手把当天任务结掉」。

问题在于：**用户当天可能一句话都没说**，插件仍向上游上报「完成了一次对话」。
上游按账号维度做处置时，这类事件的性价比是负的 —— 谎报一次是自曝，谎报 N 天是递证据。
（PR 说明里「已把 `eventId` 前缀与 `metadata.source` 洗成中性 `client-`」这一条**与代码不符**：
现网仍是 `magpie-croli-<fingerprint>-<periodKey>` 与 `source: "magpie-croli"`。
不影响结论，但别按那句去理解现状。）

现在只保留真实路径：`loader` 里 `trackConversation` 确认流出现终止标记后才上报。
拿不到就如实不报。`checkin` 的 option 文案同步改成「签到本身不会触发首聊上报」。

### 2. `403` / `401` 里区分「账号被停用」与「登录失效」

新增 `CODES.accountBanned`（`account_banned`）、`classifyAccountError(status, body)`
与 `accountBanResponse(res)`。

**为什么不并进 `sessionExpired`**：封禁是账号级处置，重新登录无效；会话过期重登录有效。
两者修复方向相反，合并后宿主会拿「重新登录」去修一个修不了的问题。

**为什么落 400 而不是透传 401 / 403**：`ERROR-CODES` §2 里没有 403 这一行 ——
原样透传等于「按普通上游错误处理」，对一个再也不会好的账号继续重试；
401 会触发宿主凭据续期或换号，同样是徒劳。400 的宿主语义是
「不换号、不换模型、原样透出」，正是这里要的。原状态码留在 `x-magpie-vendor-status` 供诊断。

识别要点（作者实现，逐条复核通过）：
- 主体限定（`user` / `account`）＋ 明确 `has been / is / was banned` 紧邻匹配；
- 排除三类误判：引号包裹的示例句、`quote:` / `例如` 等引用语境前缀、
  `banned from this model / the free tier` 这类模型级 / 套餐级范围限定；
- 支持 `new_api_error: <payload>` 包装与结构化 JSON（递归收集字符串叶子）；
- 中文措辞（`用户/账号…已被封禁`）。

**维护者补的部分**：作者版 `classifyAccountError()` 全仓**零调用点** ——
`forwardRequest()` 没改过（`git diff` 为空），宿主永远看不到 `account_banned`。
现在由 `accountBanResponse()` 接在 `forwardRequest()` 里、排在 `rewriteRefusal()` 之前，
并补齐 `ERROR-CODES.md` §3 词表行与 `check-error-codes.mjs` 的词表同步
（不加的话 R2「code 必须来自词表」会红）。

测试：
- 作者原样保留：`tests/http.test.mjs`（`classifyAccountError` 导入）、
  `tests/daily-event.test.mjs` 4 例（签到零事件 / 延迟型零事件 / 关闭时零请求 / 纯 Key 零请求）。
- 维护者另补两文件：`tests/daily-event.test.mjs` +1 例
  （真实流带终止标记 → 恰好 1 次上报；作者 4 例只证明了「签到不许发」，
  把 `trackConversation` 整段删掉仍全绿 —— 已用变异测试确认，属半个门禁）、
  `tests/account-banned.test.mjs` 6 例（接入路径 + 与真登录失效 / 模型级 / 客户端门槛的互斥）。

验证：`node --test` → **485/485**；
`check.mjs` / `check-ua.mjs` / `check-error-codes.mjs` / `check-docs.mjs` 均退出 0。

> 说明：本分支**不含**按平台派生 User-Agent 的改动。那份改动依据的是
> 「官方 Linux 端按 `process.platform` 选 UA」这一判据，事后取证发现该判据不成立
> （`signInUserAgent()` 只被 2 处调用且被 `isSignInHost()` 门控，其中一处带
> `types: ["mainFrame"]`，只作用于登录页主框架，与业务 API 无关），已撤回。

## 0.1.18 — 2026-12-06

**修 0.1.11 引入的回归：没有设备凭据的机器上，请求根本发不出去**

这条是核对 #5 时发现的，比 0.1.17 那两条都严重。

0.1.11 把设备签名接进转发链路时用的是「读不到凭据就抛错」：

```js
Object.assign(headers, deviceSignHeaders({ ... }))   // 读不到 → 抛 croli_device_credential_missing
// 被 catch 成 errorResponse(..., 400, invalid_request)
```

于是**这台机器上没有 `secret:free-device-key.croli` 时，请求一次都没发到上游**，
用户看到的是插件自己编的 400「未找到 Croli 设备凭据」。命中范围是所有 macOS / Linux，
以及没装官方客户端的 Windows —— 也就是说**大部分 Mac 用户聊天是完全不能用的**。

而 0.1.7（还没有设备签名）发的是不带那四个头的请求，**#5 的反馈者正是在 macOS + 0.1.7
的状态下报告「模型仍可调用」** —— 说明上游对这些账号并没有强制验签。把「本地直接拒绝」
换成「照 0.1.7 发出去」，严格好于现状。

### 改了什么

- 新增 `deviceHeadersOrEmpty()`：`croli_device_credential_missing` → 返回 `{}`（不签名照发）；
  **其余错误（含 `device_key_corrupt`）照旧抛**，因为那是 0.1.12 有意做的可读文案，
  用户重开客户端登录一次就能修好，静默忽略只会把可诊断的状态藏起来。
- 两个调用点都改用它：`fetchLiveModels()` 与 `forwardRequest()`。
- 真被上游拦住时拿到的仍是上游原文，会被 `status.mjs` 识别成 `croli_device_gate`
  并降级成模型级 404 —— 只搁置这个模型，不把账号标成登录失效，渠道组能落到下一个供应商。

### 为什么现在才是对的

| 状态 | 0.1.10 及以前 | 0.1.11–0.1.17 | 0.1.18 |
|---|---|---|---|
| 有设备凭据 | 不签名，上游决定 | 签名 | 签名 |
| 没有凭据（Mac/Linux/裸 Windows） | **不签名，上游决定（能用）** | **本地 400，请求不出门** | **不签名，上游决定（回到能用）** |
| 凭据损坏 | 不签名 | OpenSSL 原始码 → 0.1.12 起可读文案 | 可读文案（不变） |

### 测试

+2（474 通过 / 0 失败）：
- 没有凭据时 `forwardRequest` 必须真的发出请求、带 `authorization`、且**不带**任何 `x-croli-device-*`；
- 签名函数本身仍然对「没有凭据」抛 `croli_device_credential_missing`（退化发生在转发层，
  不是把错误吞进签名函数里）。

### 未验

仍然**没有在真实 macOS / Linux 上跑过**，也没有真实设备私钥。这次的判断依据是
「0.1.7 不签名时 Mac 用户聊天可用」（#5 的现场报告）+ 本地注入 `CROLI_DEVICE_KEY_DISABLE=1`
验证请求确实发出且不带设备头。上游对无签名请求的真实反应，需要一台实际机器复验。

## 0.1.17 — 2026-12-06

**吸收 PR #4：实测可用的 `gemini-4-argon`（只声明文本）；macOS 一次性导入能找到桌面版登录态**

感谢 [@Rick-Hlp](https://github.com/Rick-Hlp)（PR #4）。两条都先在本地复现再合入。

### `gemini-4-argon`（作者实测，本仓库未复验网关）

- 作者的实测记录：2026-11-22 账号 `GET /v1/models` 返回它，文本请求 HTTP 200（上游回显
  `windsurf/gemini-4-argon-high`）；带图请求网关**连续两次 `502 Bad gateway`**。
  这是事实陈述，采纳。**没有把它标 `free`** —— 上游没有给「这个模型免费」的计费声明，
  而 `rate: 0` / 「实测能调通」都不构成免费依据（[AGENTS 坑表第 2 条](./AGENTS.md)）。
  条目照旧 `free: false`，试用额度用完一样进积分。
- 因此新增 `vision: false` 这一个 spec 字段，`staticModels()` 读它：这类模型
  `modalities.input` 只写 `["text"]`、`capabilities.attachment` / `input.image` 为 `false`，
  不让宿主把图片派给它（它会 502，而不是给出可读的「不支持图片」）。其余模型不变。
- 窗口 1,048,576 / 65,536 与 magpie 模型库 `google/gemini-4-argon` 一致（本机模型库核对过）。
- 同一份 `/v1/models` 里另外几条作者实测仍不可用，**故意不加**：`claude-fable-5-2` 与
  `deepseek-v4-flash` 回 400「isn't included in OpenCode Go」，小写 `deepseek-v4.1-flash` 回 400
  区域限制；`claude-sonnet-5.5` / `claude-haiku-5.5` / `gpt-6.1-terra` / `gpt-6-sol` 回
  `503 No available channel ... under group default`，`gpt-6-astra` 回「价格尚未配置」。

### macOS 一次性导入（本仓库独立复核过路径逻辑，未在 Mac 上跑）

- `defaultCroliAuthFiles(env, platform)`：darwin 上补
  `~/Library/Application Support/Croli/auth.json`（Electron userData），排在 `~/.config/croli/auth.json`
  之前。`platform` 默认 `process.platform`，便于测试。这是 issue #3 的直接原因。
- **只修了「找不到路径」这一半。** macOS 上设备签名仍然不可用：`readCredentialFromWindows()`
  在非 win32 直接返回 `null`，`deviceSignHeaders()` 于是抛 `croli_device_credential_missing`。
  也就是说 Mac 用户现在能导入、能列出静态表，但网关请求仍会被上游按旧客户端拒。
  这条没有在 #3 里被当成已修，见 issue #3 的回复。

### 合入时本仓库改了什么

- 作者分支的基线早于设备签名（0.1.11）。他的 `fetchLiveModels` 用例没传 `deviceIdentity`，
  合到主线会因为本机取不到凭据而抛 `croli_device_credential_missing`（本机确实没有该凭据）。
  按主线既有写法补上 `deviceIdentity: TEST_IDENTITY`。
- relay 用例的 `matchedModels` 期望值 7 → 8：静态表多了一条 `gemini-4-argon`，
  而那份资源清单里 9 条静态表命中 8 条（`gpt-6-luna` 不在清单里）。
- 版本号不采用作者的 `0.1.8`：本仓库 0.1.8–0.1.10 是二改维护版的口径，已在 0.1.11 一并吸收；
  本次按自己的序列发 `0.1.17`。

### 复核 0.1.16 时发现的一处漏修（#13 的截图形态）

0.1.16 把账户会话 401 的提示按成因分成三路，但**三路提示只挂在 `windows` 为空的那个出口上**。
而 `error` 会替代 `windows` 显示 —— 所以只要邀请接口还能返回窗口，提示就一句都到不了用户眼前。

这恰好就是 #13 截图里的形态：积分接口 401，邀请窗口带着缓存值（截图里「已完成 1 人」）仍然出，
`windows` 因此非空、走徽章出口，卡片上只剩「账户会话待续」这个胶囊，下一步动作被吞掉。
0.1.16 的评论里把「修复后同一情形会显示三种动作」写成了已生效，**那句话说过头了**，已在 issue 里更正。

修法：这条路上补一条 text-only 窗口承载提示。不能用 `error`（它会盖掉邀请窗口），
也不能只改徽章文案（徽章放不下一整句）。text-only 窗口没有 `used`，路由本就不计入 ——
而这条路原本就只剩 `aside` 邀请窗口、同样不参与路由，所以列进来不改变任何路由结果。

### 未验

- **没有拿到 `gemini-4-argon` 的真实网关响应**：本机账号被上游封了
  （`403 User has been banned`），也没有设备凭据。所以「文本 200 / 图片 502」是作者的实测记录，
  不是本仓库当场复验的结论。
- macOS 上的路径改动只有单测覆盖，没在真机 Mac 上跑过导入。

## 0.1.16 — 2026-12-06

**账户会话 401 的提示按成因分三路给（#5 的后续）**

0.1.15 之前只用一句「账户会话已被上游拒绝」概括，但三种成因的下一步并不相同 ——
用同一句话，用户照着做有一半是白跑。

现在先判断本机登录文件归谁（新增三态 `desktopSessionOwnedBy`）：

| 判断结果 | 含义 | 提示的下一步 |
|---|---|---|
| `false` | 本机客户端已换到另一个账号 | 先在客户端登录回这个账号，再导入 |
| `true` | 文件仍是本账号的 | 会话被吊销 → 直接重新导入 |
| `null` | 判断不了（没文件/读失败） | 不替用户断言，给通用动作 |

`null` 是单独一档而不是并到 `false`：读不到文件不等于「是别人的账号」，
原来二态返回会把「没装客户端」误报成「你换号了」。

同时修一处措辞：账户会话类错误不再和网关 Key 的结论拼成一句，避免出现
「…不受影响；…模型调用不受影响」这种重复。

## 0.1.15 — 2026-12-06

**客户端门槛报错文案补上「版本过旧」这一实际原因（#6）**

上游那句 403 原文是「请将croli升级到最新版本后使用（0.0.18及以上）」，而插件原来只写
「本机没有可用的 Croli 设备凭据」—— 用户拿着「请升级」的提示来对不上号，因为**升级客户端**
和**补装凭据**是两个不同的动作。

现在文案把三种原因与各自的动作并列写清：

| 原因 | 用户该做什么 |
|---|---|
| 本机没装 / 没登录官方客户端 | 安装并登录一次 |
| 客户端版本过旧（免费模型要求 0.0.18+） | **升级客户端**后重新登录 |
| 设备已被上游移除 | 在客户端里重新登录以重新注册 |

并明确「不是网关 Key 失效，不用重新登录 magpie」，仍然是模型级 404
（`type: croli_device_gate`），只搁置这一个模型、不标账号。

另修一处测试断言的过严假设：上游文案里 `Croli` / `croli` 两种大小写都出现过
（#6 的原文就是小写），断言改成大小写不敏感，并把用户报的原文逐字加进用例。

## 0.1.14 — 2026-12-06

> 本节来自 [PR #9](https://github.com/MYCF711/magpie-croli/pull/9)（作者 @Zey0829，Co-authored-by 已记入提交）。
> 合入时主线已到 0.1.13，原分支基线较旧，只做了三处适配：
> ① 保留主线后来加入的设备签名（`src/device-sign.mjs`）与 0.1.11–0.1.13 的全部修复；
> ② 模型门槛采用 PR 的「不绑死模型名」写法，并把 `claude-sonnet-5-5` 一并订正为上游实测的 `claude-sonnet-5`；
> ③ 版本号改记为 0.1.14（0.1.13 已用于多账号修复）。

**浏览器 OAuth 登录；登录判据不再绑死模型名；邀请注册走官方邀请页**

- 新增「用浏览器登录（Edge / Chrome）」：官方桌面同款 OAuth + PKCE，
  本机 `127.0.0.1:<随机端口>/callback` 收一次性回调，`opened: false` 交给
  magpie 用系统默认浏览器打开授权页。回调复用 `src/oauth-pkce.mjs` 的
  `startLoopback`（Host / state / CSP / 超时 / 关闭校验），不使用 CDP 拦截，
  也不另起临时浏览器 profile。
- 「使用邀请链接注册并导入」不再读桌面端 `auth.json`：`authorize()` 返回本机引导页
  （10 分钟有效），先打开官方邀请页登录 / 注册，再点「继续」走 OAuth 授权导入。
  邀请关系由官方邀请页登录后自己 `POST /api/invite/claim` 建立；插件不代发 claim、
  不调绑定端点，也不把码塞进 OAuth 授权 URL。引导页只含两个链接、无脚本，
  只接受 `https://www.croli.net/invite/?code=<码>`。
- `exchangeRelayKey` 不再要求 `gpt-6-luna` 等固定模型。2026-11-26 上游实测
  免费资源仍有 Key，但模型已换成 `gpt-5.6-luna` / `gpt-6.1-sol` 等；
  现在只要求 Croli 网关地址 + 至少一个已知可用模型，`grok-4.6` 仍排除。
  无可用资源时的报错会带上资源数、带 Key 数与网关地址，便于上游排查。
- 浏览器登录账号记为 `browser-oauth`，邀请注册账号记为 `browser-oauth-invite`；
  没有 refresh token 的账号不再触发桌面导入刷新链。
- 测试：新增浏览器 OAuth / 引导页 / 邀请注册端到端与 relay 回归用例；
  `node --test` 全绿，`node scripts/check.mjs` 45 pass / 0 warn / 0 fail，
  `check-ua` 0 违规，`privacy-scan` 0 处。

# 更新记录

## 0.1.13 — 2026-12-06

**两个账号并存时互不拖累；同一 UID 重新导入不再变成两个账号**

### #13 登录第二个账号后，老账号失效

官方客户端全机只有一份 `auth.json`，登录新账号后它属于新账号。
没有 `refresh_token` 的老账号（一次性导入在本机客户端已换号之后才做的）走到续期时，
旧实现会抛 `409「桌面登录账号与当前 Croli 账号不一致」`。

模型调用走的是该账号自己的网关 Key，本来一直可用；真正的问题是**宿主的处理方式**：
不带 `signIn` 的失败每 30 秒重试一次，老账号于是被反复判失败，卡片上表现为
「积分暂不可用」。跨账号防护本身是对的，错的是「没有续期材料」被当成了「出错」。

- 没有可用续期材料时返回 `undefined`（HOOKS 五：「保持原样，不续期」），**不抛错**；
- 跨账号边界一个字节都没放宽：既不读也不写别人的凭证，原先「桌面是 B 账号时拒绝把 B 合并进 A」
  的用例仍然全绿。
- 新增 `desktopSessionOwnedBy()`：明确回答「本机登录文件现在是不是这个账号的」。

### #5 账户 JWT 未到期但积分接口 401

上游在 `exp` 还没到时也会回 `401 {"code":"unauthenticated"}`（同机登录了另一个账号、
旧会话被吊销、或轮换后旧 JWT 被作废）。旧实现直接把这句原始英文塞进卡片，
用户看不出发生了什么，也看不出「聊天其实没坏」。

- 新增 `isAccountSessionRejected()`：只认 `401 + unauthenticated`，网络错误 / 5xx
  / 其它形状的 401 一律不算 —— 不把抖动标成登录失效。
- 新增 `withAccountSessionRecovery()`：账户接口 401 时**按账号 single-flight 续期一次，
  只重试一次**；续期后仍 401 就如实抛出，不做第二次。
  这就是 #5 里作者建议的「受控的同账号重新续期/重试恢复路径」。
- 文案改成可操作的：「账户会话已被上游拒绝…模型调用与网关 Key 不受影响；如需恢复
  积分与邀请统计，对这个账号重新做一次导入即可」。

### #5 同一 UID 重新导入出现重复账号

宿主按「`accountId` 相同 **且** `uid` 相同」替换旧记录（HOOKS 八的 `settle`）。
一次性导入原来硬写 `accountId: ""`，而原记录有名字 —— 两条判据都对不上，
同一个人于是多出一条 `croli#xxxxxx`。

- 新增 `resolveExistingAccountLabel()`：导入时按 `uid` 把已有显示名读回来，
  宿主才会替换旧槽位而不是新增。
- 读不到名字仍给空串，由宿主回退供应商名 —— **不编造，也不借用别人的名字**（有测试锁住）。

### 测试

- `tests/croli-account.test.mjs` 新增 7 条、改写 1 条：桌面文件归属判定、两账号互不干扰、
  401 自愈成功 / 只重试一次 / 不误标、无续期材料时保持原样。
- `tests/croli.test.mjs` 新增 2 条：同 UID 导入复用显示名、新 UID 仍给空 `accountId`。
- 全量 `npm test` / `npm run test:ci`：**453 通过 / 0 失败**（原 444，本次 +9）。

## 0.1.12 — 2026-12-06

**设备凭据损坏时给可读文案，不再把 OpenSSL 原始错误码甩给用户**

凭据管理器里存在 `secret:free-device-key.croli`、但内容不是合法 PKCS#8 时
（客户端写坏、被截断、被别的程序用同名凭据覆盖），`loadDeviceIdentity()` 原来直接
把 `createPrivateKey` 的异常冒出去，用户看到的第一行是
`ERR_OSSL_ASN1_NOT_ENOUGH_DATA` / `ERR_OSSL_ASN1_TOO_LONG` ——
既说不清发生了什么，也说不清该做什么，而这恰恰是「重开客户端登录一次」就能解决的事。

- 归成独立一类错误：`code: "device_key_corrupt"`，文案为「本机设备凭据无法解析，可能已损坏…
  请重新打开 Croli 客户端并登录一次以重新注册设备，然后重试。这不是账号或网关 Key 失效，
  不要重新导入账号。」
- 原始 OpenSSL 异常保留在 `cause` 里供排查，**但不出现在用户可见的第一行**。
- 与「没有凭据」（`croli_device_credential_missing`）分成两个 code：两者下一步动作不同，
  一个是「重开客户端重新注册」，一个是「先装并登录客户端」。
- 坏结果**不写进程内缓存**：不写 memo，用户修好凭据后下一次调用就能重新读到，
  不必重启宿主。
- **没有改动上层兜底**，也没有改签名算法（仍是 `sign("sha256", ...)`）：
  - 模型调用侧仍是 `400 invalid_request`、不带 `x-magpie-sign-in`，不误标账号失效；
  - 模型目录侧仍是失败回退静态表，账号照常可用；
  - 凭据坏掉时请求不会被发出去（有测试断言 `fetchImpl` 未被调用）。

### 测试与文档

- `tests/device-sign.test.mjs` 新增 3 条：可读文案 + 稳定 code（断言 message 里不含
  `ERR_OSSL_*`、`cause` 里仍有）、坏凭据不被缓存（修好后下一次调用能读到）、
  两种凭据错误分成两个 code。
- `tests/croli.test.mjs` 新增 2 条上层锁：模型调用返回可读 400 且不标账号、
  模型目录失败回退静态表且不发请求。
- 全量 `npm run test:ci`：**444 通过 / 0 失败**（原 439，本次 +5）。

## 0.1.11 — 2026-12-02

**吸收二改维护版 0.1.8–0.1.10：恢复免费模型调用（设备签名）、登录续期不再掉线、客户端门槛不再误伤账号**

本仓库上一版是 0.1.7；qaz139688/magpie-croli（同一项目的二改维护版，MIT）在这期间发了三个版本。
这一版把它们的功能改动一次性吸收回来，并在吸收时逐条核过代价 —— 有代价的做法没抄，改法与理由见本节末尾。

### 设备签名（原 0.1.10）

- 新增 `src/device-sign.mjs`：读本机 Croli 客户端注册的设备私钥（Windows 凭据管理器
  `secret:free-device-key.croli`，PKCS#8 ECDSA P-256），按网关要求算每次请求的设备签名，
  补齐 `x-croli-device-id` / `x-croli-timestamp` / `x-croli-nonce` / `x-croli-signature` 四个头。
  `device_id` = `sha256(0x04||X||Y)`，签名串是六行、以换行（LF）连接的 canonical，`base64url(DER)`。
- `forwardRequest` 转发前统一重签，并丢掉外部透传的旧设备头（透传会变成
  `missing_signature` / `bad_signature`）。`OFFICIAL_UA` 换成官方客户端的 Firefox 140 串。
- `/v1/models` 也走同一套签名。之前目录请求不带签名被上游按旧客户端回 403，
  插件只能回退静态表，导致已下架的 `gpt-6-luna` / `grok-4.6` 一直出现在模型列表里。
- 设备凭据缺失时返回明确的 400 文案（说清「去装/登录客户端」，不是登录失效），不标账号。

### 客户端门槛识别（原 0.1.9）

- 上游 2026-11-26 给免费池加了服务端设备校验，网关 Key 直连一律 `403 access_denied`。
  `src/status.mjs` 现在把这类 403 翻译成 `404 model_not_found`（`type: croli_device_gate`、
  `vendorCode: access_denied`），保留上游原文，并写清「不是 Key 失效、不用重新登录」。
  这条 404 只搁置这一个模型，渠道组能正常落到下一个供应商。
- 真登录失效的 403（含「未登录 / not_logged_in」等文案）仍原样透传，不受影响。

### 登录续期持久化（原 0.1.10）

- Clerk `refresh_token` 是一次性轮换的：刷新成功后先把新 access/refresh token
  **原子写回本机 Croli `auth.json`**，再拿新 JWT 换网关 Key；
  relay 临时失败保留旧 `csk_` Key，不把一次网络错误当成登录失效。
  官方客户端先续过期时直接采用它的新 token，不再消耗一次 refresh。
- `refreshLead` 从 5 分钟提到 6 小时：实测 Clerk 会话有效期 24 小时，
  笔记本合盖/休眠错过 5 分钟窗口就会直接掉登录。

### 签到与任务（原 0.1.8）

- `CORE_MODEL_IDS` 去掉上游已下架的 `gpt-6-luna`，改为 `DeepSeek-V4.1-Flash` + `claude-opus-5.5`。
  旧判据会让所有正常账号登录时报「免费资源中没有可用的 Croli 网关 Key（缺核心模型）」。
- `auth.checkin` 签到成功后顺带结算当日「每日首次对话」：服务端只需账户凭证上报一次
  `agent_turn_completed` 事件即可自动发放，上报失败不影响签到结果。
  真实对话完成后的上报逻辑保留，eventId 按周期幂等，不会重复领取。

### 测试与文档

- 设备身份支持注入：`deviceSignHeaders({ identity })`、`forwardRequest(..., { deviceIdentity })`、
  `CroliAuthPlugin({}, { deviceIdentity })`；测试用 `generateKeyPairSync` 现场造密钥，
  绝不读真实凭据，所以没有客户端私钥的 Linux runner 也能跑全套。
- 新增 `tests/device-sign.test.mjs`（`device_id` 算法、六行 canonical、验签），
  以及登录持久化、relay 失败保留 Key、官方客户端先续期三条用例。
- 新增 `npm run test:ci`（`CROLI_DEVICE_KEY_DISABLE=1`）模拟 GitHub 的无本机凭据环境；
  `pre-push` 全档改用它，避免「本地全绿、CI 语义测试红」。
- `src/` 34 个模块 / `tests/` 35 个文件 / 439 条用例；
  `node scripts/check.mjs` 45/45、`check-ua` 0 失败、`privacy-scan` 0 处、`check-docs` 全过。

### 吸收时改掉的三处（没照抄）

- **设备私钥不落盘。** 二改版把 PKCS#8 明文缓存到 `~/.cache/magpie/croli-device-key.json`
  以免每次读凭据（一次 PowerShell 握手实测 0.9 秒）。代价是私钥以明文留在用户目录，
  而 Node 的 `mode: 0o600` 在 Windows 上只有一个只读标志、挡不住同用户进程。
  改成**只在进程内缓存**：多花那 0.9 秒（且只在本进程第一次签名时花），私钥仍只在凭据管理器里。
- **不写死「6 个在线模型」这类会过期的事实。** 那 6 条是二改版 2026-11-30 的实测，
  本次吸收没有客户端凭据、无法复验。README 改成「静态表 8 条，按上游目录实时过滤」，
  并注明那一列状态的来源与日期；权威读数交给 `magpie provider models croli`。
- **仓库身份仍是我们自己的。** 二改版把 `repository` / `homepage` / 安装命令都指向了
  `qaz139688/magpie-croli`。本仓库保持 `MYCF711/magpie-croli` 不变，
  二改版的贡献按 MIT 在 [NOTICE.md](./NOTICE.md) 里署名。

## 0.1.7 — 2026-11-21

**核心判据去掉不可服务的 `grok-4.6`；模型数量文案改为不写死**

- `CORE_MODEL_IDS` 从 4 条降到 3 条（`DeepSeek-V4.1-Flash` / `gpt-6-luna` / `claude-opus-5.5`）。
  实测 `grok-4.6` 既不在 `GET /v1/models` 返回里，直连也只会回
  `503 No available channel for model grok-4.6 under group default` ——
  把当前完全不可服务的模型放进登录判据，等于让登录成败依赖一个随时会被上游删掉的名字。
  它仍留在 `MODEL_SPECS` 里参与排序，活目录会按 `/v1/models` 自动过滤掉。
- `package.json` 的 `description` 与 `docs/internals.md` 里「四个模型」的旧说法改为不写死数量，
  并补上新增四项只实测了文本、窗口字段是文档值。
- 版本 0.1.6 → 0.1.7。

## 0.1.6 — 2026-11-21

**按账号实际资源补齐模型；登录判据改用核心模型**

- 模型表从 4 个扩到 8 个：新增 `gpt-6.1-sol`、`gpt-5.6-sol`、`gpt-5.6-luna`、`claude-sonnet-5`，全部在本机实测可达（5.1s / 3.3s / 3.9s / 6.1s 回 PONG）。
- 登录判据从「资源必须覆盖全部规格」改为「覆盖 `CORE_MODEL_IDS`」：原先只要上游增减一个模型，正常账号就会被判成没有可用网关 Key 而登录失败；现在其余规格只参与排序。
- 未纳入的模型，附实测结论：`gpt-6-astra` 上游回答「价格尚未配置」，`gemini-4-argon` 超时，`deepseek-v4.1-flash` 与 `claude-fable-5-2` 返回区域/套餐限制，`DeepSeek-V4.1-Flash` 在免费额度下返回 402。
- 新增几项的 `context` / `output` 为文档字段（代码只读 id 与 name），上游未公布窗口，按同族口径填写并在注释标明待实测订正。

## 0.1.5 — 2026-11-20

**对照百智云实现邀请来源选择**

- 「首选账号作为邀请源」改为 `invite_preferred`，默认开启，保留完整说明；三个选项暂都放在模型下方，避免 Magpie 置顶 46px 冲突。
- 登录第一问改为 `inviteSource` 下拉：最新账号、指定账号或手动邀请码；默认把 Magpie 首选账号排在第一项并记住用户选择。
- `ask()` 只获取所选账号自己的邀请码，`authorize()` 复用同一快照、零出站；关闭开关后自动使用最新账号。
- 手动分支才显示自由输入，预留码与账号选择分别保存；外部 URL、token 和网关 Key 仍被拦截。
- 新增选择器/账号隔离/记忆/关闭回退测试，30 项相关测试通过；真实本机默认下拉、首选账号、原邀请链接和选择记忆均验证通过。

## 0.1.4 — 2026-11-20

**GitHub 公开发布与发布门禁**

- 源码公开到 `MYCF711/magpie-croli`；真实邀请码、账户 ID、token 和本机验证目录均未进入仓库。
- Release workflow 的 npm 步骤改为只有仓库变量 `PUBLISH_NPM=true` 时才执行，默认只发 GitHub 源码与 Release，避免意外发布 npm。
- 更新 `ossf/scorecard-action` 到 `v2.6.0`；Action 主版本检查通过。
- 424 项测试、45 项脚手架检查、文档、脱敏、116 文件打包与独立邀请审查全部通过。

## 0.1.3 — 2026-11-20

**首选邀请源与公开发布准备**

- 新增「首选账号作为邀请源」开关，默认开启；保留现有邀请码，始终 `rotate:false`。
- 新增「使用邀请链接注册并导入」登录方式，按宿主真实 `ask → authorize(undefined)` 流程使用默认邀请链接。
- 邀请源顺序：magpie 首选账号 → 最近首次见到的账号 → 用户手动预留码；首选缺失时不静默换到其他账号。
- 手动输入支持官方邀请链接或邀请码，拒绝外部 URL、JWT、refresh token 和网关 Key；预留码不被自动覆盖。
- 账号索引只保存稳定 uid 的散列文件名与首次/最近见到时间；真实邀请码仅存本机缓存，不进入 Git 仓库。
- 新增 4 项邀请源测试，27 项相关测试通过；真实本机默认链接与注册授权链接一致。

> 关于 `0.1.0`–`0.1.2`：这三个版本早于本仓库的第一个提交（`d97342f`，版本号已经是 `0.1.3`），
> 所以它们**没有对应的 commit 和 tag**，`check-maintenance` 会一直把它们列为「有 CHANGELOG 节但没有 tag」。
> 这不是漏发，是历史边界：当时的改动没有进入 git 历史，无法补 tag。

## 0.1.2 — 2026-11-20

**供应商卡片布局修复**

- 修复三个 `placement:"top"` 选项压入模型区的问题。
- 根因是 Magpie 的 `.plugin-options.top` 与页头 `.top { height:46px }` 类名冲突。
- 「自动邀请链接」保留为唯一的紧凑置顶项，不显示第二行描述；「自动签到与每日任务」「回传 Token 用量」移到模型下方，三个独立开关全部保留。
- 使用当前 Magpie 二进制内嵌资源做浏览器几何验收：修复前重叠 114.9px，修复后间距 30px；减少动画与正常动画两种模式均通过。

## 0.1.1 — 2026-11-20

**账户任务与邀请**

- 新增 `placement: "top"` 的「自动签到与每日任务」「自动邀请链接」开关。
- 接入每日签到（100 积分）、每日首次真实对话（200 积分）和任务状态读取。
- 只有非流式响应确认 choices、SSE 完整 flush 后才上报 `agent_turn_completed`，不伪造任务进度。
- 接入官方稳定邀请码与 `https://www.croli.net/invite/?code=...` 链接展示；固定 `rotate:false`，不自动换码。
- 邀请缓存仅包含公开 code、URL 和奖励统计，不含 JWT、refresh token 或网关 Key。
- 一次性导入现在保存 Clerk refresh token 与到期时间，支持 single-flight 续期、token 轮换和桌面端新 token 冲突恢复。
- 额度、签到或邀请失败均不影响模型调用；纯 API Key 仍保持原生直通。
- 新增 14 项账户专项测试，38 项相关测试通过；覆盖无 refresh 的 A/B 隔离、Clerk sub 校验、污染缓存、降级显示与 null 截断分片。

## 0.1.0 — 2026-11-20

**初始版本**

- 基于 `MYCF711/magpie-plugin-scaffold` v0.3.14 / commit `d4c7a5014f64f3582b92a9a3e543949b57c6e96c` 创建。
- 暴露 `DeepSeek-V4.1-Flash`、`gpt-6-luna`、`claude-opus-5.5`、`grok-4.6` 四个实测可用模型。
- 支持原生 `csk_...` API Key 和一次性本机登录态导入；运行时不依赖 Croli 客户端或 OAuth 刷新。
- 请求只处理鉴权、模型前缀和流式 usage，不添加或删除官方客户端/调用方提示词。
- 四模型流式响应、`[DONE]`、usage 和图片输入均完成真实验证；安装后也全部通过真实 Magpie 宿主调用。
- 支持可选真实积分/试用额度显示、模型级错误分类和 SSE 原样返回。
- 保留九项 Magpie 钩子与脚手架通用模块，405 项离线测试通过。
