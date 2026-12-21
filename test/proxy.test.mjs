import { test, expect } from "bun:test"
import { statusFor, errorResponse, makeFetch } from "../lib/proxy.mjs"

const sse = (lines) => new Response(
  new ReadableStream({
    start(c) {
      for (const l of lines) c.enqueue(new TextEncoder().encode(l))
      c.close()
    },
  }),
  { status: 200, headers: { "content-type": "text/event-stream" } },
)
const okStream = () => sse([
  'data: {"id":"c","model":"m","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n',
  "data: [DONE]\n\n",
])

const auth = () => ({ type: "oauth", access: "sess", accountId: "138****8000" })
const base = (over = {}) => ({
  getAuth: async () => auth(),
  sessionOf: (a) => a?.access ?? "",
  profileOf: () => undefined,
  call: async () => okStream(),
  ...over,
})

// 业务码 → 状态。这个映射决定 magpie 怎么处置账号，必须按语义来。
test("statusFor maps the upstream's business codes by meaning", () => {
  // 登录失效：两处上游都回 HTTP 200 + 这两个码
  expect(statusFor("100002", "登录已失效，请重新登录")).toBe(401)
  expect(statusFor("020002", "sign-in gone")).toBe(401)
  // 缺 token（实测无 token 访问）
  expect(statusFor("100002", "缺少 token")).toBe(401)
  // 额度用完：等一会儿不会好，不能退回 400
  expect(statusFor("40201", "免费额度已用完")).toBe(402)
  expect(statusFor("40200", "额度不足")).toBe(402)
  // 模型维度的拒绝
  expect(statusFor("40300", "不支持的模型")).toBe(403)
  expect(statusFor("40301", "模型不可见")).toBe(403)
  // 限流
  expect(statusFor("42900", "请求过于频繁")).toBe(429)
  // 没见过的 code 但文案在说额度用完 / 限流
  expect(statusFor("99999", "额度已用完，请升级套餐")).toBe(402)
  expect(statusFor("99999", "请求过于频繁，请稍后再试")).toBe(429)
  // 上游自己的故障（实测积分接口抖动时回 900000 / 系统内部错误）：是 502，
  // 不是「请求写错了」的 400
  expect(statusFor("900000", "系统内部错误")).toBe(502)
  expect(statusFor("99999", "internal server error")).toBe(502)
  // 其余：请求本身有问题
  expect(statusFor("12345", "whatever")).toBe(400)
  expect(statusFor("", "")).toBe(400)
})

test("a 401 carries the lapse mark, others do not", async () => {
  const r401 = errorResponse(401, "no")
  expect(r401.headers.get("X-Magpie-Sign-In")).toBe("expired")
  expect((await r401.json()).error.type).toBe("authentication_error")
  const r402 = errorResponse(402, "quota", "40201")
  expect(r402.headers.get("X-Magpie-Sign-In")).toBeNull()
  const body = await r402.json()
  expect(body.error.type).toBe("insufficient_quota")
  expect(body.error.code).toBe(40201)
  const r429 = errorResponse(429, "slow")
  expect((await r429.json()).error.type).toBe("rate_limit_error")
})

test("a streaming answer passes through exactly as it came", async () => {
  let seen = null
  const f = makeFetch(base({
    call: async (url, init) => {
      seen = { url, init }
      return okStream()
    },
  }))
  const res = await f("https://gateway/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "spark-x", stream: true, messages: [{ role: "user", content: "hi" }] }),
  })
  expect(res.status).toBe(200)
  expect(res.headers.get("X-Magpie-Sign-In")).toBe("kept")
  const text = await res.text()
  expect(text).toContain('"content":"hi"')
  expect(text).toContain("data: [DONE]")
  // 上游拿到的头：双凭据 + charset=utf-8
  expect(seen.init.headers.token).toBe("sess")
  expect(seen.init.headers.authorization).toBe("Bearer sess")
  expect(seen.init.headers["content-type"]).toBe("application/json;charset=utf-8")
  expect(seen.url).toMatch(/\/api\/v1\/chat\/completions$/)
})

