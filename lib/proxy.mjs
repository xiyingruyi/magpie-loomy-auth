// 请求管线：对话补全（/chat/completions）、画图（/images/generations）与视频（/videos）。
//
// 保留你原版的优势：
//   - statusFor 精细保留 429/402/5xx 与 900000 故障码及限流/余额文案给 magpie failover；
//   - SSE 首帧业务错误窥探（peekFirst/withPrefix）+ stream:false 重组（mergeStream）；
//   - 所有异常折成带状态码的 Response，绝不裸抛。
//
// 整合社区版的核心实战修复：
//   - Loomy 2.0 客户端指纹与会话头（X-Loomy-Client/Kernel/Device-ID、traceparent、TurnId、chatid、msgid）；
//   - 3 MiB 请求体超限 400 → 413 request_too_large（bodyCapRefusal）与「内容太长」改写（retryableRefusal）；
//   - 代理/防火墙拦下的裸 HTTP 401/403 不误标登录失效（deniedStatus → 502 kept）；
//   - 失效文案附带本次登录日期（lapsedText）；
//   - 画图 /images/generations 与 Seedance /videos 完整转发。

import { randomUUID } from "node:crypto"
import { AUTH_CODES, MODEL_BASE, CLIENT_VERSION, BODY_CAP } from "./constants.mjs"
import { codeOf, messageOf, toNum, lapsedText, deniedText, readReply } from "./http.mjs"
import { clientHeaders, chatHeaders, headersOf } from "./client.mjs"
import { adaptBody } from "./thinking.mjs"
import { peekFirst, withPrefix } from "./sse.mjs"
import { mergeStream } from "./assemble.mjs"
import { VIDEO_ID, loomyVideoBody, asOpenAIVideo, publicHttps } from "./video.mjs"

const LIMIT_WORDS = /限流|频率|过快|过于频繁|rate ?limit|too many|too frequent/i
const USED_UP_WORDS = /额度已用完|额度不足|额度耗尽|积分不足|余额不足|请升级套餐|quota|insufficient/i
const UPSTREAM_FAULT_WORDS = /系统内部错误|服务器错误|服务.*繁忙|服务暂不可用|internal (server )?error|service unavailable|bad gateway/i

// 超长文案改写（兼容旧版 magpie 的 tooLongRe）
const TOO_LONG_SAID = /内容太长(了)?|内容过长/
const TOO_LONG_REWORDED = "上下文超出长度限制"

// Loomy 超 3 MiB 时返回的晦涩 400 文案
const CAP_SAID = /请求有误，请重试|若多次出现请更新应用版本/

export function retryableRefusal(status, body) {
  if (status !== 400 && status !== 413 && status !== 422) return null
  if (!TOO_LONG_SAID.test(body)) return null
  return new Response(body.replace(TOO_LONG_SAID, TOO_LONG_REWORDED), {
    status,
    headers: { "content-type": "application/json", "x-loomy-vendor-status": String(status) },
  })
}

function vendorSaid(body) {
  try {
    const said = JSON.parse(body)?.error?.message
    if (typeof said === "string" && said.trim()) return said.trim()
  } catch {
    // 忽略非 JSON
  }
  return "no reason given"
}

export function bodyCapRefusal(status, body, sent) {
  if (status !== 400 && status !== 413 && status !== 422) return null
  if (sent <= BODY_CAP) return null
  if (!CAP_SAID.test(body)) return null
  return new Response(
    JSON.stringify({
      error: {
        message: `request body is too large: the request is ${(sent / 1048576).toFixed(1)} MB, over the 3 MB Loomy takes in one request (Loomy said: ${vendorSaid(body)})`,
        type: "request_too_large",
        param: null,
        code: 413,
        metadata: { provider_name: "iflytek-spark-loomy-2" },
      },
    }),
    {
      status: 413,
      headers: {
        "content-type": "application/json",
        "x-loomy-vendor-status": String(status),
        "x-loomy-body-bytes": String(sent),
      },
    },
  )
}

