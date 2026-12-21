// 用量：双积分钱包 + 合计路由主窗口 + 2 秒 v2→v1 对冲 + 双端失效确认 + lastGood 兜底。
//
// 路由门控看的是「积分合计」（每日剩余 + 永久积分）：
//   - 每日赠送积分用完、但永久积分还有时，账号**不能**被暂停路由；
//   - 两个分钱包（每日赠送积分 / 永久积分）均作为 aside: true 并列展示；
//   - 每日剩余 > 0 时报 runsOutAt / runsOut（北京零点失效），让智能路由优先消耗每日积分；
//   - 每日剩余 = 0 且永久积分 > 0 时不报 resetsAt，避免智能路由误判优先级（plugins#1153）。

import { gatewayJson, toNum, lapsedText } from "./http.mjs"
import { NAME, DEFAULT_DAILY_QUOTA } from "./constants.mjs"
import { beijingMidnight } from "./checkin.mjs"

const recordsPath = (version) => `/api/${version}/points/records?pageNo=1&pageSize=1&direction=debit&granularity=chat`

// 两个钱包合计为路由读取的主窗口。
export function totalOf(dailyWallet, dailyLeft, permanent, { now = Date.now() } = {}) {
  if (dailyLeft == null && permanent == null) return null
  const spent = dailyWallet?.amount ?? 0
  const left = Math.max(0, dailyLeft ?? 0) + Math.max(0, permanent ?? 0)
  const limit = spent + left
  const w = {
    name: "积分合计",
    used: limit > 0 ? Math.min(100, Math.round((spent / limit) * 100)) : 100,
    display: `${left} credits left`,
    amount: spent,
    limit,
    unit: "credits",
  }
  if (dailyWallet) {
    if ((dailyLeft ?? 0) > 0 || left === 0) {
      w.resetsAt = beijingMidnight(now)
      if (dailyWallet.span) w.span = dailyWallet.span
    }
    if ((dailyLeft ?? 0) > 0) {
      w.runsOutAt = w.resetsAt
      w.runsOut = dailyLeft
    }
  }
  return w
}

// payload → magpie 的 usage 形状。纯函数，便于单测。
export function usageFrom(payload, { user, dailyQuota, now = Date.now() } = {}) {
  const data = payload?.data?.data ?? payload?.data ?? {}
  const permanent = toNum(data.balance)
  const daily = toNum(data.dailyBalance)
  const dailyLimit = toNum(data.dailyLimitPoints)
  const dailyRemaining = toNum(data.dailyRemainingPoints)
  const pairPresent = dailyLimit != null && dailyRemaining != null
  if (daily == null && permanent == null && !pairPresent) {
    return { error: `积分响应没有返回余额字段（${JSON.stringify(data).slice(0, 120)}）`, windows: [] }
  }

  let dailyWallet = null
  let dailyLeft = null
  if (pairPresent) {
    const left = Math.max(0, dailyRemaining)
    const spent = Math.min(dailyLimit, Math.max(0, dailyLimit - left))
    dailyLeft = left
    dailyWallet = {
      name: "每日赠送积分",
      used: dailyLimit > 0 ? Math.min(100, Math.round((spent / dailyLimit) * 100)) : 0,
      amount: spent,
      limit: dailyLimit,
      unit: "credits",
      resetsAt: beijingMidnight(now),
      span: 86400,
    }
  } else if (daily != null) {
    const quota = toNum(dailyQuota) ?? DEFAULT_DAILY_QUOTA
    const left = Math.max(0, daily)
    const spent = Math.max(0, quota - left)
    dailyLeft = left
    dailyWallet = {
      name: "每日赠送积分",
      used: quota > 0 ? Math.min(100, Math.round((spent / quota) * 100)) : 0,
      amount: spent,
      limit: quota,
      unit: "credits",
      resetsAt: beijingMidnight(now),
      span: 86400,
    }
  }

  const permanentWallet =
    permanent != null ? { name: "永久积分", used: 0, display: `${permanent} credits` } : null

  const windows = [...(dailyWallet ? [dailyWallet] : []), ...(permanentWallet ? [permanentWallet] : [])]
  const total = totalOf(dailyWallet, dailyLeft, permanent, { now })
  if (total) {
    for (const w of windows) w.aside = true
    windows.unshift(total)
  }

  const out = { plan: NAME, windows }
  if (user) out.user = String(user)
  if (permanent != null) out.balance = `${permanent} credits`
  return out
}

// 2 秒对冲预算（最坏 2s + 12s = 14s，安全低于 magpie 的 20s 钩子超时）
const ATTEMPT_TIMEOUT = 12_000
const HEDGE_AFTER = 2_000

const lastGood = new Map()
const LAST_GOOD_MAX = 16

// v2 先走，慢了 2 秒就并行对冲 v1；且登录失效必须两边都报才算数（防止单次偶发 100002 误杀）。
async function readRecords(session, call) {
  const opts = { timeout: ATTEMPT_TIMEOUT, ...(call ? { call } : {}) }
  const v2 = attempt(session, recordsPath("v2"), opts)
  let timer
  const hedge = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), HEDGE_AFTER)
  })
  const raced = await Promise.race([v2, hedge])
  clearTimeout(timer)
  if (raced?.ok) return raced.payload

  const v1 = attempt(session, recordsPath("v1"), opts)
  const winners = await Promise.all([v2, v1])
  const ok = winners.find((r) => r.ok)
  if (ok) return ok.payload
  const [a, b] = winners
  if (a.gone && b.gone) throw b.error
  throw new Error(`${b.error?.message ?? b.error}（v2：${a.error?.message ?? a.error}）`)
}

async function attempt(session, path, opts) {
  try {
    return { ok: true, payload: await gatewayJson("GET", path, session, opts) }
  } catch (e) {
    return { ok: false, error: e, gone: e?.signIn === "expired" }
  }
}

export async function usageOf(getAuth, { sessionOf, userOf, quotaOf, call }) {
  let auth
  try {
    auth = await getAuth()
  } catch (e) {
    return { error: e?.message ?? String(e), windows: [] }
  }
  let session = ""
  try {
    session = String((await sessionOf(auth)) ?? "").trim()
  } catch (e) {
    return { error: e?.message ?? String(e), windows: [] }
  }
  if (!session) return { error: "尚未登录", windows: [] }
  try {
    const payload = await readRecords(session, call)
    const out = usageFrom(payload, { user: userOf?.(auth), dailyQuota: quotaOf?.(auth) })
    if (out.error) return out
    if (lastGood.size >= LAST_GOOD_MAX) lastGood.clear()
    lastGood.set(session, out)
    return out
  } catch (e) {
    const out = { error: e?.message ?? String(e), windows: [] }
    if (e?.signIn === "expired") {
      out.error = lapsedText(auth, e.message)
      out.signIn = "expired"
      lastGood.delete(session)
      return out
    }
    const kept = lastGood.get(session)
    if (kept) {
      return { ...kept, error: `${out.error}（显示的是上一次读取的结果）`, stale: true }
    }
    return out
  }
}
