// 设备签名的语义测试：不依赖本机凭据，CI（Linux）也能跑。
import test from "node:test"
import assert from "node:assert/strict"
import { createHash, generateKeyPairSync, verify } from "node:crypto"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  deviceIdOf,
  deviceSignHeaders,
  loadDeviceIdentity,
  resetDeviceIdentityCache,
} from "../src/device-sign.mjs"
import { isLoginBroken } from "../src/http.mjs"

const sha256hex = (data) => createHash("sha256").update(data).digest("hex")

function makeIdentity() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  return { key: privateKey, publicKey, deviceId: deviceIdOf(publicKey) }
}

test("device_id 是未压缩公钥（0x04‖X‖Y）的 sha256 hex", () => {
  const identity = makeIdentity()
  const jwk = identity.publicKey.export({ format: "jwk" })
  const raw = Buffer.concat([
    Buffer.from("04", "hex"),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url"),
  ])
  assert.equal(identity.deviceId, sha256hex(raw))
  assert.match(identity.deviceId, /^[0-9a-f]{64}$/)
})

test("签名串是六行 canonical：方法/path/时间戳/nonce/body 摘要/csk 摘要", () => {
  const identity = makeIdentity()
  const fixedNow = 1_700_000_000_000
  const fixedNonce = "0123456789abcdef0123456789abcdef"
  const body = JSON.stringify({ model: "m", messages: [] })
  const headers = deviceSignHeaders({
    sk: "csk_test",
    method: "post",
    url: "https://ds.croli.net/v1/chat/completions?ignored=1",
    body,
    identity,
    now: () => fixedNow,
    nonce: () => fixedNonce,
  })

  const canonical = [
    "POST",
    "/v1/chat/completions",
    "1700000000",
    fixedNonce,
    sha256hex(Buffer.from(body, "utf8")),
    sha256hex(Buffer.from("csk_test", "utf8")),
  ].join("\n")

  assert.equal(headers["x-croli-device-id"], identity.deviceId)
  assert.equal(headers["x-croli-timestamp"], "1700000000")
  assert.equal(headers["x-croli-nonce"], fixedNonce)
  assert.equal(
    verify("sha256", Buffer.from(canonical, "utf8"), identity.publicKey, Buffer.from(headers["x-croli-signature"], "base64url")),
    true,
    "签名必须能被对应公钥验证通过",
  )
})

test("GET 请求把 body 当空字节签", () => {
  const identity = makeIdentity()
  const headers = deviceSignHeaders({
    sk: "csk_test",
    method: "get",
    url: "https://ds.croli.net/v1/models",
    identity,
    now: () => 1_700_000_000_000,
    nonce: () => "0123456789abcdef0123456789abcdef",
  })
  const canonical = [
    "GET",
    "/v1/models",
    "1700000000",
    "0123456789abcdef0123456789abcdef",
    sha256hex(Buffer.alloc(0)),
    sha256hex(Buffer.from("csk_test", "utf8")),
  ].join("\n")
  assert.equal(
    verify("sha256", Buffer.from(canonical, "utf8"), identity.publicKey, Buffer.from(headers["x-croli-signature"], "base64url")),
    true,
  )
})

test("没有凭据时抛出可读错误，不伪造签名", () => {
  assert.throws(
    () => deviceSignHeaders({ sk: "csk_test", method: "GET", url: "https://ds.croli.net/v1/models", identity: null }),
    /设备凭据/,
  )
})

test("缺少网关 Key 时抛错", () => {
  const identity = makeIdentity()
  assert.throws(
    () => deviceSignHeaders({ sk: "", method: "GET", url: "https://ds.croli.net/v1/models", identity }),
    /网关 Key/,
  )
})
test("设备身份只在进程内缓存，不往磁盘写私钥", () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")
  const home = mkdtempSync(join(tmpdir(), "croli-device-"))
  try {
    resetDeviceIdentityCache()
    // platform 必须显式注入：这条用例验的是「读到私钥之后怎么用」，
    // 而读凭据本身是 Windows 专有 —— 不注入的话 Linux runner 会直接返回 null。
    const identity = loadDeviceIdentity({
      exec: () => pkcs8,
      platform: "win32",
      env: { ...process.env, USERPROFILE: home, HOME: home, CROLI_DEVICE_KEY_DISABLE: "0" },
    })
    assert.equal(identity.deviceId, deviceIdOf(identity.publicKey))
    // 用户目录必须仍然是空的：私钥不能以任何形式落盘。
    assert.deepEqual(readdirSync(home), [])
    // 第二次调用命中进程内缓存，不再握手。
    let calls = 0
    loadDeviceIdentity({ exec: () => { calls += 1; return pkcs8 }, platform: "win32", env: { ...process.env, CROLI_DEVICE_KEY_DISABLE: "0" } })
    assert.equal(calls, 0)
  } finally {
    resetDeviceIdentityCache()
    rmSync(home, { recursive: true, force: true })
  }
})

