// Loomy 2.0 客户端指纹头、网页会话解析、JSON 批量导入与账号去重。

import { createHash, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { ID, CLIENT_VERSION, KERNEL } from "./constants.mjs"
import { normalizePhone, maskPhone } from "./login.mjs"

const hex = (n) => randomUUID().replaceAll("-", "").slice(0, n)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// 优先复用本机 Loomy 桌面端自己的 device-id（~/.loomy/device-id），最多每分钟读一次；
// 不存在/非法时按账号生成稳定的 v4 UUID，让该账号看起来始终来自同一台设备。
let install = { at: -Infinity, id: null }

export function resetInstallDevice() {
  install = { at: -Infinity, id: null }
}

export function installDevice() {
  const now = Date.now()
  if (now - install.at < 60e3) return install.id
  let id = null
  try {
    const home = process.env.HOME || process.env.USERPROFILE || homedir()
    const raw = readFileSync(join(home, ".loomy", "device-id"), "utf8").trim()
    const bare = raw.replace(/^desktop-/i, "")
    if (UUID_RE.test(bare)) id = `desktop-${bare.toLowerCase()}`
  } catch {
    // 本机没装 Loomy 客户端或文件不可读：退回每账号固定 ID
  }
  install = { at: now, id }
  return id
}

export function deviceId(auth) {
  const own = installDevice()
  if (own) return own
  const who = String(auth?.userId || auth?.uid || auth?.accountId || "").trim()
  if (!who) return null
  const h = createHash("sha256").update(`loomy-device:${who}`).digest("hex")
  const v = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)
  return `desktop-${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${v}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

// Loomy 2.0 身份与追踪头。绝不伪造 X-Loomy-Device-Token / X-Loomy-Risk-Authorized。
export function clientHeaders(auth, { kernel = true, purpose } = {}) {
  const device = deviceId(auth)
  return {
    "X-Loomy-Client": `loomy-desktop/${CLIENT_VERSION}`,
    ...(kernel ? { "X-Loomy-Kernel": KERNEL } : {}),
    ...(purpose ? { "X-Loomy-Request-Purpose": purpose } : {}),
    traceparent: `00-${hex(32)}-${hex(16)}-01`,
    TurnId: randomUUID(),
    ...(device ? { "X-Loomy-Device-ID": device } : {}),
  }
}

const CONVERSATIONS = ["x-magpie-session", "x-magpie-conversation", "x-session-id", "x-session-affinity"]
const loneChats = new Map() // account -> UUID

function uuidOf(s, who) {
  const b = createHash("sha256").update("loomy chat\0").update(String(who)).update("\0").update(String(s)).digest().subarray(0, 16)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const x = b.toString("hex")
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`
}

// Loomy 2.0.2 对话标识头：同会话共享稳定 chatid，每次回复新建 msgid。
export function chatHeaders(auth, headers) {
  const who = String(auth?.userId || auth?.uid || auth?.accountId || auth?.access || "")
  const named = CONVERSATIONS.map((k) => headers?.get(k)?.trim()).find(Boolean)
  let chatid
  if (named) {
    chatid = uuidOf(named, who)
  } else {
    if (!loneChats.has(who)) loneChats.set(who, randomUUID())
    chatid = loneChats.get(who)
  }
  return { chatid, msgid: randomUUID() }
}

export function headersOf(input, init) {
  try {
    return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  } catch {
    return new Headers()
  }
}

// 解析网页会话 Cookie loomy_web_session：兼容整段 Cookie 头或纯值，拒绝非法字符。
export function webSessionOf(raw) {
  const s = String(raw ?? "").trim()
  if (!s) return ""
  const named = /(?:^|;\s*)loomy_web_session=([^;]*)/.exec(s)
  const v = (named ? named[1] : s).trim()
  if (!v || /[\s;,"\\\x00-\x1f\x7f]/.test(v)) return ""
  return v
}

// 手动粘贴账号的展示名：带 token 尾号区分，避免多个手动粘贴账号互相覆盖。
export function pastedName(session) {
  return `手动粘贴 ···${String(session).slice(-6)}`
}

// ── JSON 导入与账号去重（auth.import / auth.same）──────────────────────────

function epochMs(v) {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v < 1e11 ? Math.round(v * 1000) : Math.round(v)
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim())
    if (Number.isFinite(n) && n > 0) return n < 1e11 ? Math.round(n * 1000) : Math.round(n)
    const t = Date.parse(v.trim())
    if (Number.isFinite(t) && t > 0) return t
  }
  return 0
}

