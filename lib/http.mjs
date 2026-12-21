// 两个平面的 HTTP 客户端。
//
//   账号域（account.xfinfr.com）：登录链路，每个请求带 HMAC 签名；
//   积分网关（loomyad.xunfei.cn）：模型清单、对话、积分、签到，带双凭据头。
//
// 一个必须记住的上游行为：**这两处对登录失效都回 HTTP 200**，只在 body 的
// code 里写 100002/020002（实测）。所以鉴权判断只能看 code；只看状态码会把
// 死账号当成正常账号。

import { OK, AUTH_CODES, ACCOUNT_BASE, POINTS_BASE, REQUEST_TIMEOUT, SESSION_DAYS } from "./constants.mjs"
import { signHeaders } from "./sign.mjs"

const SESSION_TTL = SESSION_DAYS * 86400e3

// 登录态失效：调用方据此把账号标成 lapsed / 让 checkin 报 ineligible。
export class SignedOut extends Error {
  constructor(message = "Loomy 登录已失效，请重新登录") {
    super(message)
    this.signIn = "expired"
  }
}

export const expired = (message) => Object.assign(new Error(message), { signIn: "expired" })

// 记录本次登录的大致时刻（用于失效提示里的「这次登录在 X 月 X 日」）。
export function signedInAt(auth) {
  const at = Number(auth?.signedInAt)
  if (Number.isFinite(at) && at > 0) return at
  const exp = Number(auth?.expires)
  return Number.isFinite(exp) && exp > SESSION_TTL ? exp - SESSION_TTL : 0
}

export function lapsedText(auth, said) {
  const at = signedInAt(auth)
  let when = ""
  if (at) {
    const d = new Date(at + 8 * 3600e3) // 北京时间
    when = `；这次登录在 ${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日`
  }
  return `Loomy 登录态已失效（${said || "code=100002"}${when}），请重新登录`
}

// 代理/防火墙拦下的裸 HTTP 401/403（不带 100002/020002 业务码）说明文案。
export function deniedText(status, said) {
  const words = String(said ?? "").replace(/\s+/g, " ").trim().slice(0, 300)
  return `Loomy 网关返回 HTTP ${status}，不是登录失效（Loomy 的登录失效是 HTTP 200 加业务码 100002），多半是代理或网络拦截了这次请求${words ? `：${words}` : ""}`
}

// 区分「读取响应体抛错」和「响应体确实为空」，避免把断流说成上游返回空响应。
export async function readReply(res) {
  try {
    return { text: await res.text() }
  } catch (e) {
    const unread = e instanceof Error && e.message ? e.message : String(e)
    return { text: "", unread }
  }
}

function stripNonJsonText(text) {
  const head = String(text ?? "").trim().slice(0, 16384)
  const cleaned = (/^\s*</.test(head)
    ? head.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ")
    : head
  )
    .replace(/\s+/g, " ")
    .trim()
  return cleaned.length > 200 ? cleaned.slice(0, 200).trimEnd() + "…" : cleaned
}

// 业务码/文案的位置在上游有两种：顶层的 {code, desc}，以及 OpenAI 形状的
// {error: {code, message}}。两种都认，避免上游换信封后错误被当成成功。
export const codeOf = (payload) => {
  const raw = payload?.code ?? payload?.error?.code ?? payload?.data?.code ?? ""
  return String(raw ?? "").trim()
}
export const messageOf = (payload) =>
  String(
    payload?.desc ??
      payload?.message ??
      payload?.msg ??
      payload?.error?.message ??
      payload?.error?.desc ??
      "",
  ).trim()

