# magpie-loomy-auth

讯飞 Loomy（`loomyad.xunfei.cn`）的 Magpie 供应商插件（保留高可靠双端对冲、5 档思考与 SSE 窥探/重组，整合社区版 Loomy 2.0 协议、网页签到、画图/视频与批量导入能力）。

> 本插件由 AI Agent 生成改造（参考 [lin2670/magpie-plugins](https://github.com/lin2670/magpie-plugins) 与 `@magpie-community/opencode-loomy-auth`，均为 MIT），仅供个人自用。

## 功能

### 登录、导入与去重
- **短信验证码登录**：两步发码/核码，不再硬写 14 天过期时间（避免提前误标过期），记录 `signedInAt` 在真正失效时附带登录日期，同时写入稳定 `uid`；支持可选填入网页会话 `loomy_web_session`。
- **手动粘贴 session 或单账号 JSON**：粘贴裸 token 自动按尾号命名（`手动粘贴 ···xxxxxx`），支持直接粘贴桌面端 `auth-session.json` / `dsh-connect-loomy` 单个账号 JSON，并走 45 秒独立超时校验。
- **只更新网页会话**：已有账号可在 Magpie 账号行 `⋯ › 重新登录` 中单独更新 `loomy_web_session`，不动网关登录态、无需重收短信。
- **批量文件导入与去重**：支持 `auth.import` 批量导入 JSON 文件（导入前自动向 `/api/v1/models` 校验有效性），`auth.same` 按 `userId`/token 自动去重更新。

### 每日签到与双钱包额度
- **网页端每日签到（`auth.checkin`）**：调用网页真实签到端点 `POST https://loomy.xunfei.cn/api/workspace/points/daily-check-in`（带 `loomy_web_session` Cookie 与北京时间 `businessDate`，不跟重定向；网页 Cookie 过期不影响网关对话登录态）。
- **可选一次性新手任务**：保留默认关闭的 `onboarding` 开关，开启后签到顺带补领 8 项新手任务（合计 10000 积分），领完即结算不再重复扫描。
- **积分合计路由门控 + 2 秒对冲（`auth.usage`）**：以「积分合计」（每日剩余 + 永久积分）作为主路由窗口，避免每日 5000 用完误停仍有永久积分的账号；两个分钱包标 `aside: true` 并列展示；每日剩余标 `runsOutAt`/`runsOut`（北京零点失效）供智能路由优先消费。保留 `v2 → 2s 并行对冲 v1`（最坏 14s < 20s 预算）、双端确认防偶发假 `100002` 与 `lastGood` 抖动兜底。

### 模型、多模态、画图与视频
- **实时模型目录与下线清理**：5 分钟按 session 缓存；兼容 Loomy 2.0 嵌套与 2026-11 扁平目录格式（扁平 `input_modalities` 只补不减，不误伤 `qwen-3.8-max` 识图）；登录后剔除上游已下线的静态占位模型（防静默降级为 `spark-x2.6-low`），拉取失败挂 `Symbol.for("magpie.fellBack")` 保护原列表。
- **完整 5 档推理与 `variants`**：动态透传目录声明的 `none / low / medium / high / xhigh` 档位（非推理模型自动剥离 `reasoning_effort`）。
- **对话、画图与视频转发（`loader.fetch`）**：
  - 带 Loomy 2.0 客户端指纹头（`X-Loomy-Client`、`X-Loomy-Kernel`、`X-Loomy-Device-ID` 优先复用 `~/.loomy/device-id`、`traceparent`、`TurnId`、`chatid`、`msgid`）；
  - 仅对旧版 `deepseek-v4-flash` / `-0731` 转 `<image_base64>`，`DeepSeek-V4.1-Flash` 与 `-1017` 保持标准 `image_url`；
  - 3 MiB 请求体超限晦涩 400 自动转 `413 request_too_large`，「内容太长」改写兼容上下文压缩；
  - 代理/防火墙拦下的裸 HTTP 401/403（无 `100002`/`020002` 业务码）转 `502` 并保留登录态（`X-Magpie-Sign-In: kept`）；保留精细 `429/402/5xx` 映射、SSE 首帧错误窥探与 `stream: false` 自动重组；
  - 支持 `/images/generations` 画图与 Seedance `/videos` 视频创建/轮询/安全防 SSRF 下载。

## 安装

```bash
magpie plugin add github:xiyingruyi/magpie-loomy-auth
magpie plugin login loomy
```
