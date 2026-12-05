import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import { CroliAuthPlugin } from "../index.mjs"
import { createHash, generateKeyPairSync } from "node:crypto"
import { OFFICIAL_UA, CODES } from "../src/http.mjs"
import { loadDeviceIdentity, resetDeviceIdentityCache as resetDeviceSignCache } from "../src/device-sign.mjs"

// 测试用的固定设备身份：CI 是 Linux，读不到 Windows 凭据，必须注入。
const TEST_IDENTITY = (() => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const jwk = publicKey.export({ format: "jwk" })
  const raw = Buffer.concat([Buffer.from("04", "hex"), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")])
  return { key: privateKey, publicKey, deviceId: createHash("sha256").update(raw).digest("hex") }
})()
import {
  BASE,
  RELAY_SEARCH,
  CREDITS_BALANCE,
  MODEL_SPECS,
  forwardRequest,
  fetchLiveModels,
  exchangeRelayKey,
  importDesktopKey,
  fetchCredits,
  defaultCroliAuthFiles,
} from "../src/croli.mjs"

const auth = { type: "api", key: "csk_test" }
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
const fakeJwt = (payload = {}) => [
  Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
  Buffer.from(JSON.stringify(payload)).toString("base64url"),
  "signature",
].join(".")

test("直通只改模型前缀与 stream usage，消息和工具 schema 原样保留", async () => {
  const originalMessages = [
    { role: "system", content: "CALLER SYSTEM PROMPT — KEEP BYTE FOR BYTE" },
    { role: "user", content: "只回复 OK" },
  ]
  const originalTools = [{ type: "function", function: { name: "strict_tool", parameters: { type: "object", additionalProperties: false } } }]
  const raw = JSON.stringify({ model: "croli/gpt-6-luna", messages: originalMessages, tools: originalTools, stream: true })
  let captured
  const upstream = new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  const result = await forwardRequest(`${BASE}/chat/completions`, { method: "POST", body: raw, headers: { "x-custom": "kept" } }, auth, {
    deviceIdentity: TEST_IDENTITY,
    fetchImpl: async (url, init) => {
      captured = { url, init }
      return upstream
    },
  })
  assert.equal(result, upstream, "200/SSE 必须返回同一 Response，不能读流")
  assert.equal(captured.url, `${BASE}/chat/completions`)
  assert.equal(captured.init.headers.authorization, "Bearer csk_test")
  assert.equal(captured.init.headers["user-agent"], OFFICIAL_UA)
  assert.equal(captured.init.headers["x-custom"], "kept")
  assert.equal(captured.init.headers["x-croli-session"], undefined)
  const sent = JSON.parse(captured.init.body)
  assert.equal(sent.model, "gpt-6-luna")
  assert.deepEqual(sent.messages, originalMessages)
  assert.deepEqual(sent.tools, originalTools)
  assert.deepEqual(sent.stream_options, { include_usage: true })
  assert.equal(sent.system, undefined)
  assert.equal(sent.instructions, undefined)
  assert.equal(sent.prompt, undefined)
})

test("关闭 usage 或非流式时不添加 stream_options", async () => {
  for (const [includeUsage, stream] of [[false, true], [true, false]]) {
    let body
    await forwardRequest(`${BASE}/chat/completions`, { method: "POST", body: JSON.stringify({ model: "grok-4.6", messages: [], stream }) }, auth, {
    deviceIdentity: TEST_IDENTITY,
      includeUsage,
      fetchImpl: async (_url, init) => {
        body = JSON.parse(init.body)
        return json({ choices: [] })
      },
    })
    assert.equal(body.stream_options, undefined)
  }
})

test("外部 URL 不会偷走 API Key", async () => {
  let called = false
  const response = await forwardRequest("https://attacker.invalid/v1/chat/completions", { body: "{}" }, auth, {
    deviceIdentity: TEST_IDENTITY,
    fetchImpl: async () => { called = true; return json({}) },
  })
  assert.equal(called, false)
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error.code, CODES.invalidRequest)
})

