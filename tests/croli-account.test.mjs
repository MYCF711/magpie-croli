import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { MODEL_SPECS, RELAY_SEARCH } from "../src/croli.mjs"
import {
  CLERK_TOKEN_URL,
  OPS_HOME_URL,
  OPS_CHECKIN_URL,
  OPS_EVENTS_URL,
  INVITE_CODE_URL,
  INVITE_LIST_URL,
  buildInviteUrl,
  ensureInvite,
  checkinToday,
  recordDailyConversation,
  refreshAccount,
  trackConversation,
  desktopSessionOwnedBy,
  isAccountSessionRejected,
  withAccountSessionRecovery,
} from "../src/croli-account.mjs"

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
const fakeJwt = (payload = {}) => [
  Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
  Buffer.from(JSON.stringify(payload)).toString("base64url"),
  "signature",
].join(".")
const jwtSubOf = (token) => {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")).sub
  } catch {
    return ""
  }
}

const account = () => ({ type: "oauth", access: "csk_test", refresh: "refresh_old", uid: "user_test", metadata: { userId: "user_test", croliAccessToken: fakeJwt({ sub: "user_test" }) } })
const tasksHome = (key, status = "in_progress") => ({ enabled: true, programs: [{ tasks: [{
  id: key === "daily-checkin" ? 1 : 2,
  key,
  status,
  eventKey: key === "daily-checkin" ? "checkin" : "agent_turn_completed",
  periodKey: "2026-11-20",
  claimMode: "auto",
  milestones: [{ index: 0, count: 1, credits: key === "daily-checkin" ? 100 : 200, status: status === "claimed" ? "claimed" : "locked" }],
  ...(key === "daily-checkin" ? { streak: { current: 1, longest: 1 } } : {}),
}] }] })

test("邀请 URL 使用官方格式并拒绝坏码", () => {
  assert.equal(buildInviteUrl("ABC_def-123"), "https://www.croli.net/invite/?code=ABC_def-123")
  assert.throws(() => buildInviteUrl("bad code"), /邀请码形状无效/)
})

test("邀请固定 rotate:false，缓存不含 token，第二次走本地缓存", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "croli-invite-test-"))
  const auth = account()
  const calls = []
  try {
    const first = await ensureInvite(auth, {
      cacheDir,
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        if (url === INVITE_CODE_URL) return json({ inviteCode: "Invite123", inviterRewardCredits: 2500, inviteeRewardCredits: 3000 })
        if (url === INVITE_LIST_URL) return json({ items: [], completedCount: 0, totalRewardCredits: 0 })
        throw new Error(`unexpected ${url}`)
      },
    })
    assert.equal(first.url, "https://www.croli.net/invite/?code=Invite123")
    assert.equal(first.fromCache, false)
    assert.equal(calls.length, 2)
    const codeCall = calls.find((call) => call.url === INVITE_CODE_URL)
    assert.deepEqual(JSON.parse(codeCall.init.body), { rotate: false })
    assert.equal(codeCall.init.headers.authorization, `Bearer ${auth.metadata.croliAccessToken}`)
    const second = await ensureInvite(auth, { cacheDir, fetchImpl: async () => { throw new Error("不应联网") } })
    assert.equal(second.fromCache, true)
    assert.equal(calls.length, 2)
    const files = (await readdir(cacheDir)).filter((name) => name.startsWith("croli-invite-") && name !== "croli-invite-accounts.json")
    assert.equal(files.length, 1)
    const stored = await readFile(join(cacheDir, files[0]), "utf8")
    assert.ok(!stored.includes(auth.metadata.croliAccessToken))
    assert.ok(!stored.includes("refresh_old"))
    assert.ok(!stored.includes("csk_test"))
    assert.ok(!stored.includes("accessToken") && !stored.includes("refreshToken"))
  } finally {
    await rm(cacheDir, { recursive: true, force: true })
  }
})