export function toNum(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null
  if (typeof v === "string" && v.trim()) {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

async function readJson(res, what) {
  const { text, unread } = await readReply(res)
  if (unread) throw new Error(`${what} 返回 HTTP ${res.status}，响应读不出来：${unread}`)
  try {
    return text ? JSON.parse(text) : null
  } catch {
    const said = stripNonJsonText(text)
    throw new Error(`${what} 返回了无法解析的内容（HTTP ${res.status}${said ? `：${said}` : ""}）`)
  }
}

// 一个带签名的 POST。签名覆盖的字节必须与真正发出去的一致，所以 body 只
// 序列化一次。
export async function signedPost(pathname, body, { call = fetch, timeout = REQUEST_TIMEOUT } = {}) {
  const bodyString = JSON.stringify(body ?? {})
  const res = await call(ACCOUNT_BASE() + pathname, {
    method: "POST",
    headers: signHeaders("POST", pathname, bodyString),
    body: bodyString,
    signal: AbortSignal.timeout(timeout),
  })
  const payload = await readJson(res, "Loomy 账号接口")
  if (!payload) throw new Error(`Loomy 账号接口返回了空响应（HTTP ${res.status}）`)
  if (!res.ok) throw new Error(`Loomy 账号接口返回 HTTP ${res.status}：${messageOf(payload) || `code=${codeOf(payload)}`}`)
  return payload
}

// 网关请求。双凭据头是上游的要求：模型/积分网关读 `token`，对话网关读
// `Authorization: Bearer`，客户端两个都发，这里也一样。
//
// 返回 { payload, res }：多数端点要业务码，对话端点要原始 Response（SSE 直通）。
export async function tokenRequest(method, path, session, { body, call = fetch, timeout = REQUEST_TIMEOUT, signal } = {}) {
  const token = String(session ?? "").trim()
  if (!token) throw new SignedOut("Loomy：缺少登录态")
  const headers = { token, Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream" }
  const init = { method, headers, signal: signal ?? AbortSignal.timeout(timeout) }
  if (body !== undefined) {
    // charset=utf-8 是必须的：没有它上游按 GBK 解 body，中文会变成乱码
    headers["Content-Type"] = "application/json;charset=utf-8"
    init.body = JSON.stringify(body)
  }
  const res = await call(POINTS_BASE() + path, init)
  // 上游真正的登录失效是 HTTP 200 + 业务码 100002/020002。
  // HTTP 401/403 只有 body 里带着这两个业务码才算登录失效；不带的是代理/防火墙拦截，
  // 绝不能误把健康账号标成 lapsed。
  if (res.status === 401 || res.status === 403) {
    const { text, unread } = await readReply(res)
    if (unread) throw new Error(deniedText(res.status, `响应读不出来：${unread}`))
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      payload = null
    }
    const code = codeOf(payload)
    if (AUTH_CODES.has(code)) throw new SignedOut(messageOf(payload) || `code=${code}`)
    throw new Error(deniedText(res.status, messageOf(payload) || stripNonJsonText(text)))
  }
  return { res }
}

// 网关的 JSON 端点：读 body、按业务码判失效、要求 000000。
export async function gatewayJson(method, path, session, opts = {}) {
  const { allowMissingCode = false, ...rest } = opts
  const { res } = await tokenRequest(method, path, session, rest)
  const { text, unread } = await readReply(res)
  if (unread) throw new Error(`Loomy 接口返回 HTTP ${res.status}，响应读不出来：${unread}`)
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = null
  }
  if (!res.ok) {
    const code = codeOf(payload)
    if (AUTH_CODES.has(code)) throw new SignedOut(messageOf(payload) || `code=${code}`)
    const said = messageOf(payload) || stripNonJsonText(text)
    throw new Error(`Loomy 接口返回 HTTP ${res.status}${said ? `：${said}` : ""}`)
  }
  if (!payload) {
    if (!text.trim()) throw new Error(`Loomy 接口返回了空响应（HTTP ${res.status}）`)
    const said = stripNonJsonText(text)
    throw new Error(`Loomy 接口返回了无法解析的内容（HTTP ${res.status}${said ? `：${said}` : ""}）`)
  }
  const code = codeOf(payload)
  if (AUTH_CODES.has(code)) throw new SignedOut(messageOf(payload) || `code=${code}`)
  if (code !== OK && !(allowMissingCode && code === "")) {
    throw new Error(`Loomy 接口：${messageOf(payload) || `code=${code}`}`)
  }
  return payload
}