test("误贴 JWT 时返回清晰 401，不发给上游", async () => {
  let called = false
  const response = await forwardRequest(`${BASE}/chat/completions`, { body: "{}" }, { type: "api", key: fakeJwt({ sub: "user_test" }) }, {
    deviceIdentity: TEST_IDENTITY,
    fetchImpl: async () => { called = true; return json({}) },
  })
  assert.equal(called, false)
  assert.equal(response.status, 401)
  assert.match((await response.json()).error.message, /不是 Croli 登录 JWT/)
})

test("模型级 400 翻成 404，响应原文保留", async () => {
  const response = await forwardRequest(`${BASE}/chat/completions`, { body: "{}" }, auth, {
    deviceIdentity: TEST_IDENTITY,
    fetchImpl: async () => json({ error: { message: "Model not found" } }, 400),
  })
  assert.equal(response.status, 404)
  assert.equal(response.headers.get("x-magpie-vendor-status"), "400")
  assert.deepEqual(await response.json(), { error: { message: "Model not found" } })
})

test("网络错误与超时分流为 503 / 504", async () => {
  const timeout = await forwardRequest(`${BASE}/chat/completions`, { body: "{}" }, auth, {
    deviceIdentity: TEST_IDENTITY,
    fetchImpl: async () => { throw new DOMException("timed out", "TimeoutError") },
  })
  assert.equal(timeout.status, 504)
  assert.equal((await timeout.json()).error.code, CODES.upstreamTimeout)
  const network = await forwardRequest(`${BASE}/chat/completions`, { body: "{}" }, auth, {
    deviceIdentity: TEST_IDENTITY,
    fetchImpl: async () => { throw new TypeError("fetch failed") },
  })
  assert.equal(network.status, 503)
  assert.equal((await network.json()).error.code, CODES.upstreamUnavailable)
})

test("live 目录只保留四个目标模型，不把隐藏模型带进来", async () => {
  const rows = [...MODEL_SPECS.map((spec) => ({ id: spec.id })), { id: "claude-fable-5-2" }]
  const models = await fetchLiveModels(auth, {
    deviceIdentity: TEST_IDENTITY,
    fetchImpl: async (url, init) => {
      assert.equal(url, `${BASE}/models`)
      assert.equal(init.headers.authorization, "Bearer csk_test")
      assert.equal(init.headers["user-agent"], OFFICIAL_UA)
      assert.equal(init.headers["x-croli-device-id"], TEST_IDENTITY.deviceId)
      assert.match(init.headers["x-croli-signature"], /^[A-Za-z0-9_-]+$/)
      return json({ data: rows })
    },
  })
  assert.deepEqual(models.map((model) => model.id), MODEL_SPECS.map((spec) => spec.id))
})

test("live 缺少目标模型时不从静态表补回", async () => {
  const models = await fetchLiveModels(auth, { deviceIdentity: TEST_IDENTITY, fetchImpl: async () => json({ data: [{ id: "grok-4.6" }] }) })
  assert.deepEqual(models.map((model) => model.id), ["grok-4.6"])
})

test("relay 选择已知可用模型最多的网关 Key", async () => {
  const result = await exchangeRelayKey(fakeJwt({ sub: "user_test" }), {
    fetchImpl: async (url) => {
      assert.equal(url, RELAY_SEARCH)
      return json({ resources: [
        { url: BASE, sk: "csk_one", models: ["grok-4.6"] },
        { url: BASE, sk: "csk_four", models: MODEL_SPECS.map((spec) => spec.id) },
      ] })
    },
  })
  assert.equal(result.key, "csk_four")
  assert.equal(result.matchedModels, MODEL_SPECS.length)
  await assert.rejects(() => exchangeRelayKey(fakeJwt(), {
    fetchImpl: async () => json({ resources: [{ url: "https://other.invalid/v1", sk: "csk_bad", models: ["grok-4.6"] }] }),
  }), /没有可用的 Croli 网关 Key/)
  await assert.rejects(() => exchangeRelayKey(fakeJwt(), {
    fetchImpl: async () => json({ resources: [{ url: BASE, sk: "csk_partial", models: ["grok-4.6"] }] }),
  }), /没有可用的 Croli 网关 Key/)
})

