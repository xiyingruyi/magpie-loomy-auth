// Loomy 视频接口适配（Seedance 2.0 / 2.5）：
//   POST {base}/videos            创建视频任务（带 Idempotency-Key 与 TurnId）
//   GET  {base}/videos/{id}       查询进度（acceptance_unknown → in_progress；cancelled/expired → failed）
//   GET  {base}/videos/{id}/content  下载 mp4（重定向时剥离 session，仅跟公网 https 地址）

export const VIDEO_MAX_BYTES = 3 * 1024 * 1024
export const VIDEO_SIZES = {
  "720p": "720p",
  "1280x720": "1280x720",
  "16:9": "720p",
  "1080p": "1080p",
  "1920x1080": "1920x1080",
}
export const VIDEO_ID = /^video-[A-Za-z0-9_-]{1,180}$/
export const videoLimitedTo720p = (model) => /(?:^|[^a-z])(?:fast|mini|flash)(?:[^a-z]|$)/i.test(String(model ?? ""))

export function loomyVideoBody(text) {
  let req
  try {
    req = JSON.parse(text)
  } catch {
    return { status: 400, message: "Loomy：视频请求体不是合法 JSON" }
  }
  if (!req || typeof req !== "object" || Array.isArray(req)) {
    return { status: 400, message: "Loomy：视频请求体不是 JSON 对象" }
  }
  const model = typeof req.model === "string" ? req.model.trim() : ""
  if (!model) return { status: 400, message: "视频请求缺少 model" }
  const refs = Array.isArray(req.reference_images) ? req.reference_images.length : req.reference_images ? 1 : 0
  if (req.last_frame || refs) {
    return { status: 400, message: "Loomy 的视频只收一张首帧图（image / input_reference），不收尾帧和参考图" }
  }
  const asked = req.size == null ? "" : String(req.size).trim()
  const size = asked ? VIDEO_SIZES[asked.toLowerCase()] : "720p"
  if (!size) {
    return { status: 400, message: `Loomy 的视频只有 720p（1280x720）和 1080p（1920x1080）两种尺寸，不支持 ${asked}` }
  }
  if (videoLimitedTo720p(model) && (size === "1080p" || size === "1920x1080")) {
    return { status: 400, message: `模型 ${model} 最高支持 720p，请改用 720p，或换支持 1080p 的模型` }
  }
  const body = { model }
  const prompt = typeof req.prompt === "string" ? req.prompt.trim() : ""
  if (prompt) body.prompt = prompt
  body.size = size
  if (req.seconds != null && req.seconds !== "") {
    const n = Number(req.seconds)
    if (!Number.isInteger(n) || (n !== -1 && (n < 4 || n > 15))) {
      return { status: 400, message: `Loomy 的视频时长是 4 到 15 秒的整数，或 -1（由模型决定），不支持 ${req.seconds}` }
    }
    body.seconds = n
  }
  body.generate_audio = typeof req.generate_audio === "boolean" ? req.generate_audio : true
  const first = req.input_reference
  const url = typeof first === "string" ? first : first?.image_url?.url ?? first?.image_url ?? first?.url
  if (first != null && first !== "") {
    if (typeof url !== "string" || !/^(data:image\/|https:\/\/)/i.test(url)) {
      return { status: 400, message: "首帧图要是图片的 data URL 或 https 地址" }
    }
    body.frame_images = [{ type: "image_url", image_url: { url }, frame_type: "first_frame" }]
  }
  if (!body.prompt && !body.frame_images) return { status: 400, message: "视频需要提示词或首帧图" }
  const json = JSON.stringify(body)
  if (Buffer.byteLength(json) > VIDEO_MAX_BYTES) {
    return { status: 413, message: "视频请求超过 Loomy 的 3 MiB 上限，请缩小首帧图后再试" }
  }
  return { json }
}

export function asOpenAIVideo(task) {
  const out = { ...task }
  if (out.object == null) out.object = "video"
  const err = task.error && typeof task.error === "object" ? task.error : null
  const errorOf = (code, message) => ({
    code: String(err?.code ?? err?.type ?? code),
    message: String(err?.message || message),
  })
  switch (task.status) {
    case "acceptance_unknown":
      out.status = "in_progress"
      break
    case "cancelled":
      out.status = "failed"
      out.error = errorOf("cancelled", "Loomy 的视频任务已取消")
      break
    case "expired":
      out.status = "failed"
      out.error = errorOf("expired", "Loomy 的视频任务已过期，视频不再保留")
      break
    case "failed":
      out.error = errorOf("failed", "Loomy 没有说明视频为什么失败")
      break
  }
  if (typeof out.seconds === "number") out.seconds = String(out.seconds)
  return out
}

// 校验视频下载跳转地址是否为公网 https（防 SSRF 指向内网/回环地址）。
export function publicHttps(href) {
  let u
  try {
    u = new URL(href)
  } catch {
    return false
  }
  if (u.protocol !== "https:" || u.username || u.password) return false
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return false
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    )
  }
  if (h.includes(":")) {
    return !(h === "::1" || h === "::" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith("::ffff:"))
  }
  return true
}