test("a non-streaming caller gets one assembled completion", async () => {
  const f = makeFetch(base({
    call: async () => sse([
      'data: {"id":"c","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"你"}}]}\n\n',
      'data: {"id":"c","model":"m","choices":[{"index":0,"delta":{"content":"好"},"finish_reason":"stop"}],"usage":{"total_tokens":5}}\n\n',
      "data: [DONE]\n\n",
    ]),
  }))
  const res = await f("https://gateway/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "m", stream: false, messages: [] }),
  })
  expect(res.status).toBe(200)
  const body = await res.json()
  expect(body.object).toBe("chat.completion")
  expect(body.choices[0].message.content).toBe("你好")
  expect(body.choices[0].finish_reason).toBe("stop")
  expect(body.usage.total_tokens).toBe(5)
})

// 上游最要命的一点：登录失效不是 401，而是 200 里带 business code。
test("a lapsed sign-in inside a 200 becomes a real 401", async () => {
  const f = makeFetch(base({
    call: async () => new Response(JSON.stringify({ code: "100002", desc: "登录已失效，请重新登录", data: {} }), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
    }),
  }))
  const res = await f("https://gateway/v1/chat/completions", { body: '{"model":"m","stream":true,"messages":[]}' })
  expect(res.status).toBe(401)
  expect(res.headers.get("X-Magpie-Sign-In")).toBe("expired")
  expect((await res.json()).error.message).toContain("登录已失效")
})

test("a business error on the first SSE frame becomes its status", async () => {
  const f = makeFetch(base({
    call: async () => sse([`data: ${JSON.stringify({ code: "40201", desc: "免费额度已用完" })}\n\n`]),
  }))
  const res = await f("https://gateway/v1/chat/completions", { body: '{"model":"m","stream":true,"messages":[]}' })
  expect(res.status).toBe(402)
  expect((await res.json()).error.message).toContain("额度已用完")
})

test("a quota business code in a 200 JSON is a 402", async () => {
  const f = makeFetch(base({
    call: async () => new Response(JSON.stringify({ code: "40201", desc: "免费额度已用完，请升级套餐" }), {
      status: 200, headers: { "content-type": "application/json" },
    }),
  }))
  const res = await f("https://gateway/v1/chat/completions", { body: '{"model":"m","stream":false,"messages":[]}' })
  expect(res.status).toBe(402)
  expect((await res.json()).error.type).toBe("insufficient_quota")
})

test("an ordinary JSON completion passes straight through", async () => {
  const payload = { id: "c1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "你好" } }] }
  const f = makeFetch(base({
    call: async () => new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } }),
  }))
  const res = await f("https://gateway/v1/chat/completions", { body: '{"model":"m","stream":false,"messages":[]}' })
  expect(res.status).toBe(200)
  expect((await res.json()).id).toBe("c1")
})

test("a network failure is a 502, not a thrown error", async () => {
  const f = makeFetch(base({ call: async () => { throw new Error("ECONNREFUSED") } }))
  const res = await f("https://gateway/v1/chat/completions", { body: '{"model":"m","messages":[]}' })
  expect(res.status).toBe(502)
  expect((await res.json()).error.message).toContain("ECONNREFUSED")
})

// getAuth 自己抛错时不能把异常抛给 magpie（那只会记一条没有上下文的失败）
test("a getAuth that throws becomes 401", async () => {
  const f = makeFetch(base({ getAuth: async () => { throw new Error("auth store unavailable") } }))
  const res = await f("https://gateway/v1/chat/completions", { body: "{}" })
  expect(res.status).toBe(401)
  expect(res.headers.get("X-Magpie-Sign-In")).toBe("expired")
  expect((await res.json()).error.message).toContain("auth store unavailable")
})

test("not signed in is a 401 without calling upstream", async () => {
  let called = false
  const f = makeFetch(base({
    getAuth: async () => undefined,
    call: async () => { called = true; return okStream() },
  }))
  const res = await f("https://gateway/v1/chat/completions", { body: '{"model":"m","messages":[]}' })
  expect(res.status).toBe(401)
  expect(called).toBe(false)
})

// 解析失败不能兜成 {} 发上去：那会把坏请求变成上游的「模型没填」
test("an unparseable body is answered 400 before it reaches the upstream", async () => {
  let called = false
  const f = makeFetch(base({ call: async () => { called = true; return okStream() } }))
  for (const body of ["not json", "", "{", '{"a":']) {
    const res = await f("https://gateway/v1/chat/completions", { body })
    expect(res.status).toBe(400)
  }
  expect(called).toBe(false)
})