test("relay 接受上游已移除 gpt-6-luna 的正常资源", async () => {
  const models = [
    "DeepSeek-V4.1-Flash",
    "gpt-5.6-luna",
    "gpt-5.6-sol",
    "gpt-6.1-sol",
    "claude-opus-5.5",
    "grok-4.6",
    "claude-sonnet-5",
    "gemini-4-argon",
  ]
  const result = await exchangeRelayKey(fakeJwt({ sub: "user_test" }), {
    fetchImpl: async (url) => {
      assert.equal(url, RELAY_SEARCH)
      return json({ resources: [{ url: BASE, sk: "csk_live", models }] })
    },
  })
  assert.equal(result.key, "csk_live")
  assert.equal(result.endpoint, BASE)
  // 上游这份清单里有 8 条命中 MODEL_SPECS（gemini-4-argon 在 PR #4 里进了静态表）；
  // gpt-6-luna 已不在清单里，所以 8 = 9 条静态表减掉它。
  assert.equal(result.matchedModels, 8)
})

test("一次性导入只依赖临时 auth 文件，返回独立 Key 与账号 metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-croli-test-"))
  try {
    const file = join(dir, "auth.json")
    const token = fakeJwt({ sub: "user_test", exp: 2_000_000_000 })
    await writeFile(file, JSON.stringify({ access_token: token, expires_at: 2_000_000_000 }))
    const result = await importDesktopKey({ authFile: file, fetchImpl: async () => json({ resources: [{ url: BASE, sk: "csk_imported", models: MODEL_SPECS.map((spec) => spec.id) }] }) })
    assert.equal(result.key, "csk_imported")
    assert.equal(result.uid, "user_test")
    assert.equal(result.metadata.croliAccessToken, token)
    assert.equal(result.metadata.croliExpiresAt, new Date(2_000_000_000_000).toISOString())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("OAuth callback 完成一次性导入，之后保存的是网关 Key", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-croli-callback-"))
  const previous = process.env.CROLI_AUTH_FILE
  try {
    const file = join(dir, "auth.json")
    await writeFile(file, JSON.stringify({ access_token: fakeJwt({ sub: "user_callback", exp: 2_000_000_000 }), refresh_token: "refresh_callback", expires_at: 2_000_000_000 }))
    process.env.CROLI_AUTH_FILE = file
    t.mock.method(globalThis, "fetch", async () => json({ resources: [{ url: BASE, sk: "csk_callback", models: MODEL_SPECS.map((spec) => spec.id) }] }))
    const plugin = await CroliAuthPlugin()
    const flow = await plugin.auth.methods[0].authorize()
    const result = await flow.callback()
    assert.equal(result.type, "success")
    assert.equal(result.access, "csk_callback")
    assert.equal(result.expires, 2_000_000_000_000)
    assert.equal(result.refresh, "refresh_callback")
    assert.equal(result.uid, "user_callback")
  } finally {
    if (previous === undefined) delete process.env.CROLI_AUTH_FILE
    else process.env.CROLI_AUTH_FILE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test("真实额度形状映射为今日窗口和余额窗口", async (t) => {
  const token = fakeJwt({ sub: "user_usage" })
  const creditsResponse = () => json({ balance: 4000, trial: { active: true, dailyLimitCredits: 2000, usedCredits: 500, remainingCredits: 1500, nextResetAt: "2026-11-21T00:00:00Z", endsAt: "2026-11-27T00:00:00Z" } })
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(url, CREDITS_BALANCE)
    return creditsResponse()
  })
  const value = await fetchCredits({ metadata: { croliAccessToken: token, croliExpiresAt: "2099-01-01T00:00:00Z" } }, {
    now: () => 1_700_000_000_000,
  })
  assert.equal(value.balance, 4000)
  assert.equal(value.trial.used, 500)
  const plugin = await CroliAuthPlugin({ magpie: { option: () => false } })
  const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: "csk_usage", metadata: { croliAccessToken: token, croliExpiresAt: "2099-01-01T00:00:00Z" } }))
  assert.equal(usage.windows.length, 2)
  assert.equal(usage.windows[0].used, 25)
  assert.equal(usage.windows[1].balance, 4000)
})

