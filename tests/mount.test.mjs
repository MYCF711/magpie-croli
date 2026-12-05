// Croli 入口与九钩子装配契约。
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import * as entry from "../index.mjs"

const { CroliAuthPlugin, _internal } = entry
const EXPECTED = [
  "DeepSeek-V4.1-Flash",
  "gpt-6-luna",
  "gpt-6.1-sol",
  "gpt-5.6-sol",
  "gpt-5.6-luna",
  "claude-opus-5.5",
  "claude-sonnet-5",
  "grok-4.6",
  "gemini-4-argon",
]
// 只实测过文本的模型：不声明图片输入（spec.vision === false）
const TEXT_ONLY = new Set(_internal.MODELS.filter((spec) => spec.vision === false).map((spec) => spec.id))

test("入口只导出一个插件工厂", () => {
  assert.deepEqual(Object.entries(entry).filter(([, value]) => typeof value === "function").map(([key]) => key), ["CroliAuthPlugin"])
  assert.equal(typeof _internal, "object")
})

test("九项钩子、四种登录与数据字段齐全", async () => {
  const plugin = await CroliAuthPlugin({ client: {} })
  assert.equal(typeof plugin.config, "function")
  assert.equal(plugin.auth.provider, "croli")
  assert.equal(typeof plugin.auth.refresh, "function")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(typeof plugin.auth.checkin, "function")
  assert.equal(typeof plugin.provider.models, "function")
  assert.equal(typeof plugin["chat.headers"], "function")
  assert.equal(plugin.provider.id, "croli")
  assert.ok(plugin.auth.icon.startsWith("data:image/"))
  assert.ok(plugin.auth.maxConcurrency >= 1)
  assert.equal(plugin.auth.methods.length, 4)
  assert.equal(plugin.auth.methods[0].type, "oauth")
  assert.equal(plugin.auth.methods[0].authorize.constructor.name, "AsyncFunction")
  assert.equal(plugin.auth.methods[1].type, "oauth")
  assert.equal(plugin.auth.methods[1].authorize.constructor.name, "AsyncFunction")
  assert.equal(plugin.auth.methods[2].type, "api")
  assert.equal(plugin.auth.methods[2].authorize, undefined, "API Key 应由宿主原样保存")
  assert.equal(plugin.auth.methods[3].type, "oauth")
  assert.equal(plugin.auth.methods[3].authorize.constructor.name, "AsyncFunction")
})

test("config 声明完整模型表，窗口和实测图片能力完整", async () => {
  const plugin = await CroliAuthPlugin()
  const cfg = {}
  await plugin.config(cfg)
  const models = cfg.provider.croli.models
  assert.deepEqual(Object.keys(models), EXPECTED)
  for (const [id, model] of Object.entries(models)) {
    assert.equal(model.id, id)
    assert.equal(model.api.url, _internal.BASE)
    assert.equal(model.api.npm, "@ai-sdk/openai-compatible")
    assert.notEqual(model.free, true)
    assert.ok(model.limit.context >= 500_000)
    assert.ok(model.limit.output >= 64_000)
    const vision = !TEXT_ONLY.has(id)
    assert.deepEqual(model.modalities.input, vision ? ["text", "image"] : ["text"])
    assert.deepEqual(model.modalities.output, ["text"])
    assert.equal(model.capabilities.attachment, vision)
    assert.equal(model.capabilities.toolcall, true)
    assert.equal(model.capabilities.reasoning, true)
    for (const key of ["text", "image", "audio", "video", "pdf"]) {
      assert.equal(typeof model.capabilities.input[key], "boolean")
    }
    assert.equal(model.capabilities.input.image, vision)
  }
})

test("gemini-4-argon 只声明文本输入，其余模型保持图片能力", async () => {
  const plugin = await CroliAuthPlugin()
  const cfg = {}
  await plugin.config(cfg)
  const models = cfg.provider.croli.models
  assert.deepEqual([...TEXT_ONLY], ["gemini-4-argon"])
  assert.equal(models["gemini-4-argon"].capabilities.input.image, false)
  assert.equal(models["gemini-4-argon"].limit.context, 1_048_576)
  assert.equal(models["claude-opus-5.5"].capabilities.input.image, true)
})

