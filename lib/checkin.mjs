// 每日签到：Loomy 网页端每日签到（POST loomy.xunfei.cn/api/workspace/points/daily-check-in）
// + 可选一次性新手任务补领（默认关闭，领完即结算）。
//
// 🔴 为什么不再调网关 POST /api/v1/points/first-login：
//    社区实测（plugins#2489）该网关接口现在每次都回成功但不再发放当日赠送积分，
//    据此报「已签到」是假的。真正让当日赠送积分入账的是网页端 daily-check-in，
//    需要 loomy_web_session Cookie（与网关 session 独立，不能互换）。
//    没有 loomy_web_session 时不发无意义请求，直接提示如何通过「只更新网页会话」补充。

import { WEB_BASE, REQUEST_TIMEOUT } from "./constants.mjs"
import { ONBOARDING_TASKS, ONBOARDING_TOTAL, DAILY_QUOTA_FIELD, SETTLED_FIELD } from "./onboarding.mjs"
import { gatewayJson, toNum, SignedOut, readReply } from "./http.mjs"
import { webSessionOf } from "./client.mjs"

// 北京零点（今天的下一次每日刷新时刻），毫秒时间戳。北京时间无夏令时。
export function beijingMidnight(now = Date.now()) {
  const DAY = 86400e3
  return Math.floor((now + 8 * 3600e3) / DAY) * DAY + DAY - 8 * 3600e3
}

// 上游的业务日：东八区 YYYY-MM-DD，与本机时区无关。
export function businessDate(now = Date.now()) {
  return new Date(now + 8 * 3600e3).toISOString().slice(0, 10)
}

export const WEB_ONLY_WAY = "在 magpie 这个账号那一行的 ⋯ › 重新登录 里选「只更新网页会话」填入，账号和登录不变"
export const NO_WEB_SESSION =
  `未签到：Loomy 的每日签到要用网页会话 loomy_web_session，这个账号没有。请在 loomy.xunfei.cn 网页登录，从浏览器 Cookie 复制 loomy_web_session 的值，${WEB_ONLY_WAY}（客户端登录的 session 不能代替它）`

function webSaid(payload, text) {
  const e = payload?.error
  const words = [typeof e === "string" ? e : e?.code, e?.message, payload?.code, payload?.message, payload?.msg]
    .filter((x) => (typeof x === "string" && x.trim()) || typeof x === "number")
    .map((x) => String(x).trim())
  if (words.length) return [...new Set(words)].join(" ")
  const said = String(text ?? "").replace(/\s+/g, " ").trim()
  return said.length > 200 ? said.slice(0, 200).trimEnd() + "…" : said
}