test("签到：已领取时不发 POST，新领取返回 creditsAwarded", async () => {
  const auth = account()
  let calls = 0
  const done = await checkinToday(auth, { fetchImpl: async () => { calls++; return json(tasksHome("daily-checkin", "claimed")) } })
  assert.equal(done.outcome, "done")
  assert.equal(calls, 1)

  const seen = []
  const claimed = await checkinToday(auth, {
    fetchImpl: async (url, init) => {
      seen.push({ url, init })
      if (url === OPS_HOME_URL) return json(tasksHome("daily-checkin"))
      if (url === OPS_CHECKIN_URL) return json({ alreadyCheckedIn: false, creditsAwarded: 100, streak: { current: 1, longest: 1 } })
      throw new Error(`unexpected ${url}`)
    },
  })
  assert.equal(claimed.outcome, "claimed")
  assert.equal(claimed.credit, 100)
  assert.deepEqual(JSON.parse(seen.find((call) => call.url === OPS_CHECKIN_URL).init.body), { taskId: 1 })
})

test("每日首聊按账号与周期幂等上报，且不带 token 到 metadata", async () => {
  const auth = account()
  let homeCalls = 0
  let eventBody
  const result = await recordDailyConversation(auth, "DeepSeek-V4.1-Flash", {
    fetchImpl: async (url, init) => {
      if (url === OPS_HOME_URL) {
        homeCalls++
        return json(tasksHome("daily-first-chat", homeCalls === 1 ? "in_progress" : "claimed"))
      }
      if (url === OPS_EVENTS_URL) {
        eventBody = JSON.parse(init.body)
        return json({ recorded: true })
      }
      throw new Error(`unexpected ${url}`)
    },
  })
  assert.equal(result.status, "claimed")
  assert.equal(result.credit, 200)
  assert.equal(eventBody.eventKey, "agent_turn_completed")
  assert.match(eventBody.eventId, /^magpie-croli-[a-f0-9]{12}-2026-11-20$/)
  assert.deepEqual(eventBody.metadata, { source: "magpie-croli", model: "DeepSeek-V4.1-Flash" })
  assert.ok(!JSON.stringify(eventBody).includes(auth.metadata.croliAccessToken))
  assert.ok(!JSON.stringify(eventBody).includes(auth.refresh))
})

test("SSE 只有完整读完后才上报，字节内容不变", async () => {
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: one\n\n"))
      controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
      controller.close()
    },
  })
  let completed = 0
  const response = trackConversation(new Response(source, { status: 200, headers: { "content-type": "text/event-stream" } }), async () => { completed++ })
  assert.equal(completed, 0)
  assert.equal(await response.text(), "data: one\n\ndata: [DONE]\n\n")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(completed, 1)
})

test("截断 SSE 没有终止标记时不上报每日任务", async () => {
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: partial\n\n"))
      controller.close()
    },
  })
  let completed = 0
  const response = trackConversation(new Response(source, { status: 200, headers: { "content-type": "text/event-stream" } }), async () => { completed++ })
  assert.equal(await response.text(), "data: partial\n\n")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(completed, 0)
})

