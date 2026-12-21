import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test"
import { LoomyAuthPlugin, _internal } from "../index.mjs"
import { loomyVideoBody, asOpenAIVideo, publicHttps } from "../lib/video.mjs"
import { fakeLoomy } from "./fake.mjs"

let fake
let saved
let plugin

beforeAll(() => {
  fake = fakeLoomy()
  process.env.LOOMY_POINTS_BASE_URL = fake.gatewayUrl
  process.env.LOOMY_XFYUN_BASE_URL = fake.accountUrl
  process.env.LOOMY_WEB_BASE_URL = fake.webUrl
})

afterAll(() => {
  fake.account.stop(true)
  fake.gateway.stop(true)
  fake.web.stop(true)
})

beforeEach(async () => {
  fake.state.reset()
  _internal.catalogs.clear()
  _internal.resetInstallDevice()
  saved = {
    type: "oauth",
    access: fake.state.session,
    refresh: "",
    expires: 0,
    signedInAt: Date.parse("2026-12-10T04:00:00Z"),
    accountId: "138****8000",
    uid: "u-1",
    userId: "u-1",
    webSession: fake.state.webCookie,
    source: "sms",
  }
  plugin = await LoomyAuthPlugin({ client: { auth: { set: async ({ body }) => { saved = body } } } })
})

describe("Loomy 2.0 headers & media forwarding", () => {
  test("chat carries Loomy 2.0 client fingerprint, traceparent, TurnId, stable chatid, fresh msgid", async () => {
    const loader = await plugin.auth.loader(async () => saved)
    await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-magpie-session": "conv-abc" },
      body: JSON.stringify({ model: "spark-x", stream: true, messages: [{ role: "user", content: "1" }] }),
    })
    const h1 = { ...fake.state.lastChatHeaders }
    await loader.fetch("http://x/v1/chat/completions", {
      method: "POST",
      headers: { "x-magpie-session": "conv-abc" },
      body: JSON.stringify({ model: "spark-x", stream: true, messages: [{ role: "user", content: "2" }] }),
    })
    const h2 = { ...fake.state.lastChatHeaders }

    expect(h1.client).toBe("loomy-desktop/2.0.0")
    expect(h1.kernel).toBe("pi/1.4.0")
    expect(h1.deviceId).toMatch(/^desktop-[0-9a-f-]{36}$/)
    expect(h1.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    expect(h1.turnId).toBeTruthy()
    expect(h1.chatid).toBe(h2.chatid)
    expect(h1.msgid).not.toBe(h2.msgid)
  })

  test("forwards /images/generations with image_generate purpose", async () => {
    const loader = await plugin.auth.loader(async () => saved)
    const res = await loader.fetch("http://x/v1/images/generations", {
      method: "POST",
      body: JSON.stringify({ model: "hy-image", prompt: "a cat" }),
    })
    expect(res.status).toBe(200)
    const j = await res.json()
    expect(j.data[0].url).toBe("https://cdn.example.com/img.png")
    expect(fake.state.drawCalls[0].purpose).toBe("image_generate")
  })

  test("forwards /videos create, status poll, and mp4 download", async () => {
    const loader = await plugin.auth.loader(async () => saved)
    const created = await loader.fetch("http://x/v1/videos", {
      method: "POST",
      body: JSON.stringify({ model: "seedance-2.0", prompt: "waves", size: "720p", seconds: "5" }),
    })
    expect(created.status).toBe(200)
    const task = await created.json()
    expect(task.id).toBe("video-1")
    expect(task.object).toBe("video")
    expect(task.seconds).toBe("5")

    const polled = await loader.fetch("http://x/v1/videos/video-1", { method: "GET" })
    expect(polled.status).toBe(200)
    expect((await polled.json()).status).toBe("queued")

    const content = await loader.fetch("http://x/v1/videos/video-1/content", { method: "GET" })
    expect(content.status).toBe(200)
    expect(content.headers.get("content-type")).toContain("video/mp4")
    expect(await content.text()).toBe("FAKE_MP4_BYTES")
  })

  test("video validation & SSRF protection", () => {
    expect(loomyVideoBody(JSON.stringify({ model: "seedance-2.0-fast", prompt: "x", size: "1080p" })).status).toBe(400)
    expect(loomyVideoBody(JSON.stringify({ model: "seedance-2.0", prompt: "x", seconds: 3 })).status).toBe(400)
    expect(loomyVideoBody(JSON.stringify({ model: "seedance-2.0", prompt: "x", last_frame: "data:image/png;base64,AA" })).status).toBe(400)
    expect(asOpenAIVideo({ id: "video-1", status: "acceptance_unknown" }).status).toBe("in_progress")
    expect(asOpenAIVideo({ id: "video-1", status: "cancelled" }).status).toBe("failed")
    expect(publicHttps("https://cdn.example.com/a.mp4")).toBe(true)
    expect(publicHttps("http://cdn.example.com/a.mp4")).toBe(false)
    expect(publicHttps("https://127.0.0.1/a.mp4")).toBe(false)
    expect(publicHttps("https://169.254.169.254/latest")).toBe(false)
    expect(publicHttps("https://10.0.0.1/a.mp4")).toBe(false)
  })
})