export function statusFor(code, message, { httpStatus, type } = {}) {
  const text = String(message ?? "")
  if (AUTH_CODES.has(String(code))) return 401
  const n = toNum(code)
  if (n === 401 || n === 40100 || n === 51102) return 401
  if (n === 402 || n === 40201 || n === 40200) return 402
  if (n === 403 || n === 40300 || n === 40301) return 403
  if (n === 429 || n === 42900 || n === 42901) return 429
  if (n === 500 || n === 502 || n === 503 || n === 504) return n
  if (n === 900000 || n === 500000 || n === 100009) return 502
  const errType = String(type ?? "").toLowerCase()
  if (errType === "authentication_error") return 401
  if (errType === "insufficient_quota") return 402
  if (errType === "permission_error") return 403
  if (errType === "rate_limit_error") return 429
  if (LIMIT_WORDS.test(text)) return 429
  if (USED_UP_WORDS.test(text)) return 402
  if (UPSTREAM_FAULT_WORDS.test(text)) return 502
  if (typeof httpStatus === "number" && httpStatus >= 400 && httpStatus <= 599) return httpStatus
  return 400
}

const TYPE_FOR = {
  401: "authentication_error",
  402: "insufficient_quota",
  429: "rate_limit_error",
  403: "permission_error",
  502: "api_error",
}

export function errorResponse(status, message, code, retryAfter, extraHeaders = {}) {
  const headers = { "content-type": "application/json", ...extraHeaders }
  if (status === 401 && !("X-Magpie-Sign-In" in headers)) headers["X-Magpie-Sign-In"] = "expired"
  if (retryAfter && (status === 429 || status === 503)) headers["retry-after"] = retryAfter
  const error = { message, type: TYPE_FOR[status] ?? "api_error" }
  const c = toNum(code)
  if (c !== null) error.code = c
  return new Response(JSON.stringify({ error }), { status, headers })
}

const successHeaders = (init) => {
  const h = new Headers(init)
  h.set("X-Magpie-Sign-In", "kept")
  return h
}

const dropBody = async (head) => {
  try {
    await head?.rest?.cancel()
  } catch {
    // 忽略取消异常
  }
}

async function rawBodyOf(input, init) {
  const b = init?.body
  if (typeof b === "string") return b
  if (b instanceof Uint8Array) return new TextDecoder().decode(b)
  if (b instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(b))
  if (b != null) return String(b)
  if (input instanceof Request && input.body) return await input.clone().text()
  return ""
}

// HTTP 401 / 403 精细分流：只有 body 带 100002/020002 业务码才算真正掉登录；
// 否则是代理/防火墙拦下或非认证拒绝，报 502 并保留登录态（X-Magpie-Sign-In: kept）。
async function deniedStatus(res, auth) {
  const { text, unread } = await readReply(res)
  if (unread) return errorResponse(502, deniedText(res.status, `响应读不出来：${unread}`), undefined, undefined, { "X-Magpie-Sign-In": "kept" })
  let code = ""
  let said = ""
  try {
    const payload = JSON.parse(text)
    code = codeOf(payload)
    said = messageOf(payload)
  } catch {
    // 非 JSON
  }
  if (AUTH_CODES.has(code)) {
    return errorResponse(401, lapsedText(auth, said || `code=${code}`), code)
  }
  return errorResponse(502, deniedText(res.status, said || text), undefined, undefined, { "X-Magpie-Sign-In": "kept" })
}

function isModelMismatch(requested, actual) {
  const req = String(requested ?? "").trim()
  const got = String(actual ?? "").trim()
  if (!req || !got || req.toLowerCase() === "auto") return false
  return got.toLowerCase() !== req.toLowerCase()
}