// ── 没有设备凭据的机器：请求必须照常发出（0.1.11 曾在这一支本地就失败）──
//
// 事故：设备签名接进转发链路时用的是「读不到凭据就抛」，于是 macOS / Linux /
// 没装官方客户端的 Windows 上**请求根本不出门** —— 用户看到的是插件自己编的
// 400，上游一次都没被问过。而 0.1.7（无设备签名）发的是不带这四个头的请求，
// #5 的反馈者在那种状态下聊天是能用的。
test("没有设备凭据时照常发出不签名的请求，不在本地把请求拦下", async () => {
  const { forwardRequest } = await import("../src/croli.mjs")
  const { resetDeviceIdentityCache } = await import("../src/device-sign.mjs")
  // 确定性：不依赖跑用例的机器有没有装官方客户端。
  const previous = process.env.CROLI_DEVICE_KEY_DISABLE
  process.env.CROLI_DEVICE_KEY_DISABLE = "1"
  resetDeviceIdentityCache()
  let captured = null
  const response = await forwardRequest(
    "https://ds.croli.net/v1/chat/completions",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "croli/gemini-4-argon", messages: [{ role: "user", content: "hi" }] }),
    },
    { type: "api", key: "csk_nodevice" },
    {
      // 不注入 deviceIdentity → 走真实读凭据路径；本机（以及 macOS/Linux）读不到
      fetchImpl: async (url, init) => {
        captured = { url: String(url), headers: Object.fromEntries(new Headers(init.headers)) }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
      },
    },
  )
  assert.equal(response.status, 200, "没有设备凭据不能让插件在本地就失败")
  assert.ok(captured, "请求必须真的发到上游")
  assert.equal(captured.headers.authorization, "Bearer csk_nodevice", "网关 Key 仍然要带")
  const deviceHeaders = Object.keys(captured.headers).filter((name) => name.toLowerCase().startsWith("x-croli-device"))
  assert.deepEqual(deviceHeaders, [], "没有凭据就不要伪造设备头，退回 0.1.7 的不签名请求")
  if (previous === undefined) delete process.env.CROLI_DEVICE_KEY_DISABLE
  else process.env.CROLI_DEVICE_KEY_DISABLE = previous
  resetDeviceIdentityCache()
})

test("凭据损坏时仍然报错，不静默退化成不签名", async () => {
  const { deviceSignHeaders } = await import("../src/device-sign.mjs")
  // 「有这一条但解不成 PKCS#8」是 0.1.12 有意做的可读文案，用户重开客户端就能修；
  // 静默忽略会把可诊断的状态藏起来。所以只有「本机根本没有」才放行。
  assert.throws(
    () => deviceSignHeaders({ sk: "csk_x", method: "POST", url: "https://ds.croli.net/v1/chat/completions", body: null, identity: null }),
    (error) => error.code === "croli_device_credential_missing",
    "签名函数本身仍然区分「没有凭据」，退化发生在转发层",
  )
})

test("一次性导入的 authorize 立即返回且不打开浏览器", async () => {
  const plugin = await CroliAuthPlugin()
  const flow = await plugin.auth.methods[0].authorize()
  assert.equal(flow.opened, true)
  assert.equal(flow.method, "auto")
  assert.equal(typeof flow.callback, "function")
})

test("loader 同时接受原生 API Key 与一次性导入的 oauth Key", async () => {
  const plugin = await CroliAuthPlugin()
  for (const auth of [{ type: "api", key: "csk_test" }, { type: "oauth", access: "csk_test" }]) {
    const loaded = await plugin.auth.loader(async () => auth)
    assert.equal(loaded.baseURL, _internal.BASE)
    assert.equal(loaded.apiKey, "csk_test")
    assert.equal(typeof loaded.fetch, "function")
  }
  assert.deepEqual(await plugin.auth.loader(async () => null), {})
})

test("未登录与纯 API Key 的 usage 都不伪造额度", async () => {
  const plugin = await CroliAuthPlugin()
  assert.deepEqual(await plugin.auth.usage(async () => null), { error: "未登录", windows: [] })
  const direct = await plugin.auth.usage(async () => ({ type: "api", key: "csk_direct" }))
  assert.match(direct.error, /不读取客户端额度/)
  assert.deepEqual(direct.windows, [])
})

test("未登录模型目录回退静态表，签到没有写操作", async () => {
  const plugin = await CroliAuthPlugin()
  const models = await plugin.provider.models({}, { auth: null })
  assert.deepEqual(Object.keys(models), EXPECTED)
  assert.deepEqual(await plugin.auth.checkin(async () => null), { outcome: "ineligible", message: "纯 API Key 没有签到凭证，请重新一次性导入" })
  assert.equal(await plugin.auth.refresh(), undefined)
})

test("chat.headers 不添加任何客户端头；选项在使用点读取", async () => {
  const source = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  const plugin = await CroliAuthPlugin()
  const output = { headers: { existing: "kept" } }
  await plugin["chat.headers"]({ model: { providerID: "croli" }, sessionID: "secret-session" }, output)
  assert.deepEqual(output, { headers: { existing: "kept" } })
  assert.deepEqual(plugin.auth.options.map((item) => item.key), ["stream-usage", "auto-checkin", "invite_preferred"])
  for (const item of plugin.auth.options) assert.equal(item.default, true)
  assert.deepEqual(plugin.auth.options.map((item) => item.placement), [undefined, undefined, undefined])
  assert.match(plugin.auth.options.find((item) => item.key === "invite_preferred")?.description, /指定账号或手动邀请码/)
  assert.match(source, /_ctx\?\.magpie\?\.option\?\.\(PROVIDER, key\)/)
  assert.match(source, /option\("stream-usage", true\)/)
})

test("运行时代码不启动官方客户端或 Agent", () => {
  const source = readFileSync(new URL("../index.mjs", import.meta.url), "utf8")
  assert.doesNotMatch(source, /Croli\.exe|croli-server|child_process|spawn\(|exec\(/i)
})
