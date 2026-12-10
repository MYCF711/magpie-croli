// tests/account-banned.test.mjs —— 维护者补测（PR #18 吸收时追加）
//
// 作者写了 classifyAccountError() 函数本体和 12 条边界用例，但**没有把它接进
// forwardRequest()**。于是宿主看到的永远是上游原样 403 / 401，而不是
// 400 + account_banned —— 对封禁账号，401 会触发续期 / 换号，403 不在宿主分流表里
// 会按普通错误继续重试，两者都是徒劳。
//
// 本条锁的是**接入路径**：forwardRequest 收到「账号被封」的响应时，
// 必须返回 400 + code=account_banned，并保留 x-magpie-vendor-status 供诊断。
// 真登录失效、模型级范围限定、客户端门槛等仍按原分支处理。

import test from "node:test"
import assert from "node:assert/strict"

import { forwardRequest } from "../src/croli.mjs"

const AUTH = { type: "oauth", access: "jwt", metadata: { croliAccessToken: "jwt", userId: "u1" } }

async function probe(status, body) {
  return forwardRequest(
    "https://ds.croli.net/v1/chat/completions",
    { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    AUTH,
    { fetchImpl: async () => new Response(body, { status, headers: { "content-type": "application/json" } }) },
  )
}

test("403 + User has been banned → 400 + account_banned（保留 vendor status）", async () => {
  const res = await probe(403, JSON.stringify({ error: "User has been banned" }))
  assert.equal(res.status, 400, "必须改写为 400，不能透传 403")
  const body = await res.json()
  assert.equal(body.error.code, "account_banned")
  assert.match(body.error.message, /停用此账号/, "必须保留上游原文")
  assert.match(body.error.message, /User has been banned/)
  assert.equal(res.headers.get("x-magpie-vendor-status"), "403", "必须保留上游真实状态供诊断")
})

test("401 + User has been banned → 400 + account_banned（不是 401，不触发续期）", async () => {
  const res = await probe(401, JSON.stringify({ error: "User has been banned" }))
  assert.equal(res.status, 400, "封禁不能落 401，否则会触发凭据续期 / 换号")
  const body = await res.json()
  assert.equal(body.error.code, "account_banned")
  assert.equal(res.headers.get("x-magpie-vendor-status"), "401")
})

test("new_api_error 包装的封禁也要识别", async () => {
  const res = await probe(403, "new_api_error: User has been banned")
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.error.code, "account_banned")
})

test("真登录失效仍按原分支处理，不升级为封禁", async () => {
  const res = await probe(401, JSON.stringify({ error: "invalid token" }))
  assert.equal(res.status, 401, "真登录失效必须保持 401")
  const body = await res.json()
  assert.notEqual(body?.error?.code, "account_banned")
})

test("模型级范围限定不升级为封禁", async () => {
  const res = await probe(403, JSON.stringify({ error: "User is banned from using this model" }))
  assert.equal(res.status, 403, "模型级 banned 必须保持 403 透传")
})

test("客户端门槛 403 不被封禁判定抢先（clientGateResponse 仍工作）", async () => {
  const res = await probe(403, "请将 Croli 升级到最新版本")
  // 客户端门槛是 403 → 404（model_not_found），与封禁判定互斥
  assert.equal(res.status, 404)
})