// checkin(getAuth) 的工厂。全部依赖注入，单测不需要 magpie 宿主。
export function makeCheckin({ sessionOf, settledOf, settle, rememberQuota, onboardingOn, call, now = Date.now }) {
  const doFetch = (...args) => (call ?? globalThis.fetch)(...args)
  return async function checkin(getAuth) {
    let auth
    try {
      auth = await getAuth()
    } catch (e) {
      return { outcome: "failed", message: `读取登录信息失败：${e?.message ?? e}` }
    }
    let session = ""
    try {
      session = String((await sessionOf(auth)) ?? "").trim()
    } catch (e) {
      return { outcome: "failed", message: `读取登录信息失败：${e?.message ?? e}` }
    }
    if (!session) return { outcome: "ineligible", message: "Loomy：尚未登录" }

    // 1) 网页端每日签到（必须带 loomy_web_session Cookie）
    const cookie = webSessionOf(auth?.webSession)
    if (!cookie) return { outcome: "failed", message: NO_WEB_SESSION }

    const date = businessDate(now())
    let res
    try {
      res = await doFetch(`${WEB_BASE()}/api/workspace/points/daily-check-in`, {
        method: "POST",
        headers: {
          Cookie: `loomy_web_session=${cookie}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ businessDate: date }),
        // 网页会话过期可能 302 跳登录页，绝不跟随重定向
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
      })
    } catch (e) {
      return { outcome: "failed", message: `每日签到请求失败：${e?.message ?? e}` }
    }

    const { text, unread } = await readReply(res)
    if (unread) return { outcome: "failed", message: `未签到：Loomy 网页签到返回 HTTP ${res.status}，响应读不出来：${unread}` }
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      payload = null
    }
    const said = webSaid(payload, text)
    // 网页 Cookie 失效不影响网关对话登录态
    if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
      return {
        outcome: "failed",
        message: `未签到：Loomy 网页签到返回 HTTP ${res.status}，网页会话 loomy_web_session 多半已失效，请在网页重新登录后复制新的值，${WEB_ONLY_WAY}${said ? `（${said}）` : ""}`,
      }
    }
    if (!res.ok) {
      return { outcome: "failed", message: `未签到：Loomy 网页签到返回 HTTP ${res.status}${said ? `：${said}` : ""}` }
    }
    const day = payload?.data?.dailyCheckIn
    if (payload?.success !== true || day?.status !== "claimed" || day?.businessDate !== date) {
      return {
        outcome: "failed",
        message: `未确认今日（${date}）签到：Loomy 回答 ${text.replace(/\s+/g, " ").trim().slice(0, 200) || "空"}`,
      }
    }

    const amount = toNum(day.amount)
    // 如果上游给出了今日赠送额度，顺手记到账号上供用量页使用
    if (amount != null && amount > 0 && auth?.[DAILY_QUOTA_FIELD] !== amount) {
      try {
        await rememberQuota?.(auth, amount)
        if (auth && typeof auth === "object") auth[DAILY_QUOTA_FIELD] = amount
      } catch {
        // 缓存写入失败不影响签到本身
      }
    }

    // 该接口幂等，重复调用返回相同体，无法区分是否本次新领；保守记为 done（不伪造 credit）
    let outcome = "done"
    let credit
    let message = `今日（${date}）签到已确认${amount != null ? `：每日赠送 ${amount} 积分` : ""}`

    // 2) 新手任务（可选，一次性，默认关闭）：领完即结算，之后不再扫描
    const wantsOnboarding = settledOf?.(auth) !== true && (await safeOn(onboardingOn))
    if (wantsOnboarding) {
      const sweep = await scanOnboarding(session, call)
      if (sweep.authGone) return { outcome: "ineligible", message: `${message}；网关登录已失效，请重新登录` }
      if (sweep.error) {
        message += `；新手任务扫描失败：${sweep.error}`
      } else {
        if (sweep.claimed > 0) {
          outcome = "claimed"
          credit = sweep.points
          message += `；新手任务领取 ${sweep.claimed} 项 +${sweep.points} 积分`
        } else if (sweep.missing === 0) {
          message += "；新手任务均已领取"
        }
        if (sweep.missing === 0) {
          try {
            await settle?.(auth)
            if (auth && typeof auth === "object") auth[SETTLED_FIELD] = true
          } catch {
            // 写回账号失败不影响本次签到结论
          }
        }
      }
    }

    const out = { outcome, message }
    if (credit !== undefined) out.credit = credit
    if (typeof day.resetsAt === "string" && day.resetsAt) out.until = day.resetsAt
    return out
  }
}

async function safeOn(fn) {
  try {
    return (await fn?.()) === true
  } catch {
    return false
  }
}

async function scanOnboarding(session, call) {
  const opts = call ? { call } : {}
  const readTable = async () => {
    const table = await gatewayJson("GET", "/api/v1/onboarding/tasks", session, opts)
    const tasks = table?.data?.tasks
    return tasks && typeof tasks === "object" ? tasks : {}
  }
  let done
  try {
    done = await readTable()
  } catch (e) {
    if (isAuthGone(e)) return { authGone: true }
    return { error: e?.message ?? String(e) }
  }
  let claimed = 0
  let points = 0
  let lastError = null
  for (const task of ONBOARDING_TASKS) {
    if (done[task.key]) continue
    try {
      const answer = await gatewayJson("POST", "/api/v1/onboarding/tasks/complete", session, {
        body: { key: task.key },
        ...opts,
      })
      if (answer?.data?.alreadyCompleted !== true) {
        claimed++
        points += task.points
      }
    } catch (e) {
      if (isAuthGone(e)) return { authGone: true }
      lastError = e?.message ?? String(e)
    }
  }
  let missing
  try {
    const after = await readTable()
    missing = ONBOARDING_TASKS.filter((t) => !after[t.key]).length
  } catch (e) {
    if (isAuthGone(e)) return { authGone: true }
    missing = null
  }
  if (lastError) return { claimed, points, missing, error: lastError }
  return { claimed, points, missing }
}

const isAuthGone = (e) => e?.signIn === "expired" || e instanceof SignedOut

export { ONBOARDING_TASKS, ONBOARDING_TOTAL, DAILY_QUOTA_FIELD }
