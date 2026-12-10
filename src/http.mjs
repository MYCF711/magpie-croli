// src/http.mjs —— 插件共享的请求外壳：请求头 / 超时 / 错误出口
//
// 这里只放与厂商无关的协议工具。上游地址、鉴权方式和业务码仍留在各插件的 api.mjs。

import { isModelUnserved } from "./status.mjs"

/**
 * 账号被上游明确停用时的固定说明。
 *
 * 与「登录失效」分开：封禁是账号级处置，重新登录无效；会话过期重登录有效。
 * 两者修复方向相反，合并会让排查走错方向（对照 ERROR-CODES 的错误分诊约定）。
 */
export const ACCOUNT_BANNED_MESSAGE = "Croli 已明确停用此账号，请停用相关账号并联系服务商。"

// 账号/用户为主体、被明确处置为 banned。允许：
//   ① 限定词在主体之前（this / the / your / Error: / 403 Forbidden: / 上游返回：）
//   ② 复合主体（user account）
//   ③ has been 与 banned 之间插副词（permanently / temporarily）
//   ④ banned 之后接句读、括号 request id、by admin、for violating… 等收尾
// 仍要求「主体 + 明确 banned」紧邻出现，避免把引用了 banned 一词的长句当成封禁。
const BANNED_TEXT = /(?:^|[:：\s"'])(?:(?:this|the|your|a)\s+)?(?:user|account)(?:\s+account)?\s+(?:has\s+been|have\s+been|is|was|are|were)\s+(?:\w+\s+){0,3}banned\b/i

// 封禁语义后面跟范围限定 → 模型级 / 套餐级，不升级为账号级。
//   User is banned from using this model
//   Your account is banned from the free tier
const SCOPED_BAN = /\bbanned\s+(?:from|for)\s+(?:using\s+)?(?:this|that|the)\s+(?:model|models|free\s+tier|tier|plan|endpoint|api|key|feature|service)\b/i

// 中文封禁措辞（上游为中文网关时）。
const BANNED_ZH = /(?:用户|账号|帐户|账户)[^。；;，,]{0,20}?(?:已被封禁|被封禁|已封禁|被封号|已被封号|已停用)/

// 引号包裹并随后解释用途 → 引用示例，不是对本次请求的处置。
//   "User has been banned" is returned when the key is revoked
const QUOTED_EXAMPLE = /^\s*["'“”‘’`]?(?:user|account|the user|this user)[^"'“”‘’`]{0,40}["'“”‘’`]\s*(?:is|are|was|were|means|indicates|returned)\b/i

// 封禁句之前的「引用语境」前缀 → 在讨论这句话，而非告知处置结果。
//   Model declined with quote: User has been banned
// 反例（仍算封禁）：Error: / 403 Forbidden: / 上游返回： / new_api_error:
const REFERENCE_PREFIX = /\b(?:quote|quoted|quoting|example|e\.g\.|such as|says|said|states|stated|returns?|returned|declined with|message text|error text)\b|(?:引用|示例|例如|比如|表示)/

/**
 * 递归收集任意 JSON 结构里的字符串叶子。
 * 覆盖 detail / msg / errors[].message / error 为字符串 等结构化位置。
 */
function collectStrings(value, out = [], depth = 0) {
  if (depth > 6 || out.length > 200) return out
  if (typeof value === "string") {
    out.push(value)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1)
    return out
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, out, depth + 1)
  }
  return out
}

/** 单条文本是否表达「账号级封禁」。先排除误判来源，再认中英文封禁措辞。 */
function matchesBan(value) {
  if (typeof value !== "string") return false
  const text = value.trim()
  if (!text) return false
  if (QUOTED_EXAMPLE.test(text)) return false
  // 引用语境前缀只在其出现在封禁句之前时才降级
  const hit = text.search(BANNED_TEXT)
  if (hit > 0 && REFERENCE_PREFIX.test(text.slice(0, hit))) return false
  if (SCOPED_BAN.test(text)) return false
  if (BANNED_ZH.test(text)) return true
  if (!BANNED_TEXT.test(text)) return false
  // banned 之后若紧跟范围限定，同样降级（正则可能只截到前半句）
  const after = text.slice(hit).replace(/^.*?\bbanned\b/i, "")
  if (SCOPED_BAN.test(`banned${after}`)) return false
  return true
}

/**
 * 在鉴权拒绝中区分**账号停用**、登录失效与其他错误。
 *
 * 为什么不并进 `sessionExpired`：封禁重登录无效、会话过期重登录有效，
 * 合并后宿主会拿「重新登录」去修一个修不了的问题，并把真实原因藏起来。
 *
 * @param {number|string} status 上游 HTTP 状态码
 * @param {*} body readBody 的结果、字符串或已解析对象
 * @returns {string} CODES 中的一个
 */
export function classifyAccountError(status, body) {
  const code = Number(status)
  if (code !== 401 && code !== 403) return CODES.upstreamError

  const candidates = []
  if (typeof body === "string") {
    candidates.push(body)
    // 剥一层 new_api_error: <payload>，payload 可为 JSON 也可为纯文本
    const wrapper = /^\s*new_api_error\s*:\s*/i.exec(body)
    if (wrapper) candidates.push(body.slice(wrapper[0].length))
  } else if (body && typeof body === "object") {
    collectStrings(body, candidates)
    if (typeof body._text === "string") candidates.push(body._text)
  }
  if (candidates.some(matchesBan)) return CODES.accountBanned

  const text = errorText(body).toLowerCase()
  const loginBroken = code === 401
    ? /token|key|session|login|登录/.test(text) || !isModelUnserved(text)
    : /not_logged_in|login|session|csrf|登录|未登录/.test(text)
  return loginBroken ? CODES.sessionExpired : CODES.upstreamError
}

/**
 * 上游明确「停用了这个账号」时，把它改写成本插件自己的 400 + account_banned。
 *
 * 为什么不是原样透传 403：403 不在宿主的分流表里（ERROR-CODES §2 没有 403 这一行），
 * 结果是「按普通上游错误处理」——对一个再也不会好的账号继续重试。
 * 也不是 401：401 会触发凭据续期 / 换号，对封禁账号是徒劳。
 * 400 的宿主语义是「不换号、不换模型、原样透出」，正是这里想要的。
 *
 * 只读 clone 出来的文本，原 Response 不动；不是封禁则返回 null，调用方继续走原有分支。
 *
 * @param {Response} res 上游响应
 * @returns {Promise<Response|null>}
 */
export async function accountBanResponse(res) {
  const status = Number(res?.status)
  if (status !== 401 && status !== 403) return null
  let raw
  try {
    raw = await res.clone().text()
  } catch {
    return null
  }
  let parsed = raw
  try {
    parsed = JSON.parse(raw)
  } catch {
    // 非 JSON 就按纯文本判，matchesBan 对字符串同样成立
  }
  if (classifyAccountError(status, parsed) !== CODES.accountBanned) return null

  const headers = new Headers(res.headers)
  // body 换成了 JSON，旧的长度 / 编码声明不再成立
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.set("content-type", "application/json; charset=utf-8")
  headers.set("x-magpie-vendor-status", String(status))
  const body = JSON.stringify({
    error: {
      code: CODES.accountBanned,
      type: CODES.accountBanned,
      status: 400,
      // R7：必须保留上游原文，否则用户只知道「被封了」却不知道原文长什么样
      message: `${ACCOUNT_BANNED_MESSAGE}上游原文：${errorText(parsed).slice(0, 300)}`,
    },
  })
  return new Response(body, { status: 400, statusText: "Bad Request", headers })
}

/**
 * 错误码词表：status 决定宿主如何分流，code 供程序判断，message 给人看。
 */
export const CODES = Object.freeze({
  signInRequired: "sign_in_required", // 401 没凭据 / 从未登录
  sessionExpired: "session_expired", // 401 凭据失效
  accountBanned: "account_banned", // 401/403 上游明确停用账户（重登录无效，不换号不重试）
  auditBlocked: "audit_blocked", // 400 内容被风控拦
  invalidRequest: "invalid_request", // 400 参数不合法
  modelNotFound: "model_not_found", // 404 只搁置这个模型
  concurrencyConflict: "concurrency_conflict", // 409
  rateLimited: "rate_limited", // 429
  upstreamUnavailable: "upstream_unavailable", // 503 上游 5xx
  upstreamTimeout: "upstream_timeout", // 504 超时 / 流被截断
  upstreamError: "upstream_error", // 502 默认桶
  internalError: "internal_error", // 502 插件自己的 bug
  notImplemented: "not_implemented", // 501 不支持的端点 / 能力
})

/**
 * 出站 User-Agent —— 完整合法的浏览器 UA（当前是 Firefox 形态），**不是** `<包名>/<版本号>`。
 *
 * 上游网关按 `<product>/<version>` 形态识别「第三方客户端」，命中即回
 * `403 {"error_code":"TM.00000001","error_msg":"网络繁忙，请稍后重试"}` ——
 * 报错说的是「网络繁忙」，看不出是 UA 的锅。而宿主给插件的请求带
 * `User-Agent: magpie/<version>`，插件不显式设就把它透传上去，同样命中。
 *
 * 厂商有 App / CLI 客户端时，把这一个常量换成那个客户端的 UA
 * （`WorkBuddy/<app> … CLI/<ver>`、`aipy-pro/…`、`Loomy|Desktop|Electron|macOS`），
 * 别在这里留 `<包名>/<version>`。判据：`node scripts/check-ua.mjs` 退出 0。
 *
 * ⚠️ 已知不自洽（Issue #19 附录 F.2，本地可复现）：这里声明的是浏览器 UA，
 * 但 Node 的 fetch 会**强制补上** `accept-language: *` 与孤立的
 * `sec-fetch-mode: cors`，并且头序是 Node 顺序 —— 真 Firefox 从不发星号
 * accept-language，有 Mode 却没有 Dest / Site。也就是说这组头**能被静态检查区分出来**。
 *
 * 取舍写明：目前没有网关按这组不一致判定拒绝的实测证据（无论是拒绝还是通过），
 * 所以**不**为了「更像真的」去自写 `node:http` 请求 —— 那要重做 keep-alive、
 * 超时、流式与 abort，代价大于收益。哪天拿到上游区分的证据，再改这里。
 * 要完全控制线格式只能走 `node:http` / `node:https`：Node 的 fetch 删不掉
 * 这几个头（`headers: { "user-agent": undefined }` 会发出字面量 "undefined"）。
 */
export const OFFICIAL_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0"

/**
 * 构造公共请求头。UA 默认取 {@link OFFICIAL_UA}；调用方可用 extra 显式覆盖任意默认值。
 *
 * @param {Record<string, string>} [extra] 额外请求头，同名项优先
 * @returns {Record<string, string>}
 */
export function baseHeaders(extra = {}) {
  return {
    "user-agent": OFFICIAL_UA,
    accept: "application/json",
    ...extra,
  }
}

/**
 * 构造带 UTF-8 JSON Content-Type 的 Response。
 *
 * @param {*} body 可 JSON 序列化的响应体
 * @param {number} [status] HTTP 状态码
 * @param {HeadersInit} [headers] 额外响应头，同名项优先
 * @returns {Response}
 */
export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

/**
 * 构造 OpenAI 形状的 JSON 错误响应，并携带宿主需要的状态与登录提示。
 *
 * @param {*} message 错误说明；空值使用默认文案
 * @param {number} status HTTP 状态码，决定宿主换号 / 换模型 / 退避
 * @param {string} code CODES 中的错误码
 * @param {HeadersInit & {signIn?: string}} [extra] 额外响应头与登录提示
 * @returns {Response}
 */
export function errorResponse(message, status, code, extra = {}) {
  const text = String(message ?? "").trim() || "上游没有返回内容"
  const { signIn, ...headers } = extra
  return jsonResponse(
    { error: { message: text, type: code, code, status } },
    status,
    signIn ? { "x-magpie-sign-in": signIn, ...headers } : headers,
  )
}

/**
 * 构造上游业务异常；status 为真值时附加到 Error 上。
 *
 * @param {*} message 异常说明
 * @param {number} [status] 上游 HTTP 状态码
 * @returns {Error & {status?: number}}
 */
export function upstreamError(message, status = 0) {
  const error = new Error(String(message ?? ""))
  if (status) error.status = status
  return error
}

/**
 * 尽量读取响应体：JSON 原样解析，非 JSON 放入 _text，空体或读取失败返回 {}。
 *
 * @param {Response} response 待读取的响应
 * @returns {Promise<*>}
 */
export async function readBody(response) {
  try {
    const text = await response.text()
    if (!text) return {}
    try {
      return JSON.parse(text)
    } catch {
      return { _text: text }
    }
  } catch {
    return {}
  }
}

/**
 * 从常见错误字段或 HTML 原文中提取简短说明，结果最多 400 个字符。
 *
 * @param {*} body readBody 的结果或任意错误体
 * @returns {string}
 */
export function errorText(body) {
  if (body == null) return ""
  if (typeof body === "string") return body.slice(0, 400)
  const parts = []
  for (const key of ["errmsg", "message", "msg", "error_description", "error", "detail", "code"]) {
    const v = body[key]
    if (v == null || v === "") continue
    parts.push(typeof v === "object" ? JSON.stringify(v) : String(v))
  }
  if (!parts.length && body._text) {
    parts.push(String(body._text).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 300))
  }
  return parts.join(" · ").slice(0, 400)
}

/**
 * 选择请求取消信号：调用方 signal 优先，否则在 timeoutMs 为正数时创建超时信号。
 *
 * @param {AbortSignal} [signal] 调用方提供的信号
 * @param {number} [timeoutMs] 超时毫秒数
 * @returns {AbortSignal | undefined}
 */
export function abortSignal(signal, timeoutMs) {
  if (signal) return signal
  return Number(timeoutMs) > 0 ? AbortSignal.timeout(timeoutMs) : undefined
}

/**
 * 计算 429 后的等待毫秒数：Retry-After 支持秒数或 HTTP-date。
 * 缺省退避为 5s → 20s → 20s；所有结果钳制在 1–60 秒，避免立即重试或无限等待。
 *
 * @param {Response} response 上游响应
 * @param {number} [attempt] 从 0 开始的第几次等待
 * @param {{now?: () => number}} [options] 可注入当前时间，便于测试 HTTP-date
 * @returns {number}
 */
export function retryAfter(response, attempt = 0, { now = Date.now } = {}) {
  const header = response?.headers?.get?.("retry-after")
  const seconds = header == null
    ? NaN
    : /^\d+$/.test(header.trim())
      ? Number(header)
      : (Date.parse(header) - now()) / 1000
  const fallback = [5000, 20_000][attempt] ?? 20_000
  return Math.min(60_000, Math.max(1000, Number.isFinite(seconds) ? seconds * 1000 : fallback))
}

/**
 * 判断上游 401 / 403 是否明确表示登录失效。
 *
 * 401 的纯模型错误不杀账号；401 同时提到鉴权时仍算失效。
 * 403 只有出现明确登录文本才算失效，模型无权限和 bot 拦截都不算。
 *
 * @param {number|string} status 上游 HTTP 状态码
 * @param {*} body readBody 的结果或任意错误体
 * @returns {boolean}
 */
export function isLoginBroken(status, body) {
  const text = errorText(body).toLowerCase()
  if (Number(status) === 401) {
    const authish = /token|key|session|login|登录/.test(text)
    if (authish) return true
    return !isModelUnserved(text)
  }
  if (Number(status) === 403) return /not_logged_in|login|session|csrf|登录|未登录/.test(text)
  return false
}