async function jsonAnswer(res, auth, { sent = 0, requestedModel = "", strictModel = false } = {}) {
  const { text, unread } = await readReply(res)
  if (unread) return errorResponse(502, `Loomy 上游返回 HTTP ${res.status}，响应读不出来：${unread}`)
  if (!res.ok) {
    const refusal = retryableRefusal(res.status, text)
    if (refusal) return refusal
    const capped = bodyCapRefusal(res.status, text, sent)
    if (capped) return capped
  }
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    return errorResponse(502, `Loomy 上游返回了无法解析的内容（HTTP ${res.status}）`)
  }
  const code = codeOf(payload)
  const errType = payload?.error?.type
  const retryAfter = res.headers.get("retry-after")
  if (AUTH_CODES.has(code)) return errorResponse(401, lapsedText(auth, messageOf(payload) || `code=${code}`), code)
  if (code && code !== "000000") {
    const message = messageOf(payload) || `Loomy 上游返回 code=${code}`
    return errorResponse(statusFor(code, message, { httpStatus: res.status, type: errType }), message, code, retryAfter)
  }
  if (!res.ok) {
    const message = messageOf(payload) || `Loomy 上游返回 HTTP ${res.status}`
    return errorResponse(statusFor(code, message, { httpStatus: res.status, type: errType }), message, code, retryAfter)
  }
  if (payload?.error && typeof payload.error === "object") {
    const message = messageOf(payload) || `Loomy 上游返回错误（HTTP ${res.status}）`
    return errorResponse(statusFor(code, message, { httpStatus: res.status, type: errType }), message, code, retryAfter)
  }
  // 上游对不认识的模型不报错，而是静默回落成默认 Spark；严格模式下对不上就中止。
  if (strictModel && isModelMismatch(requestedModel, payload?.model)) {
    return errorResponse(502, `Loomy 上游实际使用了 ${payload.model}（请求的是 ${requestedModel}），已中止`)
  }
  if (!text.trim()) return errorResponse(502, "Loomy 上游返回了空响应（HTTP 200）")
  return new Response(text, { status: 200, headers: successHeaders({ "content-type": "application/json" }) })
}

