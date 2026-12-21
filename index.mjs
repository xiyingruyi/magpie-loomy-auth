// 插件入口。
//
// magpie / OpenCode 会把**每一个导出的函数**都当成一个插件去加载，所以这里
// 只导出插件工厂一个函数；其余都经由 `_internal` 暴露（给测试用）。

import { ID, NAME, NPM, MODEL_BASE, FALLBACK_MODELS, OK, AUTH_CODES } from "./lib/constants.mjs"
import { gatewayJson, SignedOut, codeOf, messageOf } from "./lib/http.mjs"
import { makeBase, normalizePhone, maskPhone, sendCode, checkCode } from "./lib/login.mjs"
import { modelsFromCatalog, configModelsFrom, fellBack } from "./lib/models.mjs"
import { makeFetch, retryableRefusal, bodyCapRefusal } from "./lib/proxy.mjs"
import { makeCheckin, businessDate, NO_WEB_SESSION } from "./lib/checkin.mjs"
import { usageOf, totalOf } from "./lib/usage.mjs"
import { prefersTagFormat } from "./lib/thinking.mjs"
import {
  webSessionOf,
  pastedName,
  parseLoomyImportText,
  IMPORT_FROM,
  sameAccount,
  clientHeaders,
  chatHeaders,
  deviceId,
  installDevice,
  resetInstallDevice,
} from "./lib/client.mjs"
import { ONBOARDING_TASKS, ONBOARDING_TOTAL, settledOf, SETTLED_FIELD, DAILY_QUOTA_FIELD, dailyQuotaOf } from "./lib/onboarding.mjs"

const profiles = new Map()

const sessionOf = (auth) => (auth?.type === "oauth" ? auth.access : auth?.key) ?? ""
const profileKey = (auth, model) => `${auth?.userId ?? auth?.uid ?? auth?.accountId ?? ""}:${model}`
const profileOf = (auth) => (model) => profiles.get(profileKey(auth, model))

// 历史版本离线兜底表中出现过、但上游并不认的旧小写影子 id。
const LEGACY_SHADOW_IDS = ["glm-5.3-flash", "deepseek-v4-flash"]

// 清理离线兜底表（含旧版本遗留）中上游已下线的影子 id，
// 防止用户选中后被 Loomy 静默回落成默认 Spark 模型；保留 auto 与用户自定义模型。
function withoutShadowFallbacks(base, live) {
  const out = { ...(base ?? {}) }
  for (const id of [...Object.keys(FALLBACK_MODELS), ...LEGACY_SHADOW_IDS]) {
    if (id !== "auto" && !live?.[id]) delete out[id]
  }
  return out
}

const accountLabel = (auth) => auth?.accountId || auth?.name || ""

const failedFlow = (error) => ({
  url: "",
  instructions: "",
  method: "auto",
  callback: async () => ({ type: "failed", error: String(error) }),
})

const PASTE_CHECK_TIMEOUT = 45_000
const isTimeout = (e) =>
  e?.name === "TimeoutError" || e?.name === "AbortError" || /timed out|timeout|超时/i.test(String(e?.message ?? ""))

// 模型目录 5 分钟短缓存（按 session 分桶），避免 magpie 每次转发前都重复打 /models。
const CATALOG_TTL = 5 * 60 * 1000
const catalogs = new Map() // session -> { base, at, models }

async function liveCatalog(session, { now = Date.now(), call, existing } = {}) {
  const base = MODEL_BASE()
  const hit = catalogs.get(session)
  if (hit && hit.base === base && now - hit.at < CATALOG_TTL) return hit.models
  const payload = await gatewayJson("GET", "/api/v1/models", session, {
    allowMissingCode: true,
    ...(call ? { call } : {}),
  })
  const entries = Array.isArray(payload?.data) ? payload.data : []
  if (!entries.length) return null
  const models = modelsFromCatalog(entries, ID, existing)
  if (!Object.keys(models).length) return null
  if (catalogs.size > 8) catalogs.clear()
  catalogs.set(session, { base, at: now, models })
  return models
}

const onboardingOn = ({ magpie } = {}) => {
  try {
    return magpie?.option?.(ID, "onboarding") === true
  } catch {
    return false
  }
}