test("a non-object JSON body is answered 400", async () => {
  const f = makeFetch(base())
  for (const body of ["null", "true", "123", '"str"', "[]"]) {
    const res = await f("https://gateway/v1/chat/completions", { body })
    expect(res.status).toBe(400)
    expect((await res.json()).error.message).toContain("JSON 对象")
  }
})

// 宿主把 body 以字节交进来时也要能读
test("a body handed over as bytes is still read", async () => {
  let seen = null
  const f = makeFetch(base({
    call: async (_u, init) => { seen = JSON.parse(init.body); return okStream() },
  }))
  const res = await f("https://gateway/v1/chat/completions", {
    body: new TextEncoder().encode(JSON.stringify({ model: "m", messages: [] })),
  })
  expect(res.status).toBe(200)
  expect(seen.model).toBe("m")
})

test("the body reaches the upstream folded and image-adapted", async () => {
  let seen = null
  const f = makeFetch(base({
    profileOf: () => (model) => ({ reasoning: true, tagImages: /deepseek/i.test(model) }),
    call: async (_u, init) => { seen = JSON.parse(init.body); return okStream() },
  }))
  await f("https://gateway/v1/chat/completions", {
    body: JSON.stringify({
      model: "deepseek-v4-flash",
      stream: true,
      reasoning_effort: "max",
      messages: [{ role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: "data:image/png;base64,QQ" } }] }],
    }),
  })
  expect(seen.reasoning_effort).toBe("xhigh")
  expect(seen.messages[0].content).toHaveLength(1)
  expect(seen.messages[0].content[0].text).toContain("<image_base64>")
})

test("a profile lookup that throws does not sink the request", async () => {
  let seen = null
  const f = makeFetch(base({
    profileOf: () => { throw new Error("boom") },
    call: async (_u, init) => { seen = JSON.parse(init.body); return okStream() },
  }))
  const res = await f("https://gateway/v1/chat/completions", { body: '{"model":"m","messages":[]}' })
  expect(res.status).toBe(200)
  expect(seen.model).toBe("m")
})

// HTTP 401/403 只有带着 100002/020002 业务码才算登录失效；
// 不带的（代理/防火墙拦下或非认证 403）转 502 且带 X-Magpie-Sign-In: kept，绝不把健康账号标失效。
test("a real HTTP 401 with auth code lapses the account, a bare 401/403 from proxy keeps sign-in", async () => {
  const f401 = makeFetch(base({ call: async () => new Response('{"code":"100002","desc":"登录已失效，请重新登录"}', { status: 401 }) }))
  const r401 = await f401("https://gateway/v1/chat/completions", { body: '{"model":"m","messages":[]}' })
  expect(r401.status).toBe(401)
  expect(r401.headers.get("X-Magpie-Sign-In")).toBe("expired")

  const fProxy401 = makeFetch(base({ call: async () => new Response("Proxy auth required", { status: 401 }) }))
  const rProxy401 = await fProxy401("https://gateway/v1/chat/completions", { body: '{"model":"m","messages":[]}' })
  expect(rProxy401.status).toBe(502)
  expect(rProxy401.headers.get("X-Magpie-Sign-In")).toBe("kept")

  const f403 = makeFetch(base({ call: async () => new Response(JSON.stringify({ error: { message: "不支持的模型", code: 40300 } }), { status: 403 }) }))
  const r403 = await f403("https://gateway/v1/chat/completions", { body: '{"model":"m","messages":[]}' })
  expect(r403.status).toBe(502)
  expect(r403.headers.get("X-Magpie-Sign-In")).toBe("kept")
  expect((await r403.json()).error.message).toContain("不支持的模型")
})

test("3 MiB body cap 400 becomes 413 request_too_large, and 内容太长 is reworded", async () => {
  const huge = "a".repeat(3 * 1024 * 1024)
  const fCap = makeFetch(base({
    call: async () => new Response(JSON.stringify({ error: { message: "请求有误，请重试；若多次出现请更新应用版本" } }), { status: 400 }),
  }))
  const rCap = await fCap("https://gateway/v1/chat/completions", {
    body: JSON.stringify({ model: "m", messages: [{ role: "user", content: huge }] }),
  })
  expect(rCap.status).toBe(413)
  expect((await rCap.json()).error.type).toBe("request_too_large")

  const fLong = makeFetch(base({
    call: async () => new Response(JSON.stringify({ error: { message: "内容太长了，请精简输入" } }), { status: 400 }),
  }))
  const rLong = await fLong("https://gateway/v1/chat/completions", {
    body: '{"model":"m","messages":[]}',
  })
  expect(rLong.status).toBe(400)
  expect(await rLong.text()).toContain("上下文超出长度限制")
})