test("finish_reason:null 与 stop_reason:null 的截断流不上报", async () => {
  for (const marker of ['"finish_reason":null', '"stop_reason":null']) {
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: {${marker}}\n\n`))
        controller.close()
      },
    })
    let completed = 0
    const response = trackConversation(new Response(source, { status: 200, headers: { "content-type": "text/event-stream" } }), async () => { completed++ })
    await response.text()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(completed, 0, marker)
  }
})

test("非流式用 clone 验证 choices，原响应仍可读", async () => {
  let completed = 0
  const response = trackConversation(json({ choices: [{ message: { content: "OK" } }] }), async () => { completed++ })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(completed, 1)
  assert.deepEqual(await response.json(), { choices: [{ message: { content: "OK" } }] })
})

test("Clerk 刷新只发送三项表单并合并新网关 Key 与 metadata", async () => {
  const auth = account()
  const nextJwt = fakeJwt({ sub: "user_test", exp: 2_000_000_000 })
  let form
  const result = await refreshAccount(auth, {
    now: () => 1_700_000_000_000,
    fetchImpl: async (url, init) => {
      if (url === CLERK_TOKEN_URL) {
        form = init.body
        assert.equal(init.headers["content-type"], "application/x-www-form-urlencoded")
        return json({ access_token: nextJwt, refresh_token: "refresh_new", expires_in: 3600, token_type: "Bearer" })
      }
      if (url === RELAY_SEARCH) return json({ resources: [{ url: "https://ds.croli.net/v1", sk: "csk_new", models: MODEL_SPECS.map((spec) => spec.id) }] })
      throw new Error(`unexpected ${url}`)
    },
  })
  const params = new URLSearchParams(form)
  assert.deepEqual([...params.keys()].sort(), ["client_id", "grant_type", "refresh_token"])
  assert.equal(params.get("refresh_token"), "refresh_old")
  assert.equal(params.get("client_secret"), null)
  assert.equal(result.access, "csk_new")
  assert.equal(result.refresh, "refresh_new")
  assert.equal(result.expires, 1_700_003_600_000)
  assert.equal(result.metadata.userId, "user_test")
  assert.equal(result.metadata.croliAccessToken, nextJwt)
})

test("刷新成功后把轮换后的会话写回本机 auth.json，宿主没落盘也能续", async () => {
  const dir = await mkdtemp(join(tmpdir(), "croli-persist-test-"))
  const file = join(dir, "auth.json")
  const now = 1_700_000_000_000
  const nextJwt = fakeJwt({ sub: "user_test", exp: 2_000_000_000 })
  try {
    await writeFile(file, JSON.stringify({
      access_token: fakeJwt({ sub: "user_test" }),
      refresh_token: "refresh_old",
      expires_at: Math.floor(now / 1000) + 7200,
    }))
    await refreshAccount(account(), {
      env: { CROLI_AUTH_FILE: file },
      now: () => now,
      fetchImpl: async (url) => {
        if (url === CLERK_TOKEN_URL) return json({ access_token: nextJwt, refresh_token: "refresh_new", expires_in: 3600 })
        if (url === RELAY_SEARCH) return json({ resources: [{ url: "https://ds.croli.net/v1", sk: "csk_new", models: MODEL_SPECS.map((spec) => spec.id) }] })
        throw new Error(`unexpected ${url}`)
      },
    })
    const saved = JSON.parse(await readFile(file, "utf8"))
    assert.equal(saved.access_token, nextJwt)
    assert.equal(saved.refresh_token, "refresh_new")
    assert.equal(saved.expires_at, Math.floor((now + 3_600_000) / 1000))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("relay 暂时失败时保留旧 csk Key，刷新后的 token 仍然生效", async () => {
  const dir = await mkdtemp(join(tmpdir(), "croli-persist-relay-test-"))
  const file = join(dir, "auth.json")
  const now = 1_700_000_000_000
  const nextJwt = fakeJwt({ sub: "user_test", exp: 2_000_000_000 })
  try {
    await writeFile(file, JSON.stringify({
      access_token: fakeJwt({ sub: "user_test" }),
      refresh_token: "refresh_old",
      expires_at: Math.floor(now / 1000) + 7200,
    }))
    const result = await refreshAccount(account(), {
      env: { CROLI_AUTH_FILE: file },
      now: () => now,
      fetchImpl: async (url) => {
        if (url === CLERK_TOKEN_URL) return json({ access_token: nextJwt, refresh_token: "refresh_new", expires_in: 3600 })
        if (url === RELAY_SEARCH) throw new TypeError("network down")
        throw new Error(`unexpected ${url}`)
      },
    })
    assert.equal(result.access, "csk_test")
    assert.equal(result.refresh, "refresh_new")
    const saved = JSON.parse(await readFile(file, "utf8"))
    assert.equal(saved.refresh_token, "refresh_new")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("官方客户端已先续期时直接用它换 Key，不再消耗 refresh token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "croli-desktop-first-test-"))
  const file = join(dir, "auth.json")
  const now = 1_700_000_000_000
  const desktopJwt = fakeJwt({ sub: "user_test", exp: 1_700_003_600 })
  let clerkCalls = 0
  try {
    await writeFile(file, JSON.stringify({
      access_token: desktopJwt,
      refresh_token: "refresh_desktop_new",
      expires_at: Math.floor(now / 1000) + 3600,
    }))
    const result = await refreshAccount(account(), {
      env: { CROLI_AUTH_FILE: file },
      now: () => now,
      fetchImpl: async (url) => {
        if (url === CLERK_TOKEN_URL) { clerkCalls++; return json({ error: "should not refresh" }, 400) }
        if (url === RELAY_SEARCH) return json({ resources: [{ url: "https://ds.croli.net/v1", sk: "csk_desktop", models: MODEL_SPECS.map((spec) => spec.id) }] })
        throw new Error(`unexpected ${url}`)
      },
    })
    assert.equal(clerkCalls, 0)
    assert.equal(result.access, "csk_desktop")
    assert.equal(result.refresh, "refresh_desktop_new")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("旧 refresh token invalid_grant 时仅用桌面端更新的 token 重试一次", async () => {
  const dir = await mkdtemp(join(tmpdir(), "croli-refresh-test-"))
  const file = join(dir, "auth.json")
  const nextJwt = fakeJwt({ sub: "user_test" })
  const clerkBodies = []
  try {
    await writeFile(file, JSON.stringify({ access_token: fakeJwt({ sub: "user_test" }), refresh_token: "refresh_from_desktop" }))
    const result = await refreshAccount(account(), {
      env: { CROLI_AUTH_FILE: file },
      fetchImpl: async (url, init) => {
        if (url === CLERK_TOKEN_URL) {
          clerkBodies.push(init.body)
          if (clerkBodies.length === 1) return json({ error: "invalid_grant" }, 400)
          return json({ access_token: nextJwt, refresh_token: "refresh_rotated", expires_in: 3600 })
        }
        if (url === RELAY_SEARCH) return json({ resources: [{ url: "https://ds.croli.net/v1", sk: "csk_retry", models: MODEL_SPECS.map((spec) => spec.id) }] })
        throw new Error(`unexpected ${url}`)
      },
    })
    assert.equal(clerkBodies.length, 2)
    assert.match(clerkBodies[0], /refresh_old/)
    assert.match(clerkBodies[1], /refresh_from_desktop/)
    assert.equal(result.refresh, "refresh_rotated")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("桌面端是 B 账号时拒绝把 B 的凭证合并进 A", async () => {
  const dir = await mkdtemp(join(tmpdir(), "croli-refresh-ab-test-"))
  const file = join(dir, "auth.json")
  let clerkCalls = 0
  let relayCalls = 0
  try {
    await writeFile(file, JSON.stringify({ access_token: fakeJwt({ sub: "user_B" }), refresh_token: "refresh_B" }))
    await assert.rejects(
      () => refreshAccount(account(), {
        env: { CROLI_AUTH_FILE: file },
        fetchImpl: async (url) => {
          if (url === CLERK_TOKEN_URL) {
            clerkCalls++
            return json({ error: "invalid_grant" }, 400)
          }
          if (url === RELAY_SEARCH) relayCalls++
          throw new Error(`unexpected ${url}`)
        },
      }),
      (error) => error.status === 409 && /不一致/.test(error.message),
    )
    assert.equal(clerkCalls, 1)
    assert.equal(relayCalls, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("无 refresh 且桌面是 B 时保持原样不续期，不抛错、不发请求", async () => {
  const dir = await mkdtemp(join(tmpdir(), "croli-no-refresh-ab-test-"))
  const file = join(dir, "auth.json")
  let networkCalls = 0
  try {
    await writeFile(file, JSON.stringify({ access_token: fakeJwt({ sub: "user_B" }), refresh_token: "refresh_B" }))
    const auth = account()
    delete auth.refresh
    // 「没有续期材料」不等于「登录失效」：模型调用走的是它自己的网关 Key，仍然可用。
    // 抛错会让宿主每 30 秒重试一次，老账号被反复判失败（#13 / #5）。
    const result = await refreshAccount(auth, {
      env: { CROLI_AUTH_FILE: file },
      fetchImpl: async () => { networkCalls++; throw new Error("不应发出网络请求") },
    })
    assert.equal(result, undefined, "必须返回 undefined（保持原样），不抛错")
    assert.equal(networkCalls, 0, "不得发出任何网络请求")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("Clerk 返回不同 sub 时在 relay 前拒绝合并", async () => {
  let relayCalls = 0
  await assert.rejects(
    () => refreshAccount(account(), {
      fetchImpl: async (url) => {
        if (url === CLERK_TOKEN_URL) return json({ access_token: fakeJwt({ sub: "user_B" }), refresh_token: "refresh_new", expires_in: 3600 })
        if (url === RELAY_SEARCH) relayCalls++
        throw new Error(`unexpected ${url}`)
      },
    }),
    (error) => error.status === 409 && /续期返回账号/.test(error.message),
  )
  assert.equal(relayCalls, 0)
})

test("被污染的邀请缓存按白名单读取并重建官方 URL", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "croli-invite-poison-test-"))
  try {
    const auth = account()
    const first = await ensureInvite(auth, {
      cacheDir,
      fetchImpl: async (url) => url === INVITE_CODE_URL
        ? json({ inviteCode: "SafeCode123", inviterRewardCredits: 2500, inviteeRewardCredits: 3000 })
        : json({ completedCount: 0, totalRewardCredits: 0 }),
    })
    assert.equal(first.code, "SafeCode123")
    const [file] = (await readdir(cacheDir)).filter((name) => name.startsWith("croli-invite-") && name !== "croli-invite-accounts.json")
    const poisoned = {
      ...JSON.parse(await readFile(join(cacheDir, file), "utf8")),
      accessToken: "leaked_access",
      refreshToken: "leaked_refresh",
      url: "https://attacker.invalid/?token=leaked_access",
      updatedAt: Date.now(),
    }
    await writeFile(join(cacheDir, file), JSON.stringify(poisoned))
    const result = await ensureInvite(auth, { cacheDir, fetchImpl: async () => { throw new Error("不应联网") } })
    assert.equal(result.url, "https://www.croli.net/invite/?code=SafeCode123")
    assert.equal(result.accessToken, undefined)
    assert.equal(result.refreshToken, undefined)
    assert.ok(!JSON.stringify(result).includes("leaked_"))
  } finally {
    await rm(cacheDir, { recursive: true, force: true })
  }
})

// ── 多账号：#13 / #5 的两条回归 ──────────────────────────────────────
//
// 官方客户端全机只有一份 auth.json。登录第二个账号后它属于新账号，
// 老账号在它身上既不能读也不能写 —— 旧实现因此让老账号每次续期都抛 409，
// 而宿主的回退是「30 秒后重试」，于是老账号被反复判失败，卡片上就是
// 「积分暂不可用」。模型调用走的是它自己的网关 Key，本该一直可用。

test("桌面登录文件属于别的账号时，desktopSessionOwnedBy 判为 false", async () => {
  const dir = await mkdtemp(join(tmpdir(), "croli-desktop-owner-test-"))
  const file = join(dir, "auth.json")
  try {
    await writeFile(file, JSON.stringify({ access_token: fakeJwt({ sub: "user_B" }), refresh_token: "refresh_B" }))
    assert.equal(await desktopSessionOwnedBy(account(), { env: { CROLI_AUTH_FILE: file } }), false, "A 的账号不能认领 B 的文件")
    assert.equal(
      await desktopSessionOwnedBy({ ...account(), metadata: { userId: "user_B" } }, { env: { CROLI_AUTH_FILE: file } }),
      true,
      "同一账号可以认领",
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("两个账号并存时，没有 refresh 的那个保持原样而不影响另一个", async () => {
  const dir = await mkdtemp(join(tmpdir(), "croli-multi-account-test-"))
  const file = join(dir, "auth.json")
  try {
    // 客户端现在登录的是 B；A 只剩网关 Key + 账户 JWT，没有 refresh token。
    const jwtB = fakeJwt({ sub: "user_B", exp: 2_000_000_000 })
    await writeFile(file, JSON.stringify({ access_token: jwtB, refresh_token: "refresh_B", expires_at: 2_000_000_000 }))

    const authA = { type: "oauth", access: "csk_A", metadata: { userId: "user_A", croliAccessToken: fakeJwt({ sub: "user_A" }) } }
    let calls = 0
    const forA = await refreshAccount(authA, {
      env: { CROLI_AUTH_FILE: file },
      fetchImpl: async () => { calls++; throw new Error("不应发出网络请求") },
    })
    assert.equal(forA, undefined, "A 保持原样、不抛错")
    assert.equal(calls, 0, "A 不得读别人的文件去换 Key")

    // B 自己续期时照常工作，不受 A 的影响：A 与 B 互不串。
    const nextJwt = fakeJwt({ sub: "user_B", exp: 2_100_000_000 })
    const forB = await refreshAccount(
      { type: "oauth", access: "csk_B", refresh: "refresh_B", metadata: { userId: "user_B", croliAccessToken: jwtB } },
      {
        env: { CROLI_AUTH_FILE: file },
        fetchImpl: async (url) => {
          if (url === CLERK_TOKEN_URL) return json({ access_token: nextJwt, refresh_token: "refresh_B2", expires_in: 3600 })
          if (url === RELAY_SEARCH) return json({ resources: [{ url: "https://ds.croli.net/v1", sk: "csk_B2", models: MODEL_SPECS.map((spec) => spec.id) }] })
          throw new Error(`unexpected ${url}`)
        },
      },
    )
    assert.equal(forB.access, "csk_B2")
    assert.equal(forB.metadata.userId, "user_B")
    // 写回的仍是 B 自己，没有把 A 的东西写进去。
    const saved = JSON.parse(await readFile(file, "utf8"))
    assert.equal(jwtSubOf(saved.access_token), "user_B")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("账号接口 401 unauthenticated 被识别为会话被拒，不当成网关 Key 失效", () => {
  assert.equal(isAccountSessionRejected({ status: 401, vendorCode: "unauthenticated" }), true)
  assert.equal(isAccountSessionRejected({ status: 401, code: "unauthenticated" }), true)
  // 网络错误 / 5xx / 其它 401 shape 都不认 —— 不能把抖动标成登录失效。
  assert.equal(isAccountSessionRejected({ status: 503, code: "unauthenticated" }), false)
  assert.equal(isAccountSessionRejected({ status: 401, code: "other" }), false)
  assert.equal(isAccountSessionRejected(null), false)
})

// ── #5 的自愈路径：账户接口 401 → 按账号续期一次 → 只重试一次 ──────────
test("账户接口 401 时续期一次并重试，成功即恢复", async () => {
  const auth = { type: "oauth", access: "csk_A", refresh: "refresh_A", metadata: { userId: "user_A", croliAccessToken: fakeJwt({ sub: "user_A" }) } }
  const nextJwt = fakeJwt({ sub: "user_A" })
  const seen = []
  const result = await withAccountSessionRecovery(
    auth,
    async (current) => {
      seen.push(current.metadata.croliAccessToken)
      if (seen.length === 1) throw Object.assign(new Error("unauthenticated"), { status: 401, vendorCode: "unauthenticated" })
      return "credits-ok"
    },
    { renew: async () => ({ access: "csk_A2", metadata: { croliAccessToken: nextJwt } }) },
  )
  assert.equal(result.value, "credits-ok")
  assert.equal(seen.length, 2, "只重试一次")
  assert.equal(seen[1], nextJwt, "重试用续期后的新 JWT")
  assert.equal(result.auth.access, "csk_A2", "返回更新过的 auth")
})

test("续期后仍 401 就如实抛出，不再第二次重试", async () => {
  let attempts = 0
  let renewals = 0
  await assert.rejects(
    () => withAccountSessionRecovery(
      { type: "oauth", access: "csk_A", refresh: "r", metadata: { userId: "user_A" } },
      async () => {
        attempts++
        throw Object.assign(new Error("unauthenticated"), { status: 401, vendorCode: "unauthenticated" })
      },
      { renew: async () => { renewals++; return { access: "csk_A2" } } },
    ),
    (error) => error.status === 401,
  )
  assert.equal(attempts, 2)
  assert.equal(renewals, 1, "续期也只做一次")
})

test("网络错误 / 5xx 不触发续期，也不被标成登录失效", async () => {
  for (const failure of [{ status: 503, code: "upstream_unavailable" }, { status: 401, code: "other" }]) {
    let renewals = 0
    await assert.rejects(
      () => withAccountSessionRecovery(
        { type: "oauth", access: "csk_A", metadata: { userId: "user_A" } },
        async () => { throw Object.assign(new Error("boom"), failure) },
        { renew: async () => { renewals++; return { access: "x" } } },
      ),
      (error) => error.message === "boom",
    )
    assert.equal(renewals, 0, `不该为 ${JSON.stringify(failure)} 续期`)
  }
})

test("没有续期函数时保持原样抛出，不静默吞错", async () => {
  await assert.rejects(
    () => withAccountSessionRecovery(
      { type: "oauth", access: "csk_A", metadata: { userId: "user_A" } },
      async () => { throw Object.assign(new Error("unauthenticated"), { status: 401, vendorCode: "unauthenticated" }) },
      {},
    ),
    (error) => error.status === 401,
  )
})

// 三态返回：false（是别人的）与 null（判断不了）必须分开 ——
// 前者是「本机客户端换号了」，后者是「没文件/读失败」，对用户是两句话。
test("桌面归属三态：自己的 true、别人的 false、判断不了 null", async () => {
  const dir = await mkdtemp(join(tmpdir(), "croli-owner-tristate-"))
  try {
    const fileB = join(dir, "b.json")
    await writeFile(fileB, JSON.stringify({ access_token: fakeJwt({ sub: "user_B" }) }))
    assert.equal(await desktopSessionOwnedBy(account(), { env: { CROLI_AUTH_FILE: fileB } }), false, "别人的文件 → false")

    const mine = join(dir, "mine.json")
    await writeFile(mine, JSON.stringify({ access_token: fakeJwt({ sub: "user_test" }) }))
    assert.equal(await desktopSessionOwnedBy(account(), { env: { CROLI_AUTH_FILE: mine } }), true, "自己的文件 → true")

    // 没有文件 / 读不到 → null，不能当成「别人的」
    assert.equal(
      await desktopSessionOwnedBy(account(), { env: { CROLI_AUTH_FILE: join(dir, "missing.json") } }),
      null,
      "读不到 → null",
    )
    // 账号自己没有 uid → 无法判断 → null
    assert.equal(
      await desktopSessionOwnedBy({ type: "oauth", access: "csk_x", metadata: {} }, { env: { CROLI_AUTH_FILE: mine } }),
      null,
      "账号缺 uid → null",
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