export function makeFetch({ getAuth, sessionOf, profileOf, resolveModel, call = fetch, base = MODEL_BASE }) {
  const resolveSession = async () => {
    let auth
    try {
      auth = await getAuth()
    } catch (e) {
      return { error: errorResponse(401, e?.message ?? "Loomy：登录信息不可用") }
    }
    let session = ""
    try {
      session = String((await sessionOf(auth)) ?? "").trim()
    } catch (e) {
      return { error: errorResponse(401, e?.message ?? "Loomy：登录信息不可用") }
    }
    if (!session) return { error: errorResponse(401, "Loomy：尚未登录") }
    return { auth, session }
  }

  const draw = async (rawBody, signal) => {
    const got = await resolveSession()
    if (got.error) return got.error
    const { auth, session } = got
    let res
    try {
      res = await call(`${base()}/images/generations`, {
        method: "POST",
        headers: {
          "content-type": "application/json;charset=utf-8",
          accept: "application/json",
          token: session,
          authorization: `Bearer ${session}`,
          ...clientHeaders(auth, { kernel: false, purpose: "image_generate" }),
        },
        body: rawBody,
        signal,
      })
    } catch (e) {
      return errorResponse(502, e?.message ?? String(e))
    }
    if (res.status === 401 || res.status === 403) return deniedStatus(res, auth)
    return jsonAnswer(res, auth)
  }

  const videoRequest = async (method, path, body, signal) => {
    const got = await resolveSession()
    if (got.error) return got.error
    const { auth, session } = got
    const headers = {
      accept: "application/json",
      token: session,
      authorization: `Bearer ${session}`,
      "X-Loomy-Client": `loomy-desktop/${CLIENT_VERSION}`,
    }
    if (method === "POST") {
      headers["content-type"] = "application/json;charset=utf-8"
      headers["Idempotency-Key"] = randomUUID()
      headers.TurnId = randomUUID()
    }
    let res
    try {
      res = await call(`${base()}${path}`, { method, headers, body, signal, redirect: "manual" })
    } catch (e) {
      return errorResponse(502, e?.message ?? String(e))
    }
    return { res, auth }
  }

  const videoTask = async (method, path, body, signal, wantId) => {
    const got = await videoRequest(method, path, body, signal)
    if (got instanceof Response) return got
    const { res, auth } = got
    if (res.status === 401 || res.status === 403) return deniedStatus(res, auth)
    const checked = await jsonAnswer(res, auth)
    if (checked.status !== 200) return checked
    let task
    try {
      task = JSON.parse(await checked.text())
    } catch {
      return errorResponse(502, "Loomy 视频服务的回答不是 JSON")
    }
    if (!task || typeof task.id !== "string" || !VIDEO_ID.test(task.id) || (wantId && task.id !== wantId)) {
      return errorResponse(502, "Loomy 视频服务回答的不是视频任务")
    }
    return new Response(JSON.stringify(asOpenAIVideo(task)), {
      status: 200,
      headers: successHeaders({ "content-type": "application/json" }),
    })
  }

  const videoContent = async (id, signal) => {
    const got = await videoRequest("GET", `/videos/${encodeURIComponent(id)}/content`, undefined, signal)
    if (got instanceof Response) return got
    const { res, auth } = got
    let download = res
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const at = res.headers.get("location")
      let target
      try {
        target = new URL(at ?? "", `${base()}/`).href
      } catch {
        target = ""
      }
      if (!target || (!publicHttps(target) && new URL(target).origin !== new URL(base()).origin)) {
        return errorResponse(502, `Loomy 视频服务给的下载地址不可用：${String(at ?? "").slice(0, 200) || "空"}`)
      }
      try {
        download = await call(target, { signal, redirect: "error" })
      } catch (e) {
        return errorResponse(502, `视频下载失败：${e?.message ?? e}`)
      }
      if (!download.ok) return errorResponse(502, `视频下载失败：HTTP ${download.status}`)
    } else {
      if (res.status === 401 || res.status === 403) return deniedStatus(res, auth)
      if (!res.ok) return jsonAnswer(res, auth)
      if (/json/i.test(res.headers.get("content-type") ?? "")) {
        const checked = await jsonAnswer(res, auth)
        if (checked.status !== 200) return checked
        const raw = await checked.text().catch(() => "")
        return errorResponse(502, `Loomy 没有给出视频文件：${raw.slice(0, 600) || "空"}`)
      }
    }
    const headers = successHeaders({
      "content-type": download.headers.get("content-type")?.startsWith("video/") ? download.headers.get("content-type") : "video/mp4",
    })
    const length = download.headers.get("content-length")
    if (length) headers.set("content-length", length)
    return new Response(download.body, { status: 200, headers })
  }

  return async function loomyFetch(input, init = {}) {
    let pathname = ""
    try {
      pathname = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname
    } catch {
      return errorResponse(400, "Loomy：请求地址无法解析")
    }

    const method = String(init.method ?? (input instanceof Request ? input.method : "POST")).toUpperCase()
    if (/\/images\/generations$/.test(pathname)) return draw(await rawBodyOf(input, init), init.signal)
    if (/\/videos$/.test(pathname) && method === "POST") {
      const made = loomyVideoBody(await rawBodyOf(input, init))
      if (!made.json) return errorResponse(made.status, made.message)
      return videoTask("POST", "/videos", made.json, init.signal)
    }
    const asked = /\/videos\/([^/]+)(\/content)?$/.exec(pathname)
    if (asked && method === "GET") {
      const id = decodeURIComponent(asked[1])
      if (!VIDEO_ID.test(id)) return errorResponse(404, `不是 Loomy 的视频任务：${id.slice(0, 200)}`)
      if (asked[2]) return videoContent(id, init.signal)
      return videoTask("GET", `/videos/${encodeURIComponent(id)}`, undefined, init.signal, id)
    }

    if (!/\/chat\/completions$/.test(pathname)) {
      return errorResponse(404, "Loomy：只提供 chat completions、images/generations 与 videos")
    }

    const got = await resolveSession()
    if (got.error) return got.error
    const { auth, session } = got

    const raw = await rawBodyOf(input, init)
    let body
    try {
      body = JSON.parse(raw)
    } catch {
      return errorResponse(400, "Loomy：请求体不是合法 JSON")
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return errorResponse(400, "Loomy：请求体不是 JSON 对象")
    }

    const strictModel = typeof resolveModel === "function"
    // 模型 id 先对照实时目录：不认识的 id 宁可返回 400，也不放行让 Loomy 静默回落成 Spark；
    // 仅大小写差异的别名自动归一为实时目录中的真实 id。
    if (strictModel) {
      let resolved = null
      try {
        resolved = await resolveModel(auth, body.model)
      } catch {
        resolved = null
      }
      if (resolved && resolved.id === "") {
        const wanted = String(body.model ?? "").trim() || "（空）"
        return errorResponse(400, `Loomy：未知模型 ${wanted}。可用：${(resolved.available || []).join(", ")}`)
      }
      if (resolved?.id && resolved.id !== body.model) body.model = resolved.id
    }

    try {
      adaptBody(body, profileOf?.(auth)?.(body.model))
    } catch {
      // 改写失败不能连累请求本身
    }

    const payloadText = JSON.stringify(body)
    const sent = Buffer.byteLength(payloadText, "utf8")
    const url = `${base()}/chat/completions`
    let res
    try {
      res = await call(url, {
        method: init.method ?? "POST",
        headers: {
          "content-type": "application/json;charset=utf-8",
          accept: "text/event-stream",
          token: session,
          authorization: `Bearer ${session}`,
          ...clientHeaders(auth),
          ...chatHeaders(auth, headersOf(input, init)),
        },
        body: payloadText,
        signal: init.signal,
      })
    } catch (e) {
      return errorResponse(502, e?.message ?? String(e))
    }

    if (res.status === 401 || res.status === 403) return deniedStatus(res, auth)

    const ctype = res.headers.get("content-type") ?? ""
    if (!ctype.includes("event-stream")) {
      return jsonAnswer(res, auth, { sent, requestedModel: body.model, strictModel })
    }
    if (!res.ok) {
      const { text } = await readReply(res)
      const refusal = retryableRefusal(res.status, text)
      if (refusal) return refusal
      const capped = bodyCapRefusal(res.status, text, sent)
      if (capped) return capped
      return errorResponse(res.status, `Loomy 上游返回 HTTP ${res.status}: ${text.slice(0, 2000) || "无错误说明"}`)
    }

    let head
    try {
      head = await peekFirst(res.body)
    } catch (e) {
      await dropBody(head)
      return errorResponse(502, e?.message ?? "Loomy：读取上游响应失败")
    }
    if (head.ended && !head.raw && !head.record) {
      await dropBody(head)
      return errorResponse(502, "Loomy 上游返回了空响应（HTTP 200）")
    }
    const first = head.record
    if (first) {
      let payload = null
      try {
        payload = first.data ? JSON.parse(first.data) : null
      } catch {
        payload = null
      }
      const code = codeOf(payload)
      const errType = payload?.error?.type
      if (AUTH_CODES.has(code)) {
        await dropBody(head)
        return errorResponse(401, lapsedText(auth, messageOf(payload) || `code=${code}`), code)
      }
      if (code && code !== "000000") {
        const message = messageOf(payload) || `Loomy 上游返回 code=${code}`
        await dropBody(head)
        return errorResponse(statusFor(code, message, { type: errType }), message, code)
      }
      if (first.event === "error") {
        const message = messageOf(payload) || first.data || "Loomy 上游在流里报错"
        await dropBody(head)
        return errorResponse(statusFor(code, message, { type: errType }), message, code)
      }
      if (strictModel && isModelMismatch(body.model, payload?.model)) {
        await dropBody(head)
        return errorResponse(502, `Loomy 上游实际使用了 ${payload.model}（请求的是 ${body.model}），已中止`)
      }
    }

    const headers = successHeaders({ "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" })
    const stream = withPrefix(head.raw, head.rest)
    if (body.stream === false) {
      try {
        const merged = await mergeStream(stream, body.model)
        if (strictModel && isModelMismatch(body.model, merged?.model)) {
          return errorResponse(502, `Loomy 上游实际使用了 ${merged.model}（请求的是 ${body.model}），已中止`)
        }
        return new Response(JSON.stringify(merged), {
          status: 200,
          headers: successHeaders({ "content-type": "application/json" }),
        })
      } catch (e) {
        return errorResponse(502, e?.message ?? "Loomy：重组回复失败")
      }
    }
    return new Response(stream, { status: 200, headers })
  }
}