test("过期额度会话不导致 API Key 被标记失效", async () => {
  await assert.rejects(() => fetchCredits({ metadata: { croliAccessToken: fakeJwt(), croliExpiresAt: "2000-01-01T00:00:00Z" } }), /模型调用不受影响|仍可继续调用/)
  const plugin = await CroliAuthPlugin({ magpie: { option: () => false } })
  const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: "csk_expired_usage", metadata: { croliAccessToken: fakeJwt(), croliExpiresAt: "2000-01-01T00:00:00Z" } }))
  assert.match(usage.error, /模型调用不受影响/)
  assert.equal(usage.signIn, undefined)
})

test("provider.models 仅把网关 401 标成 Key 失效", async (t) => {
  const plugin = await CroliAuthPlugin({}, { deviceIdentity: TEST_IDENTITY })
  t.mock.method(globalThis, "fetch", async () => json({ error: { message: "unauthorized" } }, 401))
  await assert.rejects(() => plugin.provider.models({}, { auth }), (error) => error.signIn === "expired")
})

// 损坏的设备凭据（凭据管理器里有 secret:free-device-key.croli，但解不成 PKCS#8）
// 必须落在「模型级错误」这一侧：不标账号、不发请求。文案可读，code 可分支。
test("设备凭据损坏时返回可读的模型级错误，不把账号标成登录失效", async () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const corrupt = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64").slice(0, 16)
  resetDeviceSignCache()
  let corruptError
  try {
    loadDeviceIdentity({ exec: () => corrupt, platform: "win32", env: { ...process.env, CROLI_DEVICE_KEY_DISABLE: "0" } })
  } catch (error) {
    corruptError = error
  } finally {
    resetDeviceSignCache()
  }
  assert.equal(corruptError?.code, "device_key_corrupt")
  assert.doesNotMatch(corruptError.message, /ERR_OSSL_/)

  // 真实路径里这个异常由 deviceSignHeaders 抛出；forwardRequest 的 catch 把它转成
  // 400 invalid_request，且不带 x-magpie-sign-in —— 这就是「不误标账号失效」的机制。
  // 这里用一个在签名时抛同一个错误的 identity 复现那一刻。
  let sent = false
  const response = await forwardRequest(`${BASE}/chat/completions`, { body: "{}" }, auth, {
    deviceIdentity: { get key() { throw corruptError } },
    fetchImpl: async () => { sent = true; return json({}) },
  })
  assert.equal(sent, false, "凭据坏掉时不能把请求发出去")
  assert.equal(response.status, 400)
  assert.equal(response.headers.get("x-magpie-sign-in"), null)
  const body = await response.json()
  assert.equal(body.error.code, CODES.invalidRequest)
  assert.doesNotMatch(body.error.message, /ERR_OSSL_/)
  assert.match(body.error.message, /设备凭据|损坏|无法解析/)
})

// 同一条损坏凭据在「拉模型目录」这一侧：目录失败回退静态表，账号照常可用。
// 这条是「上层兜底」的锁 —— 改错误文案时不许把兜底改成抛错或标失效。
test("设备凭据损坏时模型目录回退静态表，不抛错也不标账号", async (t) => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const corrupt = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64").slice(0, 16)
  resetDeviceSignCache()
  let corruptError
  try {
    loadDeviceIdentity({ exec: () => corrupt, platform: "win32", env: { ...process.env, CROLI_DEVICE_KEY_DISABLE: "0" } })
  } catch (error) {
    corruptError = error
  } finally {
    resetDeviceSignCache()
  }
  assert.equal(corruptError?.code, "device_key_corrupt")

  let sent = false
  t.mock.method(globalThis, "fetch", async () => { sent = true; return json({ data: [] }) })
  const plugin = await CroliAuthPlugin({}, { deviceIdentity: { get key() { throw corruptError } } })
  const models = await plugin.provider.models({}, { auth })
  assert.equal(sent, false, "签名失败时不能把目录请求发出去")
  // 回退静态表：八个模型照常列出，账号没有被标成失效。
  assert.ok(Object.keys(models).length > 0)
  assert.equal(models[MODEL_SPECS[0].id].id, MODEL_SPECS[0].id)
})