const WEB_SESSION_PROMPT = {
  type: "password",
  key: "webSession",
  message: "网页会话 loomy_web_session（可选，每日签到要用：loomy.xunfei.cn 网页登录后从浏览器 Cookie 复制）",
  required: false,
  validate: (v) => (!String(v ?? "").trim() || webSessionOf(v) ? undefined : "这不像 loomy_web_session 的值：只填 Cookie 里它的值"),
}

function webSessionInput(inputs) {
  const raw = String(inputs?.webSession ?? "").trim()
  if (!raw) return { session: "" }
  const session = webSessionOf(raw)
  return session ? { session } : { error: "这不像 loomy_web_session 的值：只填 Cookie 里它的值" }
}

export async function LoomyAuthPlugin({ client, magpie } = {}) {
  const settle = async (auth) => {
    if (!client?.auth?.set || !auth) return
    await client.auth.set({ path: { id: ID }, body: { ...auth, [SETTLED_FIELD]: true } })
  }

  const rememberQuota = async (auth, quota) => {
    if (!client?.auth?.set || !auth) return
    await client.auth.set({ path: { id: ID }, body: { ...auth, [DAILY_QUOTA_FIELD]: quota } })
  }

  const checkin = makeCheckin({
    sessionOf,
    settledOf,
    settle,
    rememberQuota,
    onboardingOn: () => onboardingOn({ magpie }),
  })

  // 对话请求前先对照实时目录：大小写不敏感地归一到真实 id；完全对不上就交回空 id
  // 由 proxy 拒绝（400），避免上游静默换成 Spark。目录拉不到或请求 auto 时放行不阻塞。
  async function resolveModelId(auth, requested) {
    const wanted = String(requested ?? "").trim()
    if (!wanted || wanted.toLowerCase() === "auto") return { id: wanted }
    const session = String((await sessionOf(auth)) ?? "").trim()
    if (!session) return { id: wanted }
    let live = null
    try {
      live = await liveCatalog(session)
    } catch {
      live = null
    }
    if (!live) return { id: wanted }
    const chatIds = Object.entries(live)
      .filter(([, m]) => m?.capabilities?.output?.text !== false)
      .map(([id]) => id)
    if (chatIds.includes(wanted)) return { id: wanted }
    const lower = wanted.toLowerCase()
    const hit = chatIds.find((id) => id.toLowerCase() === lower)
    if (hit) return { id: hit, alias: true }
    return { id: "", available: chatIds.length ? chatIds : Object.keys(live) }
  }

  return {
    config(config) {
      config.provider ??= {}
      const was = config.provider[ID] ?? {}
      config.provider[ID] = {
        name: NAME,
        npm: NPM,
        api: MODEL_BASE(),
        ...was,
        models: { ...FALLBACK_MODELS, ...(was.models ?? {}) },
      }
    },

    auth: {
      provider: ID,

      methods: [
        {
          type: "oauth",
          label: "手机验证码登录（SMS sign-in）",
          prompts: [
            {
              type: "text",
              key: "phone",
              message: "手机号（中国大陆 11 位）",
              validate: (v) => (normalizePhone(v) ? undefined : "请填写 11 位中国大陆手机号"),
            },
            WEB_SESSION_PROMPT,
          ],
          async authorize(inputs) {
            const phone = normalizePhone(inputs?.phone)
            if (!phone) return failedFlow("请填写 11 位中国大陆手机号")
            const web = webSessionInput(inputs)
            if (web.error) return failedFlow(web.error)
            let msgid
            try {
              ;({ msgid } = await sendCode(phone))
            } catch (e) {
              return failedFlow(
                isTimeout(e) ? "发验证码超时：Loomy 这次响应太慢，请再试一次" : String(e?.message ?? e),
              )
            }
            return {
              url: "",
              instructions: `验证码已发送到 ${maskPhone(phone)}，请在这里输入收到的 6 位验证码。`,
              method: "code",
              callback: async (code) => {
                const mcode = String(code ?? "").trim()
                if (!/^\d{6}$/.test(mcode)) return { type: "failed", error: "请输入 6 位数字验证码" }
                try {
                  const { session, userId } = await checkCode({ phone, mcode, msgid })
                  const now = Date.now()
                  return {
                    type: "success",
                    refresh: "",
                    access: session,
                    // 不再硬猜 14 天到期（实测常超过 14 天仍可用，写死会让宿主提前标过期）；
                    // 用 signedInAt 记录登录日期供失效提示使用。
                    expires: 0,
                    signedInAt: now,
                    accountId: maskPhone(phone),
                    ...(userId ? { uid: userId } : {}),
                    userId,
                    source: "sms",
                    ...(web.session ? { webSession: web.session } : {}),
                  }
                } catch (e) {
                  return { type: "failed", error: String(e?.message ?? e) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "手动粘贴 session 或 JSON（Paste token / JSON）",
          prompts: [
            {
              type: "text",
              key: "session",
              message: "session（token 头的值）或单个账号 JSON（auth-session.json / dsh-connect-loomy）",
              validate: (v) => (String(v ?? "").trim() ? undefined : "必填"),
            },
            WEB_SESSION_PROMPT,
          ],
          async authorize(inputs, ctx) {
            const raw = String(inputs?.session ?? "").trim()
            if (!raw) return failedFlow("session 必填")
            const web = webSessionInput(inputs)
            if (web.error) return failedFlow(web.error)
            let parsed = null
            if (raw.startsWith("{") || raw.startsWith("[")) {
              const got = parseLoomyImportText(raw)
              if (got.error) return failedFlow(got.error)
              if (got.entries.length > 1) {
                return failedFlow(`这段 JSON 包含 ${got.entries.length} 个账号，请使用「从文件导入账号…」一次批量导入`)
              }
              parsed = got.entries[0]
            }
            const session = parsed ? parsed.session : raw
            const was = ctx?.account
            const keepWeb =
              !web.session && !parsed?.webSession && was?.webSession && sameAccount(was, { access: session, userId: parsed?.userId })
                ? was.webSession
                : ""
            const webSession = web.session || parsed?.webSession || keepWeb
            return {
              url: "",
              instructions: parsed ? `正在校验账号 JSON（${parsed.accountId}）……` : "正在校验这个 session……",
              method: "auto",
              callback: async () => {
                try {
                  await gatewayJson("GET", "/api/v1/models", session, {
                    allowMissingCode: true,
                    timeout: PASTE_CHECK_TIMEOUT,
                  })
                  return {
                    type: "success",
                    refresh: "",
                    access: session,
                    expires: parsed?.expires || 0,
                    ...(parsed?.signedInAt ? { signedInAt: parsed.signedInAt } : {}),
                    accountId: parsed ? parsed.accountId : pastedName(session),
                    ...(parsed?.userId ? { uid: parsed.userId, userId: parsed.userId } : {}),
                    source: parsed ? "json" : "manual",
                    ...(webSession ? { webSession } : {}),
                  }
                } catch (e) {
                  if (e instanceof SignedOut || e?.signIn === "expired") {
                    return { type: "failed", error: "这个 session 已失效，或者复制得不完整" }
                  }
                  if (isTimeout(e)) {
                    return { type: "failed", error: "校验超时：Loomy 这次响应太慢，session 本身可能没问题，再试一次" }
                  }
                  return { type: "failed", error: `session 校验失败：${e?.message ?? e}` }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "只更新网页会话（Web session only）",
          prompts: [
            {
              ...WEB_SESSION_PROMPT,
              message: "网页会话 loomy_web_session（loomy.xunfei.cn 网页登录后从浏览器 Cookie 复制）",
              required: true,
              validate: (v) => (webSessionOf(v) ? undefined : "这不像 loomy_web_session 的值：只填 Cookie 里它的值"),
            },
          ],
          async authorize(inputs, ctx) {
            const web = webSessionInput(inputs)
            if (web.error || !web.session) return failedFlow(web.error || "请填写网页会话 loomy_web_session")
            const was = ctx?.account
            if (was?.type !== "oauth" || !was.access) {
              return failedFlow(
                "这个方式只给已登录的 Loomy 账号换网页会话：请在 magpie 这个账号那一行的 ⋯ › 重新登录 里选它；新账号请用短信或粘贴 session 登录",
              )
            }
            const { type: _type, ...kept } = was
            return {
              url: "",
              instructions: "已取到新的网页会话，确认即保存到这个账号。",
              method: "auto",
              callback: async () => ({ ...kept, type: "success", webSession: web.session }),
            }
          },
        },
      ],

      options: [
        {
          key: "onboarding",
          label: "补领一次性新手任务（Claim one-time newbie tasks）",
          description:
            "Loomy 的新手任务（8 项，合计 10000 积分）只能领一次，不是每日任务。" +
            "打开后，下一次签到会补领尚未领取的项目，全部领完即结算，之后不再扫描。默认关闭。",
          default: false,
        },
      ],

      same: sameAccount,
      importFrom: IMPORT_FROM.en,
      importFroms: IMPORT_FROM.froms,
      async import(texts, { signal } = {}) {
        const files = Array.isArray(texts) ? texts : [texts]
        const results = []
        const seenSessions = new Set()
        for (const text of files) {
          const parsed = parseLoomyImportText(text)
          if (parsed.error) {
            results.push({ type: "failed", error: parsed.error })
            continue
          }
          for (const entry of parsed.entries) {
            if (seenSessions.has(entry.session)) continue
            seenSessions.add(entry.session)
            try {
              const payload = await gatewayJson("GET", "/api/v1/models", entry.session, {
                allowMissingCode: true,
                timeout: PASTE_CHECK_TIMEOUT,
                ...(signal ? { signal } : {}),
              })
              const code = codeOf(payload)
              if (AUTH_CODES.has(code)) {
                results.push({ type: "failed", accountId: entry.accountId, error: `Loomy 登录态已失效（${messageOf(payload) || `code=${code}`}）` })
                continue
              }
              if (code && code !== OK) {
                results.push({ type: "failed", accountId: entry.accountId, error: `Loomy 校验失败（${messageOf(payload) || `code=${code}`}）` })
                continue
              }
            } catch (e) {
              if (signal?.aborted) throw e
              results.push({ type: "failed", accountId: entry.accountId, error: String(e?.message ?? e) })
              continue
            }
            results.push({
              type: "success",
              refresh: "",
              access: entry.session,
              expires: entry.expires,
              ...(entry.signedInAt ? { signedInAt: entry.signedInAt } : {}),
              accountId: entry.accountId,
              ...(entry.userId ? { uid: entry.userId, userId: entry.userId } : {}),
              source: "import",
              ...(entry.webSession ? { webSession: entry.webSession } : {}),
            })
          }
        }
        return results
      },

      async loader(getAuth) {
        let session = ""
        try {
          session = String(sessionOf(await getAuth()) ?? "").trim()
        } catch {
          return {}
        }
        if (!session) return {}
        return {
          baseURL: MODEL_BASE(),
          apiKey: session,
          fetch: makeFetch({ getAuth, sessionOf, profileOf, resolveModel: resolveModelId, call: fetch }),
        }
      },

      async usage(getAuth) {
        return usageOf(getAuth, {
          sessionOf,
          userOf: accountLabel,
          quotaOf: dailyQuotaOf,
          call: fetch,
        })
      },

      checkin,
    },

    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        const session = String(sessionOf(auth) ?? "").trim()
        if (!session) return provider.models
        try {
          const live = await liveCatalog(session, { existing: provider.models })
          if (!live) return fellBack({ ...(provider.models ?? {}) })
          for (const [id, m] of Object.entries(live)) {
            profiles.set(profileKey(auth, id), {
              reasoning: m.capabilities.reasoning,
              tagImages: prefersTagFormat(id),
            })
          }
          // 清理上游已下线的静态占位模型（Loomy 对下线 ID 不报错而是静默降级为 spark-x2.6-low），
          // 保留 auto 与用户自己在配置里添加的自定义模型。
          return { ...withoutShadowFallbacks(provider.models, live), ...live }
        } catch (e) {
          if (e?.signIn === "expired") throw e
          return fellBack({ ...(provider.models ?? {}) })
        }
      },
    },
  }
}

export const _internal = {
  ID,
  NAME,
  ONBOARDING_TASKS,
  ONBOARDING_TOTAL,
  makeBase,
  normalizePhone,
  maskPhone,
  modelsFromCatalog,
  configModelsFrom,
  fellBack,
  makeFetch,
  makeCheckin,
  usageOf,
  totalOf,
  liveCatalog,
  failedFlow,
  catalogs,
  dailyQuotaOf,
  webSessionOf,
  pastedName,
  parseLoomyImportText,
  sameAccount,
  clientHeaders,
  chatHeaders,
  deviceId,
  installDevice,
  resetInstallDevice,
  businessDate,
  NO_WEB_SESSION,
  retryableRefusal,
  bodyCapRefusal,
  withoutShadowFallbacks,
}
