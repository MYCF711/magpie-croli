// tests/daily-event.test.mjs —— 每日首聊事件只由真实对话触发
//
// 这段锁住的是一个**曾经存在过的谎报**：签到路径里曾有这样一段
//
//   const chat = await recordDailyConversation(auth, "croli-checkin", {})
//
// 它会在用户当天一句话都没说的情况下，向上游上报一次 `agent_turn_completed`。
// 后来的注释自己写着理由：「上游给模型接口加了设备签名门槛后，真实对话可能拿不到，
// 签到后顺手把当天任务结掉」—— 也就是明知拿不到真实对话，就伪造一条。
//
// 为什么这件事严重：上游按账号处置时，「做不到事实就不要发」比多拿几分重要；
// 谎报一次是自曝，谎报 N 天是递证据。而 scrub 那轮已把该事件的品牌前缀洗成中性，
// 等于把伪造事件的指纹洗干净后继续天天发，比改之前更隐蔽。
//
// 这里的断言方向：**签到怎么都不许发 events**；真实对话完成才发，且只发一次。

import test from "node:test"
import assert from "node:assert/strict"

import { CroliAuthPlugin, _internal } from "../index.mjs"
import { OPS_EVENTS_URL, OPS_HOME_URL } from "../src/croli-account.mjs"

const { PROVIDER } = _internal

/**
 * 造一个足够应答「签到」链路的 fetch 替身，并记录打过的 URL。
 *
 * ops/home 需要返回一个带 daily-checkin 任务的 home；ops/checkin 回 200。
 * 其余一律 404，让任何意外请求都显形（而不是静默通过）。
 */
function makeFetch({ credit = 10 } = {}) {
  const calls = []
  const fetchImpl = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input)
    calls.push({ url, method: init.method || "GET" })
    if (url.startsWith(OPS_HOME_URL)) {
      return Response.json({
        programs: [
          {
            tasks: [
              {
                id: "task-checkin",
                key: "daily-checkin",
                status: "claimable",
                periodKey: "2026-12-10",
                credit,
              },
              // 关键夹具：每日首聊任务**处于可领状态**。
              // 没有这一条，recordDailyConversation 会因 findTask 找不到而提前返回
              // ineligible，于是「谎报代码有没有加回来」根本测不出来 —— 假绿。
              {
                id: "task-first-chat",
                key: "daily-first-chat",
                status: "claimable",
                periodKey: "2026-12-10",
                eventKey: "agent_turn_completed",
                credit,
              },
            ],
          },
        ],
      })
    }
    if (url.includes("/v1/ops/checkin")) {
      return Response.json({ credit, streak: { current: 3 } })
    }
    return new Response("unexpected", { status: 404 })
  }
  return { fetchImpl, calls }
}

const auth = {
  type: "oauth",
  access: "access-token",
  refresh: "refresh-token",
  metadata: {
    croliAccessToken: "jwt-access",
    croliExpiresAt: "2099-01-01T00:00:00.000Z",
    userId: "user-123",
  },
}

/** 断言在一串调用里没有打到 events 端点。 */
function assertNoEvents(calls) {
  const hit = calls.filter((c) => c.url.startsWith(OPS_EVENTS_URL))
  assert.equal(hit.length, 0, `签到路径不许打 events，实际打了 ${hit.length} 次`)
}

test("签到成功时也绝不上报每日首聊事件", async () => {
  const plugin = await CroliAuthPlugin({}, { magpieConfigDir: "/nonexistent", inviteCacheDir: "/nonexistent" })
  const { fetchImpl, calls } = makeFetch()
  const restored = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    const result = await plugin.auth.checkin(async () => auth)
    // 签到本身成功（不是被跳过）
    assert.equal(result.outcome, "done_or_claimed_or_similar" in result ? result.outcome : result.outcome, result.outcome)
    assert.ok(!["ineligible", "inactive", "failed"].includes(result.outcome), `签到应当成功，实得 ${result.outcome}`)
    // 但一次 events 都没有
    assertNoEvents(calls)
  } finally {
    globalThis.fetch = restored
  }
})

