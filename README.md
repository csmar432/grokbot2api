# GrokBot Studio (`grokbot2api`)

**多账号 Grok Bot 聚合反代网关 · Opus 5.5 原生保真引擎 · 81 模型 FPD 探测 · 公网分发代理 · macOS/Windows 原生桌面端**

> [!NOTE]
> **项目来源与派生说明（Upstream Attribution）**  
> 本仓库 [`csmar432/grokbot2api`](https://github.com/csmar432/grokbot2api) 基于开源项目 [`zengraoli/grokbot2api`](https://github.com/zengraoli/grokbot2api)（`v0.5`）深度扩展与重构，新增 macOS / Windows 原生桌面客户端（**GrokBot Studio**）、**Opus 5.5 原生系统提示词保真引擎**、多源账号批量导入、公网分发子密钥与反代模板、内置 `lmfpd` 81 模型指纹探测、以及本机 AI 客户端自动探测一键接入。

> [!IMPORTANT]
> **关于号池规模的重要提示（Pool Scale Requirement）**  
> Grok Bot 反代**对号池规模有明确要求**：
> 1. 单个账号同时仅能承载有限的沙盒会话槽位，且受 **Grok Bot 周额度**限制；
> 2. 底层路由在不同账号间存在模型分布差异，只有具备一定规模的号池并配合 FPD 探测，才能稳定命中并持续维持 **Opus 5.5** 原生调用水平；
> 3. **推荐号池规模**：
>    - **个人轻度体验**：至少 `3–5` 个可用号；
>    - **个人主力高频 / 编程 Agent（Claude Code / Codex / Grok Build）**：建议 **`5–15` 个可用号**；
>    - **公网多人分发 / 团队并发**：强烈建议 **`15–30+` 个可用号**，并在「公网分发」中为子密钥配置 RPM 与每日配额。

---

## 核心特性

### 1. 最大限度保留 Opus 5.5 原生调用水平（`src/prompt-engine.mjs`）
- **三档系统提示词策略**（全局可配，亦可通过 `x-grok-system-mode` 按请求覆盖）：
  - **`native`（默认 · 原生保真模式）**：精准保留调用方传入的 `system` / `instructions` 与完整多轮对话历史（含 `tool_use` / `tool_result`），仅外科手术式剔除 IDE 噪声注入标签（`<system-reminder>`、`workspace is ...` 等），避免沙盒客套话与生图提示词污染代码/推理请求；
  - **`passthrough`（完全透传）**：原样转发全部 `system` 与对话历史，适合评测与 `lmfpd`；
  - **`strip`（静默剥离）**：兼容高噪声自主 Harness。
- **三协议全栈对齐**：
  - OpenAI Chat Completions（`POST /v1/chat/completions`）
  - Anthropic Messages（`POST /v1/messages` + `POST /v1/messages/count_tokens`，完美适配 Claude Code）
  - OpenAI Responses（`POST /v1/responses`，适配 Codex CLI）
- **全局自定义系统提示词 & 一键预设**：内置「Opus 5.5 原生纯净」「精准直答」「资深全栈架构师」「严谨中文学术」预设，并支持优先调度至 FPD 实测为 **Opus 5.5 / 4.7** 的账号。

### 2. 多源账号导入与号池治理
- **本机一键导入**：支持直接从本机 **Nexus SQLite 数据库**、**Grok Build / Cursor IDE**（双品牌自动按最新 `state.vscdb` 择优）、**Grok Bot 桌面客户端**收割导入；
- **全能批量 / 拖放文件导入**：支持 `.json` / `.txt` / `.csv` 拖放上传，自动识别并清洗：
  - WorkOS Session 令牌（`email----user_01KVB4...%3A%3AeyJ...` / `::` / `WorkosCursorSessionToken=...`）
  - `email----access_token----refresh_token----tier`
  - Nexus 导出包 / CLIProxyAPI JSON / 账号数组 / 裸 JWT
- **81 模型 FPD 指纹探测 & 零干扰后台巡检**：内置 `lmfpd`，自动识别每个账号真实底层模型并标注 Opus 命中数与号池规模评估横幅。

### 3. 公网分发代理与安全鉴权
- **监听模式与公网基址**：支持 `127.0.0.1`（本机 + 同机反代，最安全）或 `0.0.0.0`（局域网/公网），可配置 `Public Base URL`（自动用于附件预览链接与模板）及上游 `Outbound Proxy`（HTTP / HTTPS / SOCKS5）。
- **Master Key + 分发子密钥（`sk-gb-...`）**：
  - 管理接口（`/admin/*`）仅允许本机回环或持有 `Master API Key` 访问；
  - 可按用户/团队签发多把子密钥，独立配置 **RPM 限流**、**每日调用上限**与**强制绑定底层模型**（如 `opus`），实时统计今日/累计用量。
- **一键复制公网反代配置**：内置 **Nginx HTTPS**、**Caddy 自动 HTTPS**、**Cloudflare Tunnel（零公网 IP）** 模板，默认关闭 SSE 缓冲（`proxy_buffering off`）并将超时设为 `600s`。

### 4. 客户端一键兼容接入
自动探测并支持一键备份接入 / 无损还原：
- **Grok Build / Cursor IDE**（双品牌自动择优，写入 `claude-opus-5-5` / `grok-bot-new`）
- **Claude Code (CC)**（默认模型 `claude-opus-5-5`，自动备份 `~/.claude/settings.json.grokbot.bak`）
- **Codex CLI** / **DeepSeek Harness (`dsh`)** / **OpenCode** / **Aider** / **VS Code Continue** / **Cherry Studio** / **Chatbox**

---

## 快速启动

### 方式一：命令行运行（Node.js 22+）
```bash
npm install
npm start
# 默认打开 http://127.0.0.1:3010
```

### 方式二：macOS 原生桌面客户端构建与签名
```bash
# 1. 无证书本地 ad-hoc 签名构建并安装到 /Applications/GrokBot Studio.app
bash macos/build-app.sh

# 2. 使用 Apple Developer ID 签名（可选）
APPLE_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" bash macos/build-app.sh
```
> **macOS 签名与 Gatekeeper 说明**：
> - 无证书 ad-hoc 构建会自动省略 `--options runtime` 并执行 `codesign --verify --deep --strict` 校验，避免未公证应用出现 dyld 闪退；
> - 若从网络下载未公证包遇到「已损坏/无法打开」，执行 `bash macos/fix-quarantine.sh` 即可移除隔离属性并完成本地重签。

### 方式三：Windows 便携版
运行 `windows/编译原生EXE.bat` 或双击 `windows/启动-GrokBotStudio.vbs` 即可启动。

---

## 安全提醒
- 账号凭证（`accounts/`）与个人配置（`settings.json`）均已加入 `.gitignore`，请勿提交到公开仓库。
- 开启公网分发前，请务必在「公网分发」页设置 **Master API Key** 并通过 HTTPS 反向代理暴露。
