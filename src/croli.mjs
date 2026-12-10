// Croli 网关适配层。运行时只使用已保存的网关 Key，不启动或读取官方客户端。
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

import { rawCredentialOf } from "./credential.mjs"
import { CODES, OFFICIAL_UA, accountBanResponse, errorResponse, errorText, readBody } from "./http.mjs"
import { deviceSignHeaders } from "./device-sign.mjs"
import { ensureStreamUsage, rewriteJsonBody, stripModelPrefix } from "./request-rewrite.mjs"
import { rewriteRefusal } from "./status.mjs"

export const PROVIDER = "croli"
export const BASE = "https://ds.croli.net/v1"
export const RELAY_SEARCH = "https://api.croli.net/relay/api/relay/search"
export const CREDITS_BALANCE = "https://ds.croli.net/credits/v1/account/balance"

/**
 * 账号可用性判据：只认 Croli 网关地址 + 至少一个已知可用模型。
 *
 * 2026-11-26 上游实测：免费资源仍有 Key，但模型列表已从 `gpt-6-luna`
 * 换成 `gpt-5.6-luna` / `gpt-6.1-sol` 等；旧的三模型硬门槛会把正常账号
 * 误判成「没有可用 Key」。因此不再绑定具体模型名，只排除已知不可服务的
 * `grok-4.6`，并要求至少命中一个已知模型。
 */
// 账号可用性判据（2026-11-26 上游实测后重写）：
// 免费资源仍有 Key，但模型列表已经从 `gpt-6-luna` 换成 `gpt-5.6-luna` / `gpt-6.1-sol` 等。
// 把登录的成败挂在具体模型名上，等于挂在一个随时会被上游删掉的名字上 ——
// 这正是 PR #9 指出的脆性。现在只要求：Croli 网关地址 + 至少一个已知可用模型，
// 只排除**已确认完全不可服务**的 `grok-4.6`（不在 /v1/models、直连 503）。
const UNUSABLE_MODEL_IDS = new Set(["grok-4.6"])