test("非 Windows 平台不尝试读凭据，返回 null 而不是抛错", () => {
  resetDeviceIdentityCache()
  const identity = loadDeviceIdentity({
    exec: () => { throw new Error("非 Windows 不应该执行 PowerShell") },
    platform: "linux",
    env: { ...process.env, CROLI_DEVICE_KEY_DISABLE: "0" },
  })
  assert.equal(identity, null)
})

// ── 凭据存在但不是合法 PKCS#8（损坏 / 被截断 / 别的程序占了同名凭据）──────
//
// 修前：`createPrivateKey` 的 OpenSSL 异常直接冒到用户面前，工具输出第一行是
// `ERR_OSSL_ASN1_NOT_ENOUGH_DATA`（或 `ERR_OSSL_ASN1_TOO_LONG`），用户无从下手。
// 修后：单独一类 `device_key_corrupt`，message 指导动作，原始 OpenSSL 码退到 `cause`。

/** 一段能被 `readCredentialFromWindows` 接受、但解不成 PKCS#8 的 base64。 */
const CORRUPT_PKCS8 = "MIGHAgEAMBMG"

function loadWithCredential(value) {
  resetDeviceIdentityCache()
  return loadDeviceIdentity({
    exec: () => value,
    platform: "win32",
    env: { ...process.env, CROLI_DEVICE_KEY_DISABLE: "0" },
  })
}

test("凭据存在但不是合法 PKCS#8 时，报可读文案而不是 OpenSSL 原始码", () => {
  assert.throws(
    () => loadWithCredential(CORRUPT_PKCS8),
    (error) => {
      // 用户可见的第一行不能是 OpenSSL 码。
      assert.doesNotMatch(error.message, /ERR_OSSL_ASN1_NOT_ENOUGH_DATA/)
      assert.doesNotMatch(error.message, /ERR_OSSL_ASN1_TOO_LONG/)
      assert.doesNotMatch(error.message, /asn1 encoding routines/)
      // 稳定的 code，供上层按词分支；不能和「没有凭据」混成同一类。
      assert.equal(error.code, "device_key_corrupt")
      // 指导动作：说清去哪儿重来、以及「不是账号失效」。
      assert.match(error.message, /设备凭据/)
      assert.match(error.message, /无法解析|损坏/)
      assert.match(error.message, /Croli/)
      // 排查用的原始错误必须还在，只是不占第一行。
      assert.ok(error.cause, "原始 OpenSSL 错误要保留在 cause 里")
      assert.match(String(error.cause?.code ?? error.cause?.message), /ERR_OSSL_/)
      return true
    },
  )
})

test("损坏的凭据不能被缓存成「已读取」，也不能在多次调用间泄漏成别的状态", () => {
  // 第一次：损坏 -> 抛 device_key_corrupt
  assert.throws(() => loadWithCredential(CORRUPT_PKCS8), (error) => error.code === "device_key_corrupt")
  // 凭据修好之后（用户重开客户端重新注册）下一次调用必须能正常读，说明坏结果没被 memo 住。
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")
  const identity = loadWithCredential(pkcs8)
  assert.equal(identity.deviceId, deviceIdOf(identity.publicKey))
  resetDeviceIdentityCache()
})

test("损坏凭据与「没有凭据」是两类错误，上层能分开处理", () => {
  // 「没有凭据」走可读的 croli_device_credential_missing（400，去装/登录客户端）；
  // 「有但坏了」必须是另一个 code，否则上层没法给出不同的下一步指导。
  const missing = (() => {
    try {
      deviceSignHeaders({ sk: "csk_test", method: "GET", url: "https://ds.croli.net/v1/models", identity: null })
    } catch (error) {
      return error
    }
  })()
  const corrupt = (() => {
    try {
      loadWithCredential(CORRUPT_PKCS8)
    } catch (error) {
      return error
    } finally {
      resetDeviceIdentityCache()
    }
  })()

  assert.equal(missing.code, "croli_device_credential_missing")
  assert.equal(corrupt.code, "device_key_corrupt")
  assert.notEqual(corrupt.code, missing.code)
  // 两条文案都指向「本机客户端」，都不该被读成登录失效。
  assert.equal(isLoginBroken(400, missing.message), false)
  assert.equal(isLoginBroken(400, corrupt.message), false)
})