test("积分读取失败时仍保留邀请窗口，不改写到 user 字段", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "croli-usage-invite-test-"))
  try {
    const plugin = await CroliAuthPlugin({}, { inviteCacheDir: dir })
    t.mock.method(globalThis, "fetch", async (url) => {
      if (url === CREDITS_BALANCE) return json({ code: "rate_limited", message: "too many" }, 429)
      if (String(url).includes("/v1/invite/code")) return json({ inviteCode: "Degraded123", inviterRewardCredits: 2500, inviteeRewardCredits: 3000 })
      if (String(url).includes("/v1/invite/list")) return json({ completedCount: 0, totalRewardCredits: 0 })
      throw new Error(`unexpected ${url}`)
    })
    const token = fakeJwt({ sub: "user_degraded" })
    const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: "csk_degraded_usage", metadata: { userId: "user_degraded", croliAccessToken: token, croliExpiresAt: "2099-01-01T00:00:00Z" } }))
    assert.match(usage.plan, /积分暂不可用/)
    assert.equal(usage.error, undefined)
    assert.equal(usage.user, undefined)
    assert.equal(usage.windows.length, 1)
    assert.equal(usage.windows[0].display, "https://www.croli.net/invite/?code=Degraded123")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── #5：同一 UID 重新导入不能变成两个账号 ────────────────────────────