// context / output / efforts 目前只作文档用途（代码只读 id 与 name）。
// 新增几项的上游窗口未公布，先按同族口径填写，实测后再订正。
export const MODEL_SPECS = Object.freeze([
  { id: "DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash", context: 1_048_576, output: 384_000, efforts: ["low", "medium", "high"] },
  { id: "gpt-6-luna", name: "GPT-6 Luna", context: 1_050_000, output: 128_000, efforts: ["low", "medium", "high"] },
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", context: 1_050_000, output: 128_000, efforts: ["low", "medium", "high"] },
  { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", context: 1_000_000, output: 128_000, efforts: ["low", "medium", "high"] },
  { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", context: 1_000_000, output: 128_000, efforts: ["low", "medium", "high"] },
  { id: "claude-opus-5.5", name: "Claude Opus 5.5", context: 1_000_000, output: 128_000, efforts: ["low", "medium", "high"] },
  { id: "claude-sonnet-5", name: "Claude Sonnet 5", context: 1_000_000, output: 128_000, efforts: ["low", "medium", "high"] },
  { id: "grok-4.6", name: "Grok 4.6", context: 500_000, output: 450_000, efforts: ["low", "medium", "high"] },
  // 2026-11-22 实测：`GET /v1/models` 返回 gemini-4-argon，文本调用 200（上游回显 windsurf/gemini-4-argon-high）；
  // 带图请求网关连续两次 502 Bad gateway，所以 `vision: false`（只声明文本输入）。
  // 窗口取 magpie 模型库同名条目（1,048,576 / 65,536）。
  // 同一份 /v1/models 里的 claude-fable-5-2、deepseek-v4-flash（400：不含在上游 OpenCode Go 渠道）、
  // deepseek-v4.1-flash 小写（400：区域限制）实测不可用，故意不加；活目录按 MODEL_SPECS 过滤，自然排除。
  { id: "gemini-4-argon", name: "Gemini 4 Argon", context: 1_048_576, output: 65_536, efforts: ["low", "medium", "high"], vision: false },
])

function fail(message, status, code) {
  return Object.assign(new Error(String(message)), { status, code })
}

function cleanSecret(value) {
  const secret = String(value ?? "").trim()
  if (!secret || secret.length > 4096 || /[\u0000-\u001f\u007f]/.test(secret)) return ""
  return secret
}

export function gatewayKeyOf(auth) {
  return cleanSecret(rawCredentialOf(auth))
}

function assertKey(auth) {
  const key = gatewayKeyOf(auth)
  if (!key) throw fail("未配置 Croli 网关 API Key", 401, CODES.signInRequired)
  if (/^eyJ[A-Za-z0-9_-]+\./.test(key)) {
    throw fail("这里需要 csk_ 网关 Key，不是 Croli 登录 JWT；请用一次性导入或改填网关 Key", 401, CODES.signInRequired)
  }
  return key
}

function authHeaders(key, json = false) {
  return {
    "user-agent": OFFICIAL_UA,
    accept: "application/json",
    authorization: `Bearer ${key}`,
    ...(json ? { "content-type": "application/json" } : {}),
  }
}

async function fetchJson(url, { key, fetchImpl = fetch, timeoutMs = 30_000, method = "GET", body, extraHeaders = {} } = {}) {
  let response
  try {
    response = await fetchImpl(url, {
      method,
      headers: { ...authHeaders(key, body !== undefined), ...extraHeaders },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    })
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError"
    throw fail(`Croli 接口${timeout ? "超时" : "网络错误"}：${error?.message ?? error}`, timeout ? 504 : 503, timeout ? CODES.upstreamTimeout : CODES.upstreamUnavailable)
  }
  const data = await readBody(response)
  if (!response.ok) {
    const message = errorText(data) || `Croli 接口返回 HTTP ${response.status}`
    throw fail(message, response.status, data?.error?.code || data?.code || (response.status === 401 ? CODES.sessionExpired : CODES.upstreamError))
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || data._text) {
    throw fail("Croli 接口没有返回有效 JSON", 502, CODES.upstreamError)
  }
  return data
}

/**
 * 设备签名头；**本机没有设备凭据时返回空对象**，让请求不签名发出去。
 *
 * 为什么不能直接抛：0.1.11 把设备签名接进转发链路时，用的是「读不到凭据就抛错」。
 * 在没有凭据的机器上（macOS / Linux / 没装官方客户端的 Windows）这等于**请求根本不出门**：
 * 用户看到的是插件自己编的 400「未找到 Croli 设备凭据」，而上游一次都没被问过。
 *
 * 而 0.1.7（还没有设备签名）发的是不带这四个头的请求，用户在 #5 里报告那种状态下
 * **聊天是能用的** —— 也就是说上游对这些账号并没有强制验签。把「本地直接拒绝」
 * 换成「照 0.1.7 发出去，让上游决定」，严格好于现状：能用的场景恢复可用，
 * 真被上游拦住时拿到的也是上游原文（会被 status.mjs 识别成 croli_device_gate 降级成模型级 404，
 * 不会把账号标成登录失效）。
 *
 * **凭据损坏仍然抛**（`device_key_corrupt`）：那是 0.1.12 有意做的可读文案，
 * 用户重开客户端登录一次就能修好，静默忽略只会把可诊断的状态藏起来。
 * 区分点就在错误码：`croli_device_credential_missing` = 这台机器本来就没有，放行；
 * 其余（含损坏）= 有东西但不对，照旧报错。
 */
function deviceHeadersOrEmpty(input) {
  try {
    return deviceSignHeaders(input)
  } catch (error) {
    if (error?.code === "croli_device_credential_missing") return {}
    throw error
  }
}

export async function fetchLiveModels(auth, { fetchImpl = fetch, deviceIdentity } = {}) {
  const key = assertKey(auth)
  const url = `${BASE}/models`
  const data = await fetchJson(url, {
    key,
    fetchImpl,
    // /v1/models 也走设备门槛：不签名会被上游当成旧客户端直接 403（access_denied）。
    // 没有凭据的机器上退化成不签名请求，宁可让上游判，也不要本地就失败。
    extraHeaders: deviceHeadersOrEmpty({ sk: key, method: "GET", url, body: null, identity: deviceIdentity }),
  })
  if (!Array.isArray(data.data)) throw fail("Croli /models 缺少 data 数组", 502, CODES.upstreamError)
  const present = new Set(data.data.map((row) => row?.id).filter(Boolean))
  return MODEL_SPECS.filter((spec) => present.has(spec.id)).map((spec) => ({ id: spec.id, name: spec.name }))
}

export async function exchangeRelayKey(jwt, { fetchImpl = fetch } = {}) {
  const token = cleanSecret(jwt)
  if (!/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) {
    throw fail("Croli auth.json 中没有有效 access_token", 401, CODES.sessionExpired)
  }
  const data = await fetchJson(RELAY_SEARCH, { key: token, fetchImpl })
  const resources = Array.isArray(data.resources) ? data.resources : []
  const candidates = resources.map((resource) => {
    const key = cleanSecret(resource?.sk ?? resource?.apiKey)
    const endpoint = String(resource?.url ?? resource?.endpoint ?? "").replace(/\/+$/, "")
    const models = Array.isArray(resource?.models) ? resource.models : []
    const matches = MODEL_SPECS.filter((spec) => models.includes(spec.id)).length
    const usable = MODEL_SPECS.filter((spec) => !UNUSABLE_MODEL_IDS.has(spec.id) && models.includes(spec.id)).length
    return { resource, key, endpoint, matches, usable, modelCount: models.length }
  }).filter((item) => item.key && item.endpoint === BASE && item.usable > 0)
    .sort((a, b) => b.usable - a.usable || b.matches - a.matches || b.modelCount - a.modelCount)
  if (!candidates.length) {
    const endpoints = [...new Set(resources.map((resource) => String(resource?.url ?? resource?.endpoint ?? "").replace(/\/+$/, "")).filter(Boolean))]
    const withKey = resources.filter((resource) => cleanSecret(resource?.sk ?? resource?.apiKey)).length
    const withModels = resources.filter((resource) => Array.isArray(resource?.models) && resource.models.length > 0).length
    throw fail(
      `免费资源中没有可用的 Croli 网关 Key（上游 ${resources.length} 个资源；带 Key ${withKey} 个、带模型 ${withModels} 个；网关地址：${endpoints.join(" / ") || "无"}）`,
      404,
      CODES.modelNotFound,
    )
  }
  const selected = candidates[0]
  return { key: selected.key, endpoint: selected.endpoint, matchedModels: selected.matches }
}

function jwtPayload(token) {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")
    return JSON.parse(Buffer.from(part, "base64").toString("utf8"))
  } catch {
    return {}
  }
}

export function defaultCroliAuthFiles(env = process.env, platform = process.platform) {
  if (env.CROLI_AUTH_FILE) return [env.CROLI_AUTH_FILE]
  const files = []
  if (env.APPDATA) files.push(join(env.APPDATA, "croli", "auth.json"))
  // macOS 桌面版把登录态写在 ~/Library/Application Support/Croli/auth.json（Electron userData），
  // 不在 ~/.config/croli —— 不补这一条，Mac 上「从本机 Croli 登录态导入」必报 auth.json 不存在。
  if (platform === "darwin") files.push(join(homedir(), "Library", "Application Support", "Croli", "auth.json"))
  files.push(join(homedir(), ".config", "croli", "auth.json"))
  return [...new Set(files)]
}

export async function importDesktopKey({ authFile, fetchImpl = fetch, env = process.env } = {}) {
  const files = authFile ? [authFile] : defaultCroliAuthFiles(env)
  let document
  let source
  let lastError
  for (const file of files) {
    try {
      document = JSON.parse(await readFile(file, "utf8"))
      source = file
      break
    } catch (error) {
      lastError = error
    }
  }
  if (!document) throw fail(`没有读到 Croli 登录态：${lastError?.message ?? "auth.json 不存在"}`, 401, CODES.signInRequired)
  const exchanged = await exchangeRelayKey(document.access_token, { fetchImpl })
  const payload = jwtPayload(document.access_token)
  const expiresAt = Number(document.expires_at) > 0 ? Number(document.expires_at) * 1000 : Number(payload.exp) > 0 ? Number(payload.exp) * 1000 : 0
  return {
    ...exchanged,
    uid: String(payload.sub || ""),
    refreshToken: cleanSecret(document.refresh_token),
    expiresAt,
    metadata: {
      kind: "croli-gateway-key",
      userId: String(payload.sub || ""),
      croliAccessToken: document.access_token,
      ...(expiresAt ? { croliExpiresAt: new Date(expiresAt).toISOString() } : {}),
    },
    source,
  }
}

export async function fetchCredits(auth, { fetchImpl = fetch, now = Date.now } = {}) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const jwt = cleanSecret(metadata.croliAccessToken)
  if (!jwt) throw fail("API Key 模式不读取客户端额度；模型调用不受影响", 400, CODES.invalidRequest)
  const expiresAt = Date.parse(metadata.croliExpiresAt || "")
  if (Number.isFinite(expiresAt) && expiresAt <= now()) {
    throw fail("额度查询会话已过期；保存的 API Key 仍可继续调用", 401, CODES.sessionExpired)
  }
  const data = await fetchJson(CREDITS_BALANCE, { key: jwt, fetchImpl })
  const balance = Number(data.balance)
  if (!Number.isFinite(balance)) throw fail("额度接口缺少有效 balance", 502, CODES.upstreamError)
  const trial = data.trial && typeof data.trial === "object" ? data.trial : null
  return {
    balance,
    trial: trial?.active === true ? {
      dailyLimit: Number(trial.dailyLimitCredits),
      used: Number(trial.usedCredits),
      remaining: Number(trial.remainingCredits),
      nextResetAt: trial.nextResetAt,
      endsAt: trial.endsAt,
    } : null,
  }
}