test("签到路径连一次 events 调用都不产生（延迟型也不行）", async () => {
  const plugin = await CroliAuthPlugin({}, { magpieConfigDir: "/nonexistent", inviteCacheDir: "/nonexistent" })
  const { fetchImpl, calls } = makeFetch()
  const restored = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    await plugin.auth.checkin(async () => auth)
    // 等一个宏任务，让任何 setTimeout(…, 0) 形式的延迟上报有机会发生
    await new Promise((resolve) => setTimeout(resolve, 20))
    assertNoEvents(calls)
  } finally {
    globalThis.fetch = restored
  }
})

test("自动签到关闭时不打任何上游请求", async () => {
  const plugin = await CroliAuthPlugin(
    { magpie: { option: (provider, key) => (provider === PROVIDER && key === "auto-checkin" ? false : undefined) } },
    { magpieConfigDir: "/nonexistent", inviteCacheDir: "/nonexistent" },
  )
  const { fetchImpl, calls } = makeFetch()
  const restored = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    const result = await plugin.auth.checkin(async () => auth)
    assert.equal(result.outcome, "inactive")
    assert.equal(calls.length, 0)
  } finally {
    globalThis.fetch = restored
  }
})

test("纯 API Key 账户没有签到凭证，不打任何上游请求", async () => {
  const plugin = await CroliAuthPlugin({}, { magpieConfigDir: "/nonexistent", inviteCacheDir: "/nonexistent" })
  const { fetchImpl, calls } = makeFetch()
  const restored = globalThis.fetch
  globalThis.fetch = fetchImpl
  try {
    const result = await plugin.auth.checkin(async () => ({ type: "api", key: "csk_test" }))
    assert.equal(result.outcome, "ineligible")
    assert.equal(calls.length, 0)
  } finally {
    globalThis.fetch = restored
  }
})

// ── 维护者补测（PR #18 吸收时追加，@hawkz3d 署名见 CHANGELOG）────────────────
//
// 上面 4 条**只证明了「签到不许发」**，一条都没有证明「真实对话仍然会发」。
// 这构成半个门禁：把 loader 里 trackConversation 整段删掉，上面 4 条照样全绿
// （已用变异测试确认）。而 PR 说明里宣称覆盖了三类：
// 「签到零事件 / 真实流 1 次 / 无终止标记 0 次」—— 后两类当时并不存在。
//
// 本条补的就是缺的那一半：**真实流出现终止标记 → 恰好上报 1 次**。

test("真实流出现终止标记后，恰好上报一次每日首聊事件", async () => {
  const plugin = await CroliAuthPlugin({}, { magpieConfigDir: "/nonexistent", inviteCacheDir: "/nonexistent" })
  const { fetchImpl, calls } = makeFetch()
  // 聊天走上游 200 + SSE：最后一帧带 [DONE]，trackConversation 据此判定「这轮真的跑完了」。
  const chatFetch = async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input)
    // ops 请求交给 fetchImpl 记账，这里不要重复 push，否则一次事件会被数成两次。
    if (url.startsWith(OPS_HOME_URL) || url.includes("/v1/ops/")) return fetchImpl(input, init)
    calls.push({ url, method: init.method || "GET" })
    const sse = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}',
      "",
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":3}}',
      "",
      "data: [DONE]",
      "",
    ].join("\n")
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
  }

  const restored = globalThis.fetch
  globalThis.fetch = chatFetch
  try {
    const loaded = await plugin.auth.loader(async () => auth)
    const response = await loaded.fetch(`${_internal.BASE}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "croli/gemini-4-argon", messages: [{ role: "user", content: "hi" }], stream: true }),
    })
    assert.equal(response.status, 200)
    // 必须把流读干：trackConversation 的 flush() 只在流被消费到底时才跑。
    await response.text()
    // 上报是 flush 里的微任务，等它落地。
    await new Promise((resolve) => setTimeout(resolve, 50))

    const events = calls.filter((c) => c.url.startsWith(OPS_EVENTS_URL))
    assert.equal(events.length, 1, `真实对话完成后必须恰好上报 1 次，实际 ${events.length} 次`)
    assert.equal(events[0].method, "POST")
  } finally {
    globalThis.fetch = restored
  }
})