function firstStr(obj, keys) {
  for (const k of keys) {
    const v = obj?.[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

export function parseLoomyEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const session = firstStr(raw, ["session", "access", "material", "token", "access_token", "accessToken"])
  if (!session) return null
  const userId = firstStr(raw, ["userId", "userid", "uid"])
  const phoneRaw = firstStr(raw, ["phone"])
  const phone = phoneRaw ? normalizePhone(phoneRaw) : null
  const label = firstStr(raw, ["accountId", "label", "name"])
  const accountId = phone ? maskPhone(phone) : label || phoneRaw || pastedName(session)
  const webRaw = firstStr(raw, ["webSession", "loomy_web_session", "web_session"])
  const webSession = webRaw ? webSessionOf(webRaw) : ""
  const signedInAt = epochMs(raw.signedInAt) || epochMs(raw.loginAt) || epochMs(raw.updatedAt) || epochMs(raw.addedAt)
  const expires = epochMs(raw.expires)
  return { session, userId, accountId, webSession, signedInAt, expires }
}

export function parseLoomyImportText(text) {
  const raw = String(text ?? "").trim()
  if (!raw) return { error: "JSON 内容为空" }
  let doc
  try {
    doc = JSON.parse(raw)
  } catch (e) {
    return { error: `JSON 解析失败：${e?.message ?? e}` }
  }
  const entries = []
  const collect = (node) => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const item of node) {
        const e = parseLoomyEntry(item)
        if (e) entries.push(e)
      }
      return
    }
    if (node.bundle && typeof node.bundle === "object") {
      collect(node.bundle)
      return
    }
    if (Array.isArray(node.accounts)) {
      collect(node.accounts)
      return
    }
    const single = parseLoomyEntry(node)
    if (single) {
      entries.push(single)
      return
    }
    for (const [k, v] of Object.entries(node)) {
      if (k !== ID && !k.startsWith(`${ID}#`)) continue
      const e = parseLoomyEntry(v)
      if (e) entries.push(e)
    }
  }
  collect(doc)
  if (!entries.length) {
    return {
      error:
        "没有从 JSON 中识别出 Loomy 账号（支持 Loomy 桌面端 auth-session.json、dsh-connect-loomy 导出的账号 JSON、单个或数组形式的 {session/access/material/token}）",
    }
  }
  return { entries }
}

export const IMPORT_FROM = {
  en: "Loomy desktop auth-session.json, dsh-connect-loomy exported JSON, or Loomy account JSON (object, array, or {accounts: [...]})",
  froms: {
    zh: "Loomy 桌面端 auth-session.json、dsh-connect-loomy 导出的账号 JSON，或自定义 Loomy 账号 JSON（单个对象、数组或 {accounts: [...]}）",
    "zh-TW": "Loomy 桌面端 auth-session.json、dsh-connect-loomy 匯出的帳號 JSON，或自訂 Loomy 帳號 JSON（單一物件、陣列或 {accounts: [...]}）",
  },
}

// 判断两条 Loomy 记录是否同一账号（优先比 userId/uid，再比 gateway session token），
// 重新导入或更新 session 时原地覆盖而不产生重复账号。
export function sameAccount(a, b) {
  if (!a || !b) return false
  const uidA = String(a.userId || a.uid || "").trim()
  const uidB = String(b.userId || b.uid || "").trim()
  if (uidA && uidB) return uidA === uidB
  const tokA = String(a.access || a.key || "").trim()
  const tokB = String(b.access || b.key || "").trim()
  return !!tokA && tokA === tokB
}