function gatewayUrl(input) {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input?.url || ""
  const url = new URL(raw)
  const base = new URL(BASE)
  if (url.origin !== base.origin || !url.pathname.startsWith(`${base.pathname}/`)) {
    throw fail("拒绝向非 Croli 网关地址转发 API Key", 400, CODES.invalidRequest)
  }
  return url.toString()
}

/** 只改鉴权、模型前缀和 stream usage；messages/system/tools 保持原样。 */
export async function forwardRequest(input, init, auth, { fetchImpl = fetch, includeUsage = true, deviceIdentity } = {}) {
  let key
  let url
  try {
    key = assertKey(auth)
    url = gatewayUrl(input)
  } catch (error) {
    return errorResponse(error.message, error.status || 400, error.code || CODES.invalidRequest)
  }

  const request = input instanceof Request ? input : null
  const incoming = new Headers(init?.headers ?? request?.headers ?? {})
  const headers = { authorization: `Bearer ${key}`, "user-agent": OFFICIAL_UA }
  for (const [name, value] of incoming) {
    const lower = name.toLowerCase()
    if (["authorization", "x-api-key", "x-goog-api-key", "host", "content-length", "content-encoding", "user-agent"].includes(lower)) continue
    // 设备头只能由本机私钥重签；透传旧值会变成 missing_signature / bad_signature。
    if (lower.startsWith("x-croli-device-") || lower === "x-croli-timestamp" || lower === "x-croli-nonce" || lower === "x-croli-signature") continue
    headers[name] = value
  }
  if (!Object.keys(headers).some((name) => name.toLowerCase() === "content-type")) headers["content-type"] = "application/json"

  let body = init?.body
  if (body === undefined && request) body = await request.clone().text()
  if (typeof body === "string") {
    body = rewriteJsonBody(body, [stripModelPrefix(PROVIDER), ...(includeUsage ? [ensureStreamUsage] : [])])
  }

  const method = init?.method ?? request?.method ?? "POST"
  try {
    // deviceIdentity 只给测试注入固定密钥用；生产路径留空，由本机凭据管理器读取。
    Object.assign(headers, deviceHeadersOrEmpty({ sk: key, method, url, body: body ?? null, identity: deviceIdentity }))
  } catch (error) {
    return errorResponse(error?.message ?? String(error), 400, CODES.invalidRequest)
  }

  try {
    const response = await fetchImpl(url, {
      method,
      headers,
      body,
      signal: init?.signal ?? request?.signal ?? AbortSignal.timeout(300_000),
      redirect: "error",
    })
    // 账号被上游明确停用：必须在 rewriteRefusal 之前判，且不能用 401/403 透传。
    // 403 不在宿主分流表里（当普通错误继续重试），401 会触发续期 / 换号 ——
    // 对一个再也不会好的账号，两者都是徒劳。见 ERROR-CODES §2 的 400 行。
    const banned = await accountBanResponse(response)
    if (banned) return banned
    return rewriteRefusal(response)
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || error?.name === "AbortError"
    return errorResponse(
      `Croli 网关${timeout ? "超时" : "网络错误"}：${error?.message ?? error}`,
      timeout ? 504 : 503,
      timeout ? CODES.upstreamTimeout : CODES.upstreamUnavailable,
    )
  }
}
