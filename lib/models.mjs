// 积分网关的模型清单映射：支持对话、画图（type=image）与视频（type=video）模型，
// 兼容 Loomy 2.0 嵌套 capabilities 与 2026-11 起扁平目录格式，动态导出 5 档 variants。

import { NPM } from "./constants.mjs"

const KINDS = ["text", "image", "audio", "video", "pdf"]
const KNOWN_EFFORTS = ["none", "low", "medium", "high", "xhigh"]

export function splitRateSuffix(name) {
  const trimmed = String(name ?? "").trimEnd()
  for (const [close, open] of [
    [")", "("],
    ["）", "（"],
  ]) {
    if (!trimmed.endsWith(close)) continue
    const body = trimmed.slice(0, -1)
    const at = body.lastIndexOf(open)
    if (at < 0) continue
    const inner = body.slice(at + 1).trim()
    if (!/^x\s*\d+(\.\d+)?$/i.test(inner)) return { name: trimmed, rate: undefined }
    const bare = body.slice(0, at).trimEnd()
    return { name: bare || trimmed, rate: inner.replace(/\s+/g, "").toLowerCase() }
  }
  return { name: trimmed, rate: undefined }
}

const num = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) && n > 0 ? n : 0
}

// 标记未能拿到账号实时目录时的回退表（宿主读取 Symbol.for("magpie.fellBack")）。
export function fellBack(models) {
  return Object.defineProperty(models, Symbol.for("magpie.fellBack"), { value: true, configurable: true })
}

// 读取模型输入/输出模态：兼容 capabilities.*、modalities.*、architecture.* 以及
// 2026-11 起的扁平格式（{type: "image"|"video", input_modalities}）。
// 扁平 input_modalities 已知会把能识图的 qwen-3.8-max 标成纯文本，因此只补不减（added）。
export function modalitiesOf(entry) {
  const list = (...values) => {
    const v = values.find(Array.isArray)
    if (!v) return undefined
    return [...new Set(v.filter((k) => typeof k === "string").map((k) => k.trim().toLowerCase()).filter(Boolean))]
  }
  const inputs = list(entry?.capabilities?.input_modalities, entry?.modalities?.input, entry?.architecture?.input_modalities)
  const added = inputs ? undefined : list(entry?.input_modalities)
  const type = typeof entry?.type === "string" ? entry.type.trim().toLowerCase() : ""
  const outputs =
    list(entry?.capabilities?.output_modalities, entry?.modalities?.output, entry?.architecture?.output_modalities) ??
    (["image", "video"].includes(type) ? [type] : undefined) ??
    list(entry?.output_modalities)
  return { inputs, outputs, added }
}

function variantsFor(entry, reasoning) {
  if (!reasoning) return {}
  const said = Array.isArray(entry?.reasoning_efforts) ? entry.reasoning_efforts : null
  const list = (said && said.length ? said : KNOWN_EFFORTS)
    .map((v) => String(v).trim().toLowerCase())
    .filter((v, i, a) => v && a.indexOf(v) === i && KNOWN_EFFORTS.includes(v))
  if (!list.length) return {}
  return Object.fromEntries(list.map((v) => [v, {}]))
}

// 一条上游目录 → magpie 运行时模型（支持 chat / image / video）。
// 传 prev（已有配置/静态表）时，扁平目录缺失的字段（如已知的 image 能力）得以保留。
export function runtimeModel(entry, providerID, prev) {
  const id = String(entry?.id ?? "").trim()
  if (!id) return null
  const caps = entry?.capabilities ?? {}
  const { name, rate } = splitRateSuffix(entry?.name ?? entry?.display_name ?? id)
  const context = num(entry?.context_length ?? entry?.context_window ?? entry?.limit?.context) || num(prev?.limit?.context)
  const output = num(entry?.max_output_tokens ?? entry?.max_tokens ?? entry?.limit?.output) || num(prev?.limit?.output)

  const hadInput = prev?.capabilities?.input ?? { text: true, image: false, audio: false, video: false, pdf: false }
  const input = {
    text: true,
    image: !!hadInput.image,
    audio: !!hadInput.audio,
    video: !!hadInput.video,
    pdf: !!hadInput.pdf,
  }
  const { inputs, outputs, added } = modalitiesOf(entry)
  if (inputs) {
    for (const k of KINDS) input[k] = inputs.includes(k)
  }
  for (const k of added ?? []) {
    if (KINDS.includes(k)) input[k] = true
  }
  if (typeof caps.vision === "boolean") input.image = caps.vision

  const outputMap = outputs
    ? Object.fromEntries(KINDS.map((k) => [k, outputs.includes(k)]))
    : { text: true, image: false, audio: false, video: false, pdf: false }

  const isMedia = !outputMap.text && (outputMap.image || outputMap.video)
  const reasoning = typeof caps.reasoning === "boolean" ? caps.reasoning : !!prev?.capabilities?.reasoning && !isMedia
  const toolcall = isMedia ? false : caps.function_calling !== false
  const attachment = KINDS.some((k) => k !== "text" && input[k])

  const model = {
    id,
    providerID,
    name: name || id,
    api: { id, url: "", npm: NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context, output },
    capabilities: {
      temperature: true,
      reasoning,
      attachment,
      toolcall,
      input,
      output: outputMap,
      interleaved: false,
    },
    release_date: "",
    variants: variantsFor(entry, reasoning),
  }
  if (rate) model.rate = rate
  return model
}

// 整个目录 → { id: model }（含 chat / image / video）。
export function modelsFromCatalog(entries, providerID, existing = {}) {
  const out = {}
  for (const entry of Array.isArray(entries) ? entries : []) {
    const id = String(entry?.id ?? "").trim()
    const m = runtimeModel(entry, providerID, id ? existing[id] : undefined)
    if (m) out[m.id] = m
  }
  return out
}

// 未登录时 config 钩子用的扁平形状（和 FALLBACK_MODELS 同形）。
export function configModelsFrom(entries) {
  const out = {}
  for (const entry of Array.isArray(entries) ? entries : []) {
    const m = runtimeModel(entry, "")
    if (!m) continue
    const input = KINDS.filter((k) => m.capabilities.input[k])
    const output = KINDS.filter((k) => m.capabilities.output[k])
    const cfg = {
      name: m.name,
      reasoning: m.capabilities.reasoning,
      tool_call: m.capabilities.toolcall,
      modalities: {
        input: input.length ? input : ["text"],
        output: output.length ? output : ["text"],
      },
    }
    const limit = {}
    if (m.limit.context > 0) limit.context = m.limit.context
    if (m.limit.output > 0) limit.output = m.limit.output
    if (Object.keys(limit).length) cfg.limit = limit
    if (m.rate) cfg.rate = m.rate
    out[m.id] = cfg
  }
  return out
}