test("a real 401 from upstream is passed on with the lapse mark", async () => {
  const f = makeFetch(base({
    call: async () => new Response('{"code":"100002","desc":"登录已失效，请重新登录"}', { status: 401 }),
  }))
  const res = await f("https://gateway/v1/chat/completions", { body: '{"model":"m","messages":[]}' })
  expect(res.status).toBe(401)
  expect(res.headers.get("X-Magpie-Sign-In")).toBe("expired")
})

// 回归：首条就是错误时，上游响应体已经被 peekFirst 锁住；不取消它，连接要
// 等 GC 才还回去。取消要通过 peekFirst 交回的 rest 流（原流已被锁）。
test("a first-frame error cancels the upstream body instead of abandoning it", async () => {
  let cancelled = false
  const body = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ code: "42900", desc: "请求过于频繁" })}\n\n`))
    },
    cancel() {
      cancelled = true
    },
  })
  const f = makeFetch(base({
    call: async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
  }))
  const res = await f("https://gateway/v1/chat/completions", { body: '{"model":"m","stream":true,"messages":[]}' })
  expect(res.status).toBe(429)
  await new Promise((r) => setTimeout(r, 0))
  expect(cancelled).toBe(true)
})

// 200 但一个字节都没有，不是「空回复」，是一次没有说明的失败。原样交回会让
// 调用方看到「流结束却没有 finish_reason」——最难查的那种形态。
test("an empty 200 body is a 502, not an empty answer", async () => {
  const emptySse = () => new Response(new ReadableStream({ start(c) { c.close() } }), {
    headers: { "content-type": "text/event-stream" },
  })
  const f1 = makeFetch(base({ call: async () => emptySse() }))
  const r1 = await f1("https://gateway/v1/chat/completions", { body: '{"model":"m","stream":true,"messages":[]}' })
  expect(r1.status).toBe(502)
  expect((await r1.json()).error.message).toContain("空响应")

  // stream:false 的重组路径也不能凭空造一个空 completion
  const f2 = makeFetch(base({ call: async () => emptySse() }))
  const r2 = await f2("https://gateway/v1/chat/completions", { body: '{"model":"m","stream":false,"messages":[]}' })
  expect(r2.status).toBe(502)

  // JSON 平面同理
  const f3 = makeFetch(base({
    call: async () => new Response("", { headers: { "content-type": "application/json" } }),
  }))
  const r3 = await f3("https://gateway/v1/chat/completions", { body: '{"model":"m","stream":false,"messages":[]}' })
  expect(r3.status).toBe(502)
})

// 回归：实测上游在模型限流时直接回 HTTP 429 + OpenAI 形状 {error:{code:429,
// type:"rate_limit_error", message:"模型服务当前繁忙，请稍候"}}。旧逻辑只认
// 42900/42901 和「服务繁忙」，把 429 降级成了 400，导致 magpie 终止 failover。
test("upstream HTTP 429 rate_limit_error stays 429 instead of downgrading to 400", async () => {
  const upstreamBody = {
    error: {
      message: "模型服务当前繁忙，请稍候",
      type: "rate_limit_error",
      param: null,
      code: 429,
      metadata: { provider_name: "iflytek-spark-loomy-2" },
    },
  }
  const f = makeFetch(base({
    call: async () => new Response(JSON.stringify(upstreamBody), {
      status: 429,
      headers: { "content-type": "application/json; charset=utf-8", "retry-after": "5" },
    }),
  }))
  const res = await f("https://gateway/v1/chat/completions", {
    body: '{"model":"deepseek-v4.1-flash-1214","stream":true,"messages":[]}',
  })
  expect(res.status).toBe(429)
  expect(res.headers.get("retry-after")).toBe("5")
  const body = await res.json()
  expect(body.error.type).toBe("rate_limit_error")
  expect(body.error.code).toBe(429)
  expect(body.error.message).toBe("模型服务当前繁忙，请稍候")
})

test("statusFor and jsonAnswer preserve upstream 429/5xx and busy wording", async () => {
  expect(statusFor("429", "模型服务当前繁忙，请稍候")).toBe(429)
  expect(statusFor("503", "upstream overloaded")).toBe(503)
  expect(statusFor("99999", "模型服务当前繁忙，请稍候")).toBe(502)
  expect(statusFor("", "busy", { type: "rate_limit_error" })).toBe(429)
  expect(statusFor("99999", "unknown", { httpStatus: 503 })).toBe(503)

  // 非 200 且未知业务码：保留上游 HTTP 状态，不降成 400
  const f503 = makeFetch(base({
    call: async () => new Response(JSON.stringify({ error: { message: "overload", code: 99999 } }), {
      status: 503,
      headers: { "content-type": "application/json" },
    }),
  }))
  const r503 = await f503("https://gateway/v1/chat/completions", { body: '{"model":"m","messages":[]}' })
  expect(r503.status).toBe(503)
  expect((await r503.json()).error.message).toBe("overload")

  // HTTP 200 里塞了无 code 的 OpenAI error 对象：按 error.type 映射，不当成正常 completion
  const f200Err = makeFetch(base({
    call: async () => new Response(JSON.stringify({ error: { message: "模型服务当前繁忙，请稍候", type: "rate_limit_error" } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  }))
  const r200Err = await f200Err("https://gateway/v1/chat/completions", { body: '{"model":"m","messages":[]}' })
  expect(r200Err.status).toBe(429)
})

// ---- 模型 id 校验：上游对不认识的 id 不报错，而是静默回落成 Spark ----

const sseWithModel = (model) => sse([
  `data: {"id":"c","model":"${model}","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n`,
  "data: [DONE]\n\n",
])