//
// 宿主按「accountId 相同且 uid 相同」替换旧记录（HOOKS 八的 settle）。
// 一次性导入原来硬写 accountId:""，而原记录有名字 —— 两条判据都对不上，
// 同一个人于是多出一条 croli#xxxxxx。修法是把已有显示名读回来。
test("同 UID 重新导入时复用已有显示名，宿主才能替换而不是新增", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-croli-dedupe-"))
  const previous = process.env.CROLI_AUTH_FILE
  try {
    const authFile = join(dir, "auth.json")
    await writeFile(authFile, JSON.stringify({ access_token: fakeJwt({ sub: "user_dedupe", exp: 2_000_000_000 }), refresh_token: "r", expires_at: 2_000_000_000 }))
    // 宿主目录里这个 UID 已经有一条带名字的记录
    await writeFile(join(dir, "plugin-auth.json"), JSON.stringify({
      croli: { type: "oauth", access: "csk_old", accountId: "linziyi", metadata: { userId: "user_dedupe" } },
    }))
    process.env.CROLI_AUTH_FILE = authFile
    t.mock.method(globalThis, "fetch", async () => json({ resources: [{ url: BASE, sk: "csk_new", models: MODEL_SPECS.map((spec) => spec.id) }] }))
    const plugin = await CroliAuthPlugin({}, { magpieConfigDir: dir })
    const result = await (await plugin.auth.methods[0].authorize()).callback()
    assert.equal(result.type, "success")
    assert.equal(result.uid, "user_dedupe")
    assert.equal(result.accountId, "linziyi", "显示名必须复用，否则宿主会新增一条重复账号")
  } finally {
    if (previous === undefined) delete process.env.CROLI_AUTH_FILE
    else process.env.CROLI_AUTH_FILE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test("新 UID 没有历史记录时仍给空 accountId，交由宿主回退供应商名", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "magpie-croli-dedupe-new-"))
  const previous = process.env.CROLI_AUTH_FILE
  try {
    const authFile = join(dir, "auth.json")
    await writeFile(authFile, JSON.stringify({ access_token: fakeJwt({ sub: "user_brand_new", exp: 2_000_000_000 }), expires_at: 2_000_000_000 }))
    await writeFile(join(dir, "plugin-auth.json"), JSON.stringify({
      croli: { type: "oauth", access: "csk_old", accountId: "someone-else", metadata: { userId: "user_other" } },
    }))
    process.env.CROLI_AUTH_FILE = authFile
    t.mock.method(globalThis, "fetch", async () => json({ resources: [{ url: BASE, sk: "csk_new2", models: MODEL_SPECS.map((spec) => spec.id) }] }))
    const plugin = await CroliAuthPlugin({}, { magpieConfigDir: dir })
    const result = await (await plugin.auth.methods[0].authorize()).callback()
    assert.equal(result.accountId, "", "不编造，也不借用别人的名字")
    assert.equal(result.uid, "user_brand_new")
  } finally {
    if (previous === undefined) delete process.env.CROLI_AUTH_FILE
    else process.env.CROLI_AUTH_FILE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

// ── #5：401 的两种成因给不同下一步 ──────────────────────────────────
//
// 账户 JWT 被拒有两种原因，用户的动作不一样：本机客户端换号了 → 先换回去；
// 会话被吊销 → 直接重新导入。原来两种情况同一句话，照着做有一半白跑。
// 邀请接口也 401：windows 为空时才走 error 出口（HOOKS：error 是「替代 windows 显示」）
const rejectedCredits = (t) => t.mock.method(globalThis, "fetch", async (url) => {
  if (url === CREDITS_BALANCE) return json({ code: "unauthenticated", message: "unauthenticated" }, 401)
  if (String(url).includes("/v1/invite") || String(url).includes("/invite/")) {
    return json({ code: "unauthenticated", message: "unauthenticated" }, 401)
  }
  throw new Error(`unexpected ${url}`)
})

const rejectedAuth = () => ({
  type: "oauth",
  access: "csk_rejected",
  metadata: { userId: "user_rejected", croliAccessToken: fakeJwt({ sub: "user_rejected" }), croliExpiresAt: "2099-01-01T00:00:00Z" },
})

test("本机客户端换号导致的 401：提示先换回账号再导入", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "croli-401-switched-"))
  const authFile = join(dir, "auth.json")
  const previous = process.env.CROLI_AUTH_FILE
  try {
    // 桌面登录文件属于 user_other —— 也就是说客户端已经换号了
    await writeFile(authFile, JSON.stringify({ access_token: fakeJwt({ sub: "user_other" }) }))
    process.env.CROLI_AUTH_FILE = authFile
    rejectedCredits(t)
    const plugin = await CroliAuthPlugin({}, { inviteCacheDir: dir, magpie: { option: () => true } })
    const usage = await plugin.auth.usage(async () => rejectedAuth())
    // 邀请也 401 → 没有 windows，走 error 出口（plan 此时就是供应商名）
    assert.equal(usage.plan, "Croli")
    assert.equal(usage.windows.length, 0)
    assert.match(usage.error, /另一个账号/)
    assert.match(usage.error, /先在客户端登录回这个账号/)
    assert.match(usage.error, /模型调用不受影响/)
  } finally {
    if (previous === undefined) delete process.env.CROLI_AUTH_FILE
    else process.env.CROLI_AUTH_FILE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test("会话被吊销导致的 401：提示重新导入，不必换号", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "croli-401-revoked-"))
  const authFile = join(dir, "auth.json")
  const previous = process.env.CROLI_AUTH_FILE
  try {
    // 桌面登录文件仍是这个账号本身 → 是会话被吊销，不是换号
    await writeFile(authFile, JSON.stringify({ access_token: fakeJwt({ sub: "user_rejected" }) }))
    process.env.CROLI_AUTH_FILE = authFile
    rejectedCredits(t)
    const plugin = await CroliAuthPlugin({}, { inviteCacheDir: dir, magpie: { option: () => true } })
    const usage = await plugin.auth.usage(async () => rejectedAuth())
    assert.equal(usage.plan, "Croli")
    assert.equal(usage.windows.length, 0)
    assert.match(usage.error, /吊销/)
    assert.doesNotMatch(usage.error, /另一个账号/)
    assert.match(usage.error, /模型调用不受影响/)
  } finally {
    if (previous === undefined) delete process.env.CROLI_AUTH_FILE
    else process.env.CROLI_AUTH_FILE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

// ── #13 截图的真实形态：积分 401，但邀请窗口有缓存值 → windows 非空 → 徽章出口 ──
//
// 这一支最容易被漏：三路提示原本只在 windows 为空时挂到 error 上，
// 而 `error` 会**替代** windows 显示，所以有邀请窗口时它不能拿来做载体。
// 结果是徽章只有「账户会话待续」、下一步动作一句都到不了用户眼前。
test("有邀请窗口时仍然能看到「该做什么」：换成 text-only 窗口，不吞提示", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "croli-badge-hint-"))
  const authFile = join(dir, "auth.json")
  const previous = process.env.CROLI_AUTH_FILE
  try {
    // 本机客户端已换到 user_other → owned === false → 提示是「先换回账号再导入」
    await writeFile(authFile, JSON.stringify({ access_token: fakeJwt({ sub: "user_other" }) }))
    process.env.CROLI_AUTH_FILE = authFile
    t.mock.method(globalThis, "fetch", async (url) => {
      if (url === CREDITS_BALANCE) return json({ code: "unauthenticated", message: "unauthenticated" }, 401)
      if (String(url).includes("/v1/invite/code")) return json({ inviteCode: "INV123", inviterRewardCredits: 1000, inviteeRewardCredits: 1000 })
      if (String(url).includes("/v1/invite/list")) return json({ completedCount: 1, totalRewardCredits: 1000 })
      throw new Error(`unexpected ${url}`)
    })
    const plugin = await CroliAuthPlugin({}, { inviteCacheDir: dir, magpie: { option: () => true } })
    const usage = await plugin.auth.usage(async () => rejectedAuth())

    assert.equal(usage.plan, "Croli · 账户会话待续")
    // error 会替代 windows 显示，所以它有邀请窗口时必须是 undefined
    assert.equal(usage.error, undefined)
    // 邀请窗口还在
    const invite = usage.windows.find((w) => String(w.name).startsWith("邀请链接"))
    assert.ok(invite, "邀请窗口不能被吞掉")
    assert.match(invite.display, /invite\/\?code=INV123/)
    // 提示也在，且是完整那句（不是被截断的徽章文字）
    const hint = usage.windows.find((w) => w.name === "账户会话")
    assert.ok(hint, "三路提示必须有一条窗口承载，否则用户看不到下一步")
    assert.equal(hint.textOnly, undefined)
    assert.match(hint.display, /另一个账号/)
    assert.match(hint.display, /先在客户端登录回这个账号/)
    // text-only 窗口不能带 used/amount/limit，否则会被当成占比进入路由
    assert.equal(hint.used, undefined)
    assert.equal(hint.amount, undefined)
    assert.equal(hint.limit, undefined)
  } finally {
    if (previous === undefined) delete process.env.CROLI_AUTH_FILE
    else process.env.CROLI_AUTH_FILE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test("macOS 上默认登录态路径包含 ~/Library/Application Support/Croli/auth.json，且排在 ~/.config 之前", () => {
  const files = defaultCroliAuthFiles({}, "darwin")
  const mac = join(homedir(), "Library", "Application Support", "Croli", "auth.json")
  const xdg = join(homedir(), ".config", "croli", "auth.json")
  assert.ok(files.includes(mac))
  assert.ok(files.indexOf(mac) < files.indexOf(xdg))
})

test("非 macOS 不加 Library 路径；CROLI_AUTH_FILE 仍然优先且唯一", () => {
  assert.ok(!defaultCroliAuthFiles({}, "linux").some((file) => file.includes("Application Support")))
  assert.deepEqual(defaultCroliAuthFiles({ CROLI_AUTH_FILE: "/x/auth.json" }, "darwin"), ["/x/auth.json"])
})

test("live 目录带上 gemini-4-argon，但不带实测不可用的 fable / deepseek 变体", async () => {
  const rows = ["claude-fable-5-2", "deepseek-v4.1-flash", "deepseek-v4-flash", "gemini-4-argon", "claude-opus-5.5"].map((id) => ({ id }))
  // 0.1.11 起 /v1/models 也走设备签名：没有本机凭据会被上游当旧客户端 403，
  // 所以这条用例必须像其他目录用例一样注入固定身份。
  const models = await fetchLiveModels(auth, { deviceIdentity: TEST_IDENTITY, fetchImpl: async () => json({ data: rows }) })
  assert.deepEqual(models.map((model) => model.id).sort(), ["claude-opus-5.5", "gemini-4-argon"])
})