describe("auth import, web-session-only update, and dedup", () => {
  test("paste accepts single JSON object & names bare tokens uniquely", async () => {
    const paste = plugin.auth.methods.find((m) => m.label.includes("Paste"))
    const f1 = await paste.authorize({ session: fake.state.session })
    const r1 = await f1.callback()
    expect(r1.type).toBe("success")
    expect(r1.accountId).toBe("手动粘贴 ···sess-1")

    const f2 = await paste.authorize({
      session: JSON.stringify({ session: fake.state.session, userId: "u-9", phone: "13900139000", webSession: "loomy_web_session=abc123; Path=/" }),
    })
    const r2 = await f2.callback()
    expect(r2.type).toBe("success")
    expect(r2.accountId).toBe("139****9000")
    expect(r2.uid).toBe("u-9")
    expect(r2.webSession).toBe("abc123")
  })

  test("web-session-only method updates webSession in place without losing gateway session", async () => {
    const webOnly = plugin.auth.methods.find((m) => m.label.includes("Web session only"))
    const f = await webOnly.authorize({ webSession: "loomy_web_session=new-cookie-99" }, { account: saved })
    const r = await f.callback()
    expect(r.type).toBe("success")
    expect(r.access).toBe(saved.access)
    expect(r.accountId).toBe(saved.accountId)
    expect(r.webSession).toBe("new-cookie-99")
  })

  test("auth.import validates sessions and auth.same matches by uid or token", async () => {
    fake.state.extraSessions = ["sess-good-2"]
    const res = await plugin.auth.import(
      JSON.stringify({
        accounts: [
          { session: fake.state.session, userId: "u-1", phone: "13800138000" },
          { session: "sess-good-2", userId: "u-2", label: "second" },
          { session: "dead-session", userId: "u-3", label: "dead" },
        ],
      }),
    )
    expect(res).toHaveLength(3)
    expect(res[0].type).toBe("success")
    expect(res[0].accountId).toBe("138****8000")
    expect(res[1].type).toBe("success")
    expect(res[1].accountId).toBe("second")
    expect(res[2].type).toBe("failed")

    expect(plugin.auth.same({ userId: "u-1", access: "a" }, { uid: "u-1", access: "b" })).toBe(true)
    expect(plugin.auth.same({ access: "tok-1" }, { access: "tok-1" })).toBe(true)
    expect(plugin.auth.same({ userId: "u-1" }, { userId: "u-2" })).toBe(false)
  })
})

describe("models pruning & fellBack", () => {
  test("drops stale static models absent from live catalog while keeping auto and user custom models", async () => {
    const cfg = {}
    plugin.config(cfg)
    const inputModels = { ...cfg.provider.loomy.models, "my-custom": { id: "my-custom", name: "Custom" } }
    const live = await plugin.provider.models({ models: inputModels }, { auth: saved })
    // 静态表里的 MiniMax-M3 不在 fake 实时目录里 → 必须删掉防静默降级 Spark
    expect(live["MiniMax-M3"]).toBeUndefined()
    // auto 与用户自定义保留
    expect(live.auto).toBeDefined()
    expect(live["my-custom"]).toBeDefined()
    expect(live["spark-x"]).toBeDefined()
    expect(live[Symbol.for("magpie.fellBack")]).toBeUndefined()
  })

  test("marks fallback list with Symbol.for('magpie.fellBack') on catalog read failure", async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(JSON.stringify({ code: "900000", desc: "boom" }), { status: 200 })
    try {
      const out = await plugin.provider.models({ models: { keep: { name: "Keep" } } }, { auth: saved })
      expect(out[Symbol.for("magpie.fellBack")]).toBe(true)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