test("an unknown model is refused with 400 and the live id list", async () => {
  const f = makeFetch(base({
    resolveModel: async () => ({ id: "", available: ["GLM-5.3-Flash", "spark-x2.6"] }),
  }))
  const r = await f("https://x/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm-5.3-flash", messages: [] }),
  })
  expect(r.status).toBe(400)
  expect((await r.json()).error.message).toContain("GLM-5.3-Flash")
})

test("a case-only alias is rewritten to the live id before it goes upstream", async () => {
  let sent = null
  const f = makeFetch(base({
    resolveModel: async (_auth, model) => ({ id: model === "glm-5.3-flash" ? "GLM-5.3-Flash" : model }),
    call: async (_url, init) => {
      sent = JSON.parse(init.body)
      return sseWithModel("GLM-5.3-Flash")
    },
  }))
  const r = await f("https://x/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }], stream: true }),
  })
  expect(r.status).toBe(200)
  expect(sent.model).toBe("GLM-5.3-Flash")
})

test("a silent model fallback on the stream is aborted with 502, not passed off as success", async () => {
  const f = makeFetch(base({
    resolveModel: async (_auth, model) => ({ id: model }),
    call: async () => sseWithModel("spark-x2.6"),
  }))
  const r = await f("https://x/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "GLM-5.3-Flash", messages: [{ role: "user", content: "hi" }], stream: true }),
  })
  expect(r.status).toBe(502)
  expect((await r.json()).error.message).toContain("spark-x2.6")
})

test("a silent model fallback in a merged non-stream answer and plain JSON answer is aborted too", async () => {
  const fStream = makeFetch(base({
    resolveModel: async (_auth, model) => ({ id: model }),
    call: async () => sseWithModel("spark-x2.6"),
  }))
  const r1 = await fStream("https://x/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "GLM-5.3-Flash", messages: [{ role: "user", content: "hi" }], stream: false }),
  })
  expect(r1.status).toBe(502)

  const fJson = makeFetch(base({
    resolveModel: async (_auth, model) => ({ id: model }),
    call: async () => new Response(JSON.stringify({ id: "c", model: "spark-x2.6", choices: [{ index: 0, message: { role: "assistant", content: "hi" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  }))
  const r2 = await fJson("https://x/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "GLM-5.3-Flash", messages: [{ role: "user", content: "hi" }], stream: false }),
  })
  expect(r2.status).toBe(502)
  expect((await r2.json()).error.message).toContain("spark-x2.6")
})

test("model 'auto' is exempt from silent-fallback mismatch abort", async () => {
  const f = makeFetch(base({
    resolveModel: async (_auth, model) => ({ id: model }),
    call: async () => sseWithModel("spark-x2.6"),
  }))
  const r = await f("https://x/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }], stream: true }),
  })
  expect(r.status).toBe(200)
})
