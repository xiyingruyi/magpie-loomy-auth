// 讯飞 Loomy 的固定事实：三处域名、客户端内置凭据、业务码。
//
// 全部可用环境变量覆盖 —— 上游常量易变，测试与镜像都靠这一点把请求钉在本地
// fake 上（变量名与参照实现 agent2api 一致，便于对照）。

const str = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, "") : fallback
}

export const ID = "loomy"
export const NAME = "Loomy（讯飞）"

// 积分/模型网关
export const POINTS_BASE = () => str("LOOMY_POINTS_BASE_URL", "https://loomyad.xunfei.cn")
// 账号域（短信登录），请求要带 HMAC-SHA1 签名
export const ACCOUNT_BASE = () => str("LOOMY_XFYUN_BASE_URL", "https://account.xfinfr.com")
// 网页端（每日签到：带 loomy_web_session Cookie 真正发放当日赠送积分）
export const WEB_BASE = () => str("LOOMY_WEB_BASE_URL", "https://loomy.xunfei.cn")

// Loomy 2.0 桌面端身份指纹常量（不伪造风控设备凭证 X-Loomy-Device-Token）
export const CLIENT_VERSION = "2.0.0"
export const KERNEL = "pi/1.4.0"

// 网关单次对话请求体字节上限（实测约 3 MiB，留 4 KiB 余量覆盖外层 JSON 包装）
export const BODY_CAP = 3 * 1024 * 1024 - 4096

// 客户端安装包里内置的一对常量（不是用户凭据），登录链路靠它复刻客户端签名
export const ACCESS_KEY_ID = () => str("LOOMY_XFYUN_ACCESS_KEY_ID", "2thryby66wxi53sk")
export const ACCESS_KEY_SECRET = () => str("LOOMY_XFYUN_ACCESS_KEY_SECRET", "zsak6eadrbawz683wf5r3m2snrwj868r")
export const APP_ID = () => str("LOOMY_XFYUN_APP_ID", "GM3LOOMY")

export const MODEL_BASE = () => `${POINTS_BASE()}/api/v1`

// 业务码：000000 成功；020002/100002 登录态失效。注意上游对这两类
// **一律回 HTTP 200**（实测），所以只能靠 code 判断，不能看状态码。
export const OK = "000000"
export const AUTH_CODES = new Set(["020002", "100002"])

// 会话有效期：客户端 checkCode 时申请 14 天。
export const SESSION_DAYS = 14

export const NPM = "@ai-sdk/openai-compatible"

// 单次上游请求的预算。
//
// 🔴 别设成 20_000：magpie 给插件 auth.usage / auth.checkin 钩子的期限就是
//    20 秒（internal/provider/plugin_usage.go 的 context.WithTimeout），而且是
//    从钩子被调起那一刻开始走的。这边给满 20 秒，上游一慢就必然是「宿主先放弃、
//    插件后报超时」—— 实测 25 轮里出现 1 次 20003ms 的签到失败，就是这个。
//    签到只发一个请求，12 秒足够（实测 p50 约 70ms）。
export const REQUEST_TIMEOUT = 12_000

// 未登录时的兜底模型表：只为让 provider 在登录前就可见。
// 登录后实时目录会替换并清理上游已下线的静态 id（auto 与用户自加模型保留）。
export const FALLBACK_MODELS = {
  "DeepSeek-V4.1-Flash": configModel({ name: "DeepSeek V4.1 Flash", reasoning: true, image: true }),
  "deepseek-v4-flash-0731": configModel({ name: "DeepSeek V4 Flash 0731", reasoning: true, image: true }),
  "MiniMax-M3": configModel({ name: "MiniMax M3", reasoning: true }),
  "Kimi-k2.6": configModel({ name: "Kimi k2.6", reasoning: true, image: true }),
  "qwen-3.8-max": configModel({ name: "Qwen 3.8 Max", reasoning: true, image: true }),
  "GLM-5.3-Flash": configModel({ name: "GLM 5.3 Flash", reasoning: true, image: true }),
  "qwen3.8-flash": configModel({ name: "qwen 3.8 flash", reasoning: true }),
  "spark-x": configModel({ name: "Spark X2.5", reasoning: true }),
  "mimo-v2.5": configModel({ name: "MiMo V2.5", reasoning: true }),
  auto: configModel({ name: "自动 · 均衡" }),
}

// 每日赠送积分的额度。上游只在 POST /api/v1/points/first-login 的
// `data.dailyQuota` 里给（实测两个账号都是 5000），而只读的
// GET /api/v2/points/records 只回 `dailyBalance`（还剩多少），**不回额度**。
// 所以：签到成功时把看到的 dailyQuota 记到账号上，用量页优先用它；从没签到过
// 的账号用这个出厂值。
export const DEFAULT_DAILY_QUOTA = 5000

// 输出上限：上游模型清单里的 max_tokens 有就沿用，没有就不写（0）。
// 这一点和华为 codearts 那个 bug 同源：magpie 把 limit.output 当作**硬上限**
// 下发，自己编一个数字就等于造出一个真实的天花板；0 是「没说」，magpie 会
// 落到 models.dev（provider.replyLimit）。
export const DEFAULT_OUTPUT = 0
export const DEFAULT_CONTEXT = 0

// config 钩子里的扁平模型形状（OpenCode 的写法）。
export function configModel({ name, context, output, reasoning, image }) {
  const input = ["text"]
  if (image) input.push("image")
  const limit = {}
  if (Number.isFinite(context) && context > 0) limit.context = context
  if (Number.isFinite(output) && output > 0) limit.output = output
  return {
    name,
    ...(Object.keys(limit).length ? { limit } : {}),
    reasoning: !!reasoning,
    tool_call: true,
    modalities: { input, output: ["text"] },
  }
}
